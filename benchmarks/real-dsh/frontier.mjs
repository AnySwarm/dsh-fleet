import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  FrontierRun, digest, frontierRevision, frontierSubmission, installBridge, preparePumpkin, pumpkinPin,
} from './upstream/frontier/frontiercs2.ts'

const target = 'tasks/binary_fuse_filter'
const maxTrains = 4
const validSha = /^[a-f0-9]{40}$/
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 })
const gitBare = (repo, ...args) => execFileSync('git', ['--git-dir', repo, ...args], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 })
const text = buffer => buffer.toString().trim()
const readJSON = path => JSON.parse(readFileSync(path, 'utf8'))
const writeJSON = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })

function settings() {
  assert.ok(process.env.FRONTIER_STATE, 'Set FRONTIER_STATE to the private prepared Pumpkin state directory')
  return resolve(process.env.FRONTIER_STATE)
}

function makePatch(repo, base, sha) {
  assert.match(base, validSha)
  assert.match(sha, validSha)
  gitBare(repo, 'merge-base', '--is-ancestor', base, sha)
  const changed = gitBare(repo, 'diff', '--no-renames', '--name-only', '-z', base, sha, '--')
    .toString().split('\0').filter(Boolean)
  assert.ok(changed.length >= 1 && changed.length <= 32 && changed.every(path => path.startsWith('include/')),
    'FrontierCS 2 accepts up to 32 changed files under include/ only')
  return gitBare(repo, 'diff', '--no-renames', '--no-ext-diff', '--binary', '--full-index', base, sha, '--')
}

async function startRun(directory, seconds, signal) {
  const state = settings()
  const saved = readJSON(join(state, 'prepared.json'))
  assert.equal(saved.revision, frontierRevision)
  assert.equal(saved.pumpkin, pumpkinPin)
  const paths = {
    source: join(state, 'bridge'), cache: join(state, 'cache'),
    config: join(state, 'pumpkin.toml'), dockerContext: saved.dockerContext,
  }
  const run = new FrontierRun(paths, directory)
  try {
    await run.start(seconds, signal, 360_000, maxTrains)
    if (saved.judges) assert.deepEqual(run.judges, saved.judges, 'Official judge images have changed since preflight')
    return run
  } catch (error) {
    await run.close()
    writeJSON(join(directory, 'cleanup.json'), run.cleanupEvidence)
    throw error
  }
}

export async function openTraining(evidence) {
  const abort = new AbortController()
  const directory = join(evidence, 'pumpkin-train')
  const run = await startRun(directory, 3900, abort.signal)
  const examined = new Set()
  const attempted = new Set()
  const receipts = join(evidence, 'train.jsonl')
  let pending, feedback, fenced = false
  const record = data => appendFileSync(receipts, JSON.stringify({ time: new Date().toISOString(), ...data }) + '\n', { mode: 0o600 })

  return {
    async poll(state, baseline) {
      if (feedback) {
        const ready = feedback
        feedback = undefined
        return ready
      }
      if (pending) return
      const request = state.events.find(item => item.kind === 'message' && item.data.from === 'lead' && item.data.to === 'lead'
        && /^TRAIN [a-f0-9]{40}$/.test(item.data.text) && !examined.has(item.seq))
      if (!request) return
      examined.add(request.seq)
      const sha = request.data.text.slice(6)
      if (fenced || attempted.size >= maxTrains || attempted.has(sha)) {
        const reason = fenced ? 'a previous admission was unconfirmed' : 'the commit was already attempted or the train budget is exhausted'
        record({ event: 'skipped', seq: request.seq, sha, reason })
        return `Official train was skipped for ${sha} because ${reason}.`
      }
      let patch, payload
      try {
        const branches = text(gitBare(state.repo, 'for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/heads/worker/'))
        assert.ok(branches, 'Commit is not reachable from a pushed Worker branch')
        patch = makePatch(state.repo, baseline, sha)
        payload = frontierSubmission(patch)
      } catch (error) {
        record({ event: 'invalid-request', seq: request.seq, sha, reason: error.message })
        return `Could not submit ${sha} to official train. Confirm it is a pushed Worker commit with a valid patch on the pinned baseline.`
      }
      attempted.add(sha)
      const binding = { seq: request.seq, sha, patchSha256: digest(patch), payloadSha256: digest(payload) }
      writeFileSync(join(evidence, `train-${sha}.patch`), patch, { mode: 0o600, flag: 'wx' })
      record({ event: 'request', ...binding })
      pending = run.train(payload, abort.signal, job => record({ event: 'admitted', ...binding, job }))
        .then(result => {
          record({ event: 'result', ...binding, ...result })
          const visible = JSON.stringify(result.returned)
          feedback = `Official Pumpkin train result for ${sha} (job ${result.job}, patch SHA-256 ${binding.patchSha256}): ${visible.slice(0, 6000)}`
        })
        .catch(error => {
          fenced = true
          record({ event: 'unconfirmed', ...binding, reason: error.message })
          feedback = `The official train outcome for ${sha} is unconfirmed. Further train admissions are fenced. Continue with the available evidence.`
        })
        .finally(() => { pending = undefined })
    },
    async close() {
      abort.abort()
      await pending
      await run.close()
      writeJSON(join(directory, 'cleanup.json'), run.cleanupEvidence)
    },
  }
}

