import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { cases } from './cases.mjs'
import { openEvaluation } from './evaluation.mjs'

const [workload, project, evidence, materials, hostProcessGroup] = process.argv.slice(2)
const task = cases[workload]
assert.ok(task, 'Choose pastel, fatex or frontier')
const workSeconds = Number(process.env.FLEET_BENCH_WORK_SECONDS ?? 3600)
assert.ok(Number.isSafeInteger(workSeconds) && workSeconds >= 1 && workSeconds <= 3600, 'Work window must be between 1 and 3600 seconds')
const budgetMs = workSeconds * 1000
const log = join(evidence, 'host.log')
const git = (...args) => execFileSync('git', args, { cwd: project, timeout: 5000 })
const baseline = git('rev-parse', 'HEAD').toString().trim()
const index = readFileSync(join(project, '.git/index'))
const eventLog = join(evidence, 'browser-actions.jsonl')
const record = (type, data = {}) => {
  const action = { type, at: new Date().toISOString(), ...data }
  appendFileSync(eventLog, JSON.stringify(action) + '\n', { mode: 0o600 })
  console.log(action.at, type, data.candidate ?? '')
}

function fleetState() {
  const dir = join(project, '.git/dsh-fleet')
  if (!existsSync(dir)) return undefined
  const ids = readdirSync(dir).filter(id => existsSync(join(dir, id, 'state.sqlite')))
  assert.ok(ids.length <= 1, 'More than one Fleet was created')
  const id = ids[0]
  if (!id) return undefined
  const database = new DatabaseSync(join(dir, id, 'state.sqlite'), { readOnly: true, timeout: 1000 })
  try {
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('_fleet_workers', '_fleet_events')")
    if (tables.all().length !== 2) return undefined
    const workers = database.prepare('SELECT id, name, branch, state FROM _fleet_workers').all()
    assert.ok(workers.length <= 4, 'Fleet exceeded the four-Worker start limit')
    const events = database.prepare('SELECT seq, kind, body FROM _fleet_events ORDER BY seq').all()
      .map(({ seq, kind, body }) => ({ seq, kind, data: JSON.parse(body) }))
    return { id, workers, events, repo: join(dir, id, 'team.git') }
  } finally { database.close() }
}

async function hostUrl() {
  for (let i = 0; i < 90; i++) {
    const url = (existsSync(log) ? readFileSync(log, 'utf8') : '').match(/dsh web: (http[^\s]+)/)?.[1]
    if (url) return url
    await delay(500)
  }
  throw new Error('DSH Web did not start')
}

async function openWorkspace(page, url) {
  await page.goto(url)
  const chooser = page.getByRole('button', { name: 'Choose workspace', exact: true }).first()
  await chooser.waitFor({ timeout: 30000 })
  if (await page.getByText('Preview Notice', { exact: true }).isVisible()) {
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
  }
  const later = page.getByRole('button', { name: 'Configure later', exact: true })
  if (await later.isVisible()) await later.click()
  await chooser.click()
  const edit = page.getByRole('button', { name: 'Edit path' })
  if (!(await edit.isVisible())) await page.getByText('Add workspace…', { exact: true }).click()
  await edit.click()
  const path = page.getByRole('textbox', { name: 'Edit path' })
  await path.fill(project)
  await path.press('Enter')
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  const input = page.locator('[data-composer-input][contenteditable="true"]:visible').first()
  await input.waitFor({ timeout: 30000 })
  return input
}

