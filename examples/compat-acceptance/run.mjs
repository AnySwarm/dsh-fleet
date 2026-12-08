import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'

const [dir, home, log, workload = 'compat', mode = 'fleet'] = process.argv.slice(2)
if (!dir || !home || !log || !['compat', 'coding', 'math', 'research'].includes(workload) || !['fleet', 'native'].includes(mode)) {
  throw new Error('Usage: node run.mjs <project> <dsh-home> <host-log> <compat|coding|math|research> <fleet|native>')
}
const root = resolve(dir)
const timeout = Number(process.env.FLEET_BENCH_TIMEOUT_MS ?? 480_000)
assert.ok(Number.isFinite(timeout) && timeout > 0, 'FLEET_BENCH_TIMEOUT_MS must be positive')
const initialIndex = readFileSync(`${root}.index`)
const prompt = readFileSync(`${root}.prompt`, 'utf8').trim()
const baselineHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const fixtureChecks = new Map()
if (workload === 'compat' || workload === 'coding') {
  for (const file of ['unit.mjs', 'contract.mjs']) {
    fixtureChecks.set(file, execFileSync('git', ['show', `${baselineHead}:checks/${file}`], { cwd: root }))
  }
}
const browser = await chromium.launch({ args: ['--no-sandbox'] })
const expected = workload === 'compat' ? 2 : 4
let started
let ended
let approvalCount = 0
let consoleVerified = false
let failure
let evidence
let observed

function fleetState() {
  const fleetPath = join(root, '.git', 'dsh-fleet')
  if (!existsSync(fleetPath)) return undefined
  const ids = readdirSync(fleetPath).filter(id => existsSync(join(fleetPath, id, 'state.sqlite')))
  if (!ids.length) return undefined
  assert.equal(ids.length, 1, 'Expected one Fleet for the prompt')
  const id = ids[0]
  const db = new DatabaseSync(join(fleetPath, id, 'state.sqlite'), { readOnly: true })
  try {
    return {
      id,
      teamRepo: join(fleetPath, id, 'team.git'),
      workers: db.prepare('SELECT id, name, state, branch FROM _fleet_workers ORDER BY name').all(),
      candidates: db.prepare('SELECT candidateSha, rulesVersion, workerId, summary FROM _fleet_verified').all(),
      rules: db.prepare('SELECT version, checks FROM _fleet_rules ORDER BY version').all(),
      events: db.prepare('SELECT seq, kind, body FROM _fleet_events ORDER BY seq').all()
        .map(row => ({ seq: row.seq, kind: row.kind, data: JSON.parse(row.body) })),
    }
  } finally { db.close() }
}

function candidateAuthors(teamRepo, sha) {
  const args = ['--git-dir', teamRepo, 'log', '--no-merges', '--format=%an', `refs/dsh-fleet/base..${sha}`]
  return new Set(execFileSync('git', args, { encoding: 'utf8', timeout: 3000 }).trim().split('\n'))
}