async function prepare(projectDir, dockerContext = 'default') {
  const state = settings()
  assert.match(dockerContext, /^[a-zA-Z0-9._-]+$/)
  mkdirSync(state, { mode: 0o700 })
  const source = join(state, 'bridge')
  mkdirSync(source, { mode: 0o700 })
  git(source, 'init', '-q')
  git(source, 'remote', 'add', 'origin', 'https://github.com/FrontierCS/FrontierCS-2.git')
  git(source, 'fetch', '--quiet', '--filter=blob:none', '--depth=1', 'origin', frontierRevision)
  git(source, 'sparse-checkout', 'set', '--cone', 'fetch', 'lib', 'shared', target)
  git(source, 'checkout', '--quiet', '--detach', frontierRevision)
  assert.equal(text(git(source, 'rev-parse', 'HEAD')), frontierRevision)
  const pin = text(git(source, 'show', 'HEAD:.pumpkinversion'))
  assert.equal(pin, pumpkinPin)
  writeFileSync(join(state, 'pumpkin.toml'), `[docker]\ncontext = "${dockerContext}"\n\n[providers.local.docker]\n`, { mode: 0o600 })
  await installBridge(source)
  await preparePumpkin(source, join(state, 'cache'), AbortSignal.timeout(240_000))
  writeJSON(join(state, 'prepared.json'), { revision: frontierRevision, pumpkin: pumpkinPin, dockerContext })
  const run = await startRun(join(state, 'preflight'), 60, AbortSignal.timeout(360_000))
  try {
    writeJSON(join(state, 'preflight', 'images.json'), run.judges)
  } finally {
    await run.close()
    writeJSON(join(state, 'preflight', 'cleanup.json'), run.cleanupEvidence)
  }
  assert.equal(run.cleanupEvidence.status, 'complete')
  writeFileSync(join(state, 'prepared.json'), JSON.stringify({ revision: frontierRevision, pumpkin: pumpkinPin, dockerContext, judges: run.judges }, null, 2) + '\n')
  seed(projectDir)
}

function seed(projectDir) {
  const state = settings()
  const saved = readJSON(join(state, 'prepared.json'))
  assert.equal(saved.revision, frontierRevision)
  assert.equal(saved.pumpkin, pumpkinPin)
  const source = join(state, 'bridge')
  assert.equal(text(git(source, 'rev-parse', 'HEAD')), frontierRevision)
  mkdirSync(projectDir, { mode: 0o700 })
  const tar = git(source, 'archive', `HEAD:${target}/repo`)
  execFileSync('tar', ['-xf', '-'], { cwd: projectDir, input: tar, timeout: 10_000 })
  const docs = text(git(source, 'show', `HEAD:${target}/task.star`))
  writeFileSync(join(projectDir, 'TASK.md'), `# FrontierCS 2 Binary Fuse Filter\n\nPinned revision \`${frontierRevision}\`. Use the starter README and public tests.\n\n\`\`\`python\n${docs}\n\`\`\`\n`)
  mkdirSync(join(projectDir, '.dsh-fleet'))
  writeJSON(join(projectDir, '.dsh-fleet/checks.json'), {
    defaultCheck: 'build-query', checks: { 'build-query': { command: ['/usr/bin/make', '-j1', 'query', 'CC=cc'] } },
  })
  git(projectDir, 'init', '-q')
  git(projectDir, 'add', '.')
  git(projectDir, '-c', 'user.name=Benchmark', '-c', 'user.email=benchmark@example.invalid', 'commit', '-qm', 'Pin FrontierCS 2 starter')
}

async function final(root, evidence) {
  const runData = readJSON(join(evidence, 'run.json'))
  assert.ok(runData.candidate && runData.fleetId, 'No approved integrated candidate to score')
  assert.ok(readJSON(join(evidence, 'cleanup.json')).listenerClosed, 'Close DSH before opening the held-out final')
  const repo = join(root, '.git/dsh-fleet', runData.fleetId, 'team.git')
  const patch = makePatch(repo, runData.baseline, runData.candidate)
  writeFileSync(join(evidence, 'selected.patch'), patch, { mode: 0o600, flag: 'wx' })
  const payload = frontierSubmission(patch)
  const directory = join(evidence, 'pumpkin-final')
  const signal = AbortSignal.timeout(8 * 60 * 1000)
  const run = await startRun(directory, 600, signal)
  try {
    const score = await run.finish(payload, signal)
    writeJSON(join(evidence, 'score.json'), {
      ...score, candidate: runData.candidate, patchSha256: digest(patch), payloadSha256: digest(payload),
    })
  } finally {
    await run.close()
    writeJSON(join(directory, 'cleanup.json'), run.cleanupEvidence)
  }
}

const [operation, projectDir, extra] = process.argv.slice(2)
if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  assert.ok(projectDir && ['prepare', 'seed', 'final'].includes(operation), 'Usage: frontier.mjs prepare|seed|final <project> [docker-context|evidence-directory]')
  if (operation === 'prepare') await prepare(projectDir, extra)
  if (operation === 'seed') seed(projectDir)
  if (operation === 'final') await final(projectDir, extra)
}