const browser = await chromium.launch({ args: ['--no-sandbox'] })
const context = await browser.newContext()
context.setDefaultTimeout(5000)
const page = await context.newPage()
let consolePage, state, started, finished, candidate, failure, judge, timer
let hint = false, interrupted = false, resumed = false
let checkpoint, selectedAt, submission, timedOut = false, progress = ''
const stop = page.getByRole('button', { name: 'Stop generating', exact: true }).first()
let hostStopping = false
function stopHost() {
  if (!hostProcessGroup || hostStopping) return
  hostStopping = true
  writeFileSync(join(evidence, 'host-stop-requested'), '', { mode: 0o600 })
  try { process.kill(-Number(hostProcessGroup), 'SIGINT') }
  catch (error) { if (error.code !== 'ESRCH') failure ??= error.message }
}
const trace = () => page.locator('body').innerText()
async function inspectWorkerChats(workers) {
  const chats = {}
  const catalog = page.getByRole('button', { name: /^\d+ subagents?$/ }).first()
  for (const worker of workers) {
    try {
      await catalog.click({ timeout: 2500 })
      const panel = page.locator('[data-subagent-panel]')
      const button = panel.getByRole('button', { name: `Open ${worker.name ?? 'Fleet Worker'} in sidebar`, exact: true }).first()
      await button.click({ timeout: 2500 })
      const chat = page.locator(`[data-sidebar-chat] [data-conversation-session="${worker.id}"]`).first()
      await chat.waitFor({ timeout: 3500 })
      await chat.getByText('Loading history…', { exact: true }).waitFor({ state: 'hidden', timeout: 12000 })
      chats[worker.id] = { name: worker.name, text: await chat.innerText() }
    } catch (error) {
      chats[worker.id] = { name: worker.name, failure: error.message.split('\n')[0] }
      await page.keyboard.press('Escape').catch(() => undefined)
    }
  }
  writeFileSync(join(evidence, 'browser-worker-chats.json'), JSON.stringify(chats, null, 2) + '\n', { mode: 0o600 })
}
try {
  judge = await openEvaluation(workload, project, evidence)
  const url = await hostUrl()
  const input = await openWorkspace(page, url)
  async function send(type, text, steer = false) {
    await input.fill(text)
    await input.press(steer ? 'Control+Enter' : 'Enter')
    record(type, { text, steer })
  }
  started = performance.now()
  timer = setTimeout(() => {
    timedOut = true
    record('deadline')
    stopHost()
    void browser.close().catch(() => undefined)
  }, budgetMs)
  judge.start(workSeconds)
  await send('initial-message', 'Use Fleet to run this benchmark. ' + task.prompt(materials))

  while (performance.now() - started < budgetMs) {
    const elapsed = performance.now() - started
    state = fleetState()
    const current = state?.events.findLast(item => item.kind === 'integration')?.data
    const applied = state?.events.findLast(item => item.kind === 'apply' && item.data.ok)?.data
    const nextProgress = JSON.stringify([state?.workers.map(worker => [worker.name, worker.state]), current?.candidateSha])
    if (nextProgress !== progress) {
      progress = nextProgress
      console.log('Fleet progress', nextProgress)
    }
    if (state && !consolePage) {
      consolePage = await context.newPage()
      await consolePage.goto(new URL(`/dsh-fleet/ui?fleet=${state.id}`, url).href)
    }
    const active = await stop.isVisible()
    try {
      if (!hint && (state?.workers.some(worker => worker.branch) || elapsed >= 90_000)) {
        await send('user-hint', task.hint, active)
        hint = true
      } else if (hint && !checkpoint && (!active || elapsed >= 240_000)) {
        await send('user-checkpoint', 'Could you pause and give me a detailed status update on the work underway, including what Fleet has verified and the biggest unresolved problem?')
        checkpoint = performance.now()
      } else if (checkpoint && !interrupted && active) {
        await stop.click({ timeout: 2500 })
        record('user-stop')
        interrupted = true
      } else if (checkpoint && !resumed && !active && (interrupted || performance.now() - checkpoint > 12_000)) {
        await send('user-resume', 'Resume the benchmark on this same Fleet. Give me a short status update now, including what changed after my request, then continue coordinating and deliver the best reviewable candidate.')
        resumed = true
      }
    } catch (error) {
      if (!timedOut) record('browser-interaction-retry', { message: error.message.split('\n')[0] })
    }
    if (resumed && current && !applied) {
      assert.match(current.candidateSha, /^[a-f0-9]{40}$/)
      const approval = page.locator('[data-approval-key]')
        .filter({ hasText: `Apply the verified Fleet diff for ${current.candidateSha}` })
        .getByRole('button', { name: 'Allow once', exact: true }).first()
      if (await approval.isVisible()) {
        await approval.click()
        record('user-approval', { candidate: current.candidateSha })
      }
    }
    submission = judge.selected()
    if (submission) {
      selectedAt ??= performance.now()
      if (!active || performance.now() - selectedAt > 45_000) break
    }
    await delay(750)
  }
  assert.equal(git('rev-parse', 'HEAD').toString().trim(), baseline, 'User HEAD changed')
  assert.deepEqual(readFileSync(join(project, '.git/index')), index, 'User index changed')
} catch (error) {
  if (!timedOut) failure = error.message
} finally {
  finished = performance.now()
  state = fleetState() ?? state
  submission ??= judge?.freeze(state, baseline, timedOut || !failure ? 'deadline' : 'early-stop')
  candidate = submission?.candidate
  if (!candidate) failure ??= 'No eligible candidate was selected or verified before the work window ended'
  writeFileSync(join(evidence, 'browser.txt'), await trace().catch(() => ''), { mode: 0o600 })
  if (state?.workers.length) await inspectWorkerChats(state.workers).catch(() => undefined)
  clearTimeout(timer)
  stopHost()
  if (consolePage) {
    writeFileSync(join(evidence, 'console.txt'), await consolePage.locator('body').innerText().catch(() => ''), { mode: 0o600 })
  }
  await browser.close()
  try {
    await judge?.close()
  } catch (error) {
    failure ??= error.message
  }
  writeFileSync(join(evidence, 'run.json'), JSON.stringify({
    workload, task: task.id, baseline, fleetId: state?.id, workers: state?.workers,
    candidate, submission, timedOut, workSeconds, browserHint: hint, browserStop: interrupted, browserResume: resumed,
    elapsedSeconds: started && (finished - started) / 1000, failure,
  }, null, 2) + '\n', { mode: 0o600 })
}
if (failure) throw new Error(failure)