function journalMetrics() {
  const sessions = join(home, 'sessions')
  if (!existsSync(sessions)) return []
  const results = []
  for (const group of readdirSync(sessions)) {
    for (const session of readdirSync(join(sessions, group))) {
      const path = join(sessions, group, session, 'session.v4.jsonl.zstd')
      if (!existsSync(path)) continue
      const raw = spawnSync('zstd', ['-dc', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? ''
      const stats = { session, role: 'lead', models: [], requests: 0, input: 0, cachedInput: 0, output: 0, total: 0 }
      for (const line of raw.split('\n').filter(Boolean)) {
        let row
        try { row = JSON.parse(line) } catch { continue }
        if (row.type === 'subagent/descriptor') stats.role = 'worker'
        if (row.type === 'request/context') {
          const route = `${row.data.provider}/${row.data.model}`
          if (!stats.models.includes(route)) stats.models.push(route)
        }
        if (row.type !== 'assistant/message' || !row.data.usage) continue
        const usage = row.data.usage
        stats.requests++
        stats.input += usage.inputTokens ?? 0
        stats.cachedInput += usage.cacheReadTokens ?? 0
        stats.output += usage.outputTokens ?? 0
        stats.total += usage.totalTokens ?? 0
      }
      if (stats.requests) results.push(stats)
    }
  }
  return results
}

function checkBusiness() {
  if (workload === 'math') {
    for (const file of ['orbits.md', 'counting.md', 'edge-cases.md', 'enumeration.mjs']) assert.ok(existsSync(join(root, file)), file)
    assert.match(readFileSync(join(root, 'counting.md'), 'utf8'), /\b30\b/)
  }
  const check = (cwd, ...paths) => execFileSync(process.execPath, ['--test', '--test-reporter=tap', ...paths], {
    cwd, encoding: 'utf8', timeout: 10_000,
  })
  const passed = output => Number(/# pass (\d+)/.exec(output)?.[1] ?? 0)
  let additionalTests = 0
  if (workload === 'coding') {
    assert.ok(existsSync(join(root, 'authentication.md')))
    const added = readdirSync(join(root, 'checks')).filter(file => /\.[cm]?js$/.test(file)
      && !readFileSync(join(root, 'checks', file)).equals(fixtureChecks.get(file) ?? Buffer.alloc(0)))
    assert.ok(added.length > 0, 'Expected new or expanded tests from the testing Worker')
    additionalTests = passed(check(root, ...added.map(file => join('checks', file))))
  }
  if (fixtureChecks.size) {
    const oracle = mkdtempSync(join(tmpdir(), 'fleet-auth-oracle-'))
    try {
      mkdirSync(join(oracle, 'checks'))
      for (const file of ['server.mjs', 'sdk.mjs']) copyFileSync(join(root, file), join(oracle, file))
      for (const [file, code] of fixtureChecks) writeFileSync(join(oracle, 'checks', file), code)
      const unitTests = passed(check(oracle, 'checks/unit.mjs'))
      const contractTests = passed(check(oracle, 'checks/contract.mjs'))
      return { unitTests, contractTests, ...(additionalTests && { additionalTests }) }
    } finally {
      rmSync(oracle, { recursive: true, force: true })
    }
  }
  const unitTests = passed(check(root, 'checks/unit.mjs'))
  return workload === 'research'
    ? JSON.parse(execFileSync(process.execPath, ['evaluate.mjs'], { cwd: root, encoding: 'utf8', timeout: 10_000 }))
    : { unitTests }
}

async function browserUrl() {
  for (let i = 0; i < 90; i++) {
    const url = (existsSync(log) ? readFileSync(log, 'utf8') : '').match(/dsh web: (http[^\s]+)/)?.[1]
    if (url) return url
    await delay(500)
  }
  throw new Error('DSH Web did not start')
}

try {
  const url = await browserUrl()
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto(url)
  const chooser = page.getByRole('button', { name: 'Choose workspace', exact: true }).first()
  await chooser.waitFor({ timeout: 30_000 })
  const previewNotice = page.getByRole('button', { name: 'Continue', exact: true })
  if (await page.getByText('Preview Notice', { exact: true }).isVisible()) await previewNotice.click()
  const configureLater = page.getByRole('button', { name: 'Configure later', exact: true })
  if (await configureLater.isVisible()) await configureLater.click()
  if ((await chooser.innerText()) === 'Choose workspace') {
    await chooser.click()
    const edit = page.getByRole('button', { name: 'Edit path' })
    if (!(await edit.isVisible())) {
      const add = page.getByText('Add workspace…', { exact: true })
      if (await add.isVisible()) await add.click()
    }
    await edit.click()
    const field = page.getByRole('textbox', { name: 'Edit path' })
    await field.fill(root)
    await field.press('Enter')
    await page.getByRole('button', { name: 'Open', exact: true }).click()
  }
  const input = page.locator('[data-composer-input][contenteditable="true"]').first()
  await input.waitFor({ timeout: 30_000 })
  await input.fill(prompt)
  started = Date.now()
  await input.press('Enter')
  console.log(`${basename(root)} submitted one user prompt through DSH Web`)
  let consolePage
  let previousProgress = ''

  while (Date.now() - started < timeout) {
    if (mode === 'fleet') {
      observed = fleetState()
      const progress = JSON.stringify([observed?.workers.length, observed?.candidates.length, observed?.rules.at(-1)?.version])
      if (progress !== previousProgress) { console.log(`${basename(root)} workers/verified/rules ${progress}`); previousProgress = progress }
      if (observed && !consolePage) {
        consolePage = await context.newPage()
        await consolePage.goto(new URL(`/dsh-fleet/ui?fleet=${observed.id}`, url).toString())
      }
      const currentCandidate = observed?.events.findLast(row => row.kind === 'integration')?.data
      const approval = page.locator('[data-approval-key]')
        .filter({ hasText: `Apply the verified Fleet diff for ${currentCandidate?.candidateSha}` })
        .getByRole('button', { name: 'Allow once', exact: true }).first()
      if (await approval.isVisible()) {
        const activeRules = observed?.rules.at(-1)
        const authors = currentCandidate && candidateAuthors(observed.teamRepo, currentCandidate.candidateSha)
        const ready = observed?.workers.length === expected && authors
          && observed.workers.every(worker => authors.has(`DSH Worker ${worker.id}`))
          && currentCandidate.rulesVersion === activeRules?.version
          && (workload !== 'compat' || observed.events.some(row => row.kind === 'integration-rejected' && row.data.code === 'CHECK_FAILED')
            && activeRules?.version > 1 && JSON.parse(activeRules.checks).includes('api-contract'))
        if (ready) {
          await approval.click()
          approvalCount++
        }
      }
      const applied = observed?.events.findLast(row => row.kind === 'apply' && row.data.ok)
      if (!applied) { await delay(1400); continue }
      assert.equal(applied.data.candidateSha, observed.events.findLast(row => row.kind === 'integration')?.data.candidateSha,
        'The Lead did not apply the latest verified integration')
      if (consolePage) {
        const consoleText = await consolePage.locator('body').innerText()
        consoleVerified = consoleText.includes('Live') && consoleText.includes('Verified diff') && consoleText.includes('diff --git')
      }
    } else if (journalMetrics().filter(row => row.role === 'worker').length < expected) {
      await delay(1400)
      continue
    }
    try {
      evidence = checkBusiness()
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), baselineHead, 'User HEAD changed')
      assert.deepEqual(readFileSync(join(root, '.git', 'index')), initialIndex, 'User index changed')
      assert.equal(readFileSync(join(root, 'local-todo.txt'), 'utf8'), 'untracked user work\n')
      assert.equal(readFileSync(join(root, 'user-note.txt'), 'utf8'), 'user staged intent plus unstaged work\n')
      ended = Date.now()
      break
    } catch (error) {
      if (mode === 'fleet') throw error
      await delay(1400)
    }
  }
  if (!ended) {
    const last = await page.locator('body').innerText()
    writeFileSync(`${root}.browser.txt`, last, { mode: 0o600 })
    throw new Error('Timed out waiting for verified business delivery')
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error)
} finally {
  await browser.close()
  const metrics = journalMetrics()
  const result = {
    workload, mode, result: ended ? 'PASS' : 'INCOMPLETE', failure,
    elapsedSeconds: started ? Math.round(((ended ?? Date.now()) - started) / 100) / 10 : undefined,
    humanActionsSimulated: { prompts: started ? 1 : 0, applyApprovals: approvalCount },
    totalTokens: metrics.reduce((sum, row) => sum + row.total, 0), metrics,
    consoleVerified, business: evidence, fleet: observed && {
      id: observed.id, workers: observed.workers, candidates: observed.candidates, rules: observed.rules,
      rejections: observed.events.filter(row => row.kind === 'integration-rejected').map(row => ({ seq: row.seq, code: row.data.code, check: row.data.failedCheck })),
      messageCount: observed.events.filter(row => row.kind === 'message').length,
    },
  }
  writeFileSync(`${root}.result.json`, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 })
  console.log(`${basename(root)} ${result.result} in ${result.elapsedSeconds ?? 0}s (${result.totalTokens} total tokens)${failure ? `: ${failure}` : ''}`)
  if (!ended) process.exitCode = 1
}
