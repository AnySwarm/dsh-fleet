import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createFateChecker, loadFateProject } from './upstream/fate/fate-checker.ts'
import { frontierSubmission } from './upstream/frontier/frontiercs2.ts'
import { makePatch, startRun } from './frontier.mjs'

const exec = promisify(execFile)
const id = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const sha = /^[a-f0-9]{40}$/
const limits = { pastel: 4, fatex: 24, frontier: 4 }
const digest = data => createHash('sha256').update(data).digest('hex')
const persist = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const repoGit = (repo, ...args) => execFileSync('git', ['--git-dir', repo, ...args], {
  timeout: 5000, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
})

export async function openEvaluation(kind, project, evidence) {
  const socket = join(evidence, 'evaluation.sock')
  const directory = join(evidence, 'evaluation')
  mkdirSync(directory, { mode: 0o700 })
  const eventLog = join(directory, 'events.jsonl')
  const append = (event, data) => appendFileSync(eventLog, JSON.stringify({
    event, at: new Date().toISOString(), ...data,
  }) + '\n', { mode: 0o600 })
  const abort = new AbortController()
  let lean, train, active, selected, fenced = false, closed = false
  let controller, endsAt, deadline
  const jobs = new Map()
  const queue = []

  if (kind === 'pastel') assert.ok(process.env.PROGRAMBENCH_EVALUATOR, 'Set PROGRAMBENCH_EVALUATOR to the pinned checkout')
  if (kind === 'fatex') {
    const fixture = await loadFateProject({
      benchmark: 'FATE-X', projectRoot: process.env.FATE_FIXTURE, leanRoot: process.env.FATE_LEAN_ROOT,
    })
    lean = await createFateChecker(fixture)
  }
  if (kind === 'frontier') train = await startRun(join(evidence, 'pumpkin-train'), 3900, abort.signal)

  function candidate(caller, baseCommitSha, candidateSha) {
    assert.match(candidateSha, sha)
    const repo = join(project, '.git/dsh-fleet', caller.fleetId, 'team.git')
    assert.equal(repoGit(repo, 'rev-parse', 'refs/dsh-fleet/base').toString().trim(), baseCommitSha)
    const ref = caller.role === 'worker' ? `refs/heads/worker/${caller.actorId}` : 'refs/heads'
    const reachable = repoGit(repo, 'for-each-ref', '--contains', candidateSha, '--format=%(refname)', ref)
    assert.ok(reachable.length, 'Push the exact candidate commit to a visible Fleet branch before requesting an evaluation')
    repoGit(repo, 'merge-base', '--is-ancestor', baseCommitSha, candidateSha)
    if (kind === 'fatex') {
      const proof = repoGit(repo, 'show', `${candidateSha}:solution/proof.lean`)
      assert.ok(proof.length && proof.length <= 128 * 1024, 'Commit a proof term at solution/proof.lean')
      return { bytes: proof, sha256: digest(proof) }
    }
    if (kind === 'frontier') {
      const patch = makePatch(repo, baseCommitSha, candidateSha)
      return { bytes: patch, sha256: digest(patch) }
    }
    repoGit(repo, 'cat-file', '-e', `${candidateSha}:solution/compile.sh`)
    const tree = repoGit(repo, 'rev-parse', `${candidateSha}:solution`).toString().trim()
    return { sha256: digest(tree) }
  }

  async function evaluate(job) {
    const path = join(directory, job.jobId)
    mkdirSync(path, { mode: 0o700 })
    const { fleetId, candidateSha, jobId } = job
    if (kind === 'fatex') {
      writeFileSync(join(path, 'proof.lean'), job.bytes, { mode: 0o600 })
      const verdict = await lean.evaluate(job.bytes.toString('utf8'), { timeoutMs: 90_000, signal: abort.signal })
      persist(join(path, 'score.json'), verdict)
      return verdict
    }
    if (kind === 'frontier') {
      const payload = frontierSubmission(job.bytes)
      writeFileSync(join(path, 'candidate.patch'), job.bytes, { mode: 0o600 })
      const result = await train.train(payload, abort.signal, officialJobId => {
        append('official-admission', { jobId, officialJobId, candidateSha, payloadSha256: digest(payload) })
      })
      persist(join(path, 'score.json'), result)
      return { ...result.returned, score: result.returned.raw_score ?? null,
        valid: Number.isFinite(result.returned.raw_score) && result.returned.raw_score > 0
          && !result.returned.rejected && !result.returned.failure,
        officialJobId: result.job, payloadSha256: digest(payload) }
    }
    persist(join(path, 'run.json'), { fleetId, candidate: candidateSha })
    const scorer = fileURLToPath(new URL('./score-pastel.mjs', import.meta.url))
    await exec(process.execPath, [scorer, project, path, process.env.PROGRAMBENCH_EVALUATOR, 'development'], {
      timeout: 32 * 60 * 1000,
    })
    const score = read(join(path, 'score.json'))
    const buildDiagnostic = score.errorCode === 'hash_executable_failed'
      ? 'ProgramBench moved ./executable before hashing it. Check that your build produces an executable regular file and never a symlink.'
      : undefined
    return { score: score.score, resolved: score.resolved, testsScored: score.testsScored, errorCode: score.errorCode, buildDiagnostic }
  }

  function view(job) {
    const { jobId, candidateSha, sha256, state, result, error } = job
    return { jobId, candidateSha, sha256, state, ...(result && { result }), ...(error && { error }) }
  }

  function startNext() {
    if (active || closed || fenced || queue.length === 0) return
    const job = queue.shift()
    job.state = 'running'
    append('started', view(job))
    active = evaluate(job).then(result => {
      job.state = 'completed'
      job.result = result
      append('completed', view(job))
    }).catch(error => {
      job.state = 'error'
      job.error = kind === 'frontier'
        ? 'The official train request could not be confirmed. Later admissions are fenced.'
        : 'The evaluator failed to complete this job. See the operator receipt.'
      append('error', { ...view(job), diagnostic: error.message })
      // If Pumpkin created a train job without confirming it, a second call could overspend.
      if (kind === 'frontier') {
        fenced = true
        for (const queued of queue.splice(0)) {
          queued.state = 'error'
          queued.error = job.error
          append('error', view(queued))
        }
      }
    }).finally(() => {
      active = undefined
      startNext()
    })
  }

  function invoke(operation, { caller, baseCommitSha, candidateSha, jobId }) {
    assert.ok(caller && id.test(caller.fleetId))
    assert.ok(caller.role === 'lead' ? caller.actorId === 'lead' : caller.role === 'worker' && id.test(caller.actorId))
    assert.match(baseCommitSha, sha)
    if (operation === '/info') {
      const remainingSeconds = endsAt === undefined ? null : Math.max(0, Math.ceil((endsAt - performance.now()) / 1000))
      return { benchmark: kind, deadline, remainingSeconds, maximumJobs: limits[kind], jobsUsed: jobs.size,
        closed: closed || fenced || Boolean(selected) || remainingSeconds === 0 }
    }
    if (operation === '/status') {
      assert.match(jobId, id)
      const job = jobs.get(jobId)
      assert.ok(job?.fleetId === caller.fleetId, 'Unknown evaluation job')
      return view(job)
    }
    assert.ok(['/submit', '/select'].includes(operation), 'Unknown evaluation operation')
    assert.ok(!closed && endsAt > performance.now(), 'The evaluation work window has ended')
    const material = candidate(caller, baseCommitSha, candidateSha)
    if (operation === '/select') {
      assert.equal(caller.role, 'lead', 'Only Lead can select the final submission')
      assert.ok(!selected || selected.candidate === candidateSha, 'The final submission is already selected')
      if (!selected) {
        selected = { candidate: candidateSha, reason: 'lead-selected', sha256: material.sha256 }
        append('selected', { ...selected, fleetId: caller.fleetId })
      }
      return selected
    }
    const existing = [...jobs.values()].find(job => job.fleetId === caller.fleetId && job.candidateSha === candidateSha)
    if (existing) return view(existing)
    assert.ok(!selected && !fenced && jobs.size < limits[kind], 'The evaluation admission budget is unavailable')
    const job = {
      ...material, jobId: randomUUID(), fleetId: caller.fleetId, actorId: caller.actorId, candidateSha, state: 'queued',
    }
    jobs.set(job.jobId, job)
    queue.push(job)
    append('submitted', { ...view(job), fleetId: caller.fleetId, actorId: caller.actorId })
    startNext()
    return view(job)
  }

  function freeze(state, cutoff) {
    if (selected || !state) return selected
    const baseline = repoGit(state.repo, 'rev-parse', 'refs/dsh-fleet/base').toString().trim()
    const ranks = [...jobs.values()].filter(job => job.state === 'completed').flatMap(job => {
      if (kind === 'fatex') return job.result.status === 'passed' ? [{ job, rank: 1 }] : []
      const score = job.result.score
      if (Number.isFinite(score) && !job.result.errorCode && job.result.valid !== false) return [{ job, rank: score }]
      return []
    }).sort((a, b) => b.rank - a.rank)
    const preferred = ranks.map(({ job }) => [job.candidateSha, cutoff + '-best-evaluated'])
      .concat(state.events.filter(event => event.kind === 'integration').reverse()
        .map(event => [event.data.candidateSha, cutoff + '-verified-integration']))
    const refs = repoGit(state.repo, 'for-each-ref', '--sort=-committerdate', '--format=%(objectname)', 'refs/heads/worker/')
      .toString().trim().split('\n').filter(Boolean)
    preferred.push(...refs.map(ref => [ref, cutoff + '-pushed-worker']))
    for (const [candidateSha, reason] of preferred) {
      try {
        const material = candidate({ fleetId: state.id, role: 'lead', actorId: 'lead' }, baseline, candidateSha)
        selected = { candidate: candidateSha, reason, sha256: material.sha256 }
        append('selected', { ...selected, fleetId: state.id })
        break
      } catch { /* Ignore a no-longer-reachable or invalid candidate. */ }
    }
    return selected
  }

  async function close() {
    closed = true
    abort.abort()
    for (const job of queue.splice(0)) {
      job.state = 'error'
      job.error = 'Work window ended before the job started'
      append('cancelled', view(job))
    }
    await active
    await lean?.close()
    if (train) {
      await train.close()
      persist(join(evidence, 'pumpkin-train/cleanup.json'), train.cleanupEvidence)
    }
    if (controller?.listening) await new Promise(resolve => controller.close(resolve))
    rmSync(socket, { force: true })
  }

  try {
    controller = createServer(async (req, res) => {
      let data
      let status = 200
      try {
        assert.equal(req.method, 'POST')
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          assert.ok(size <= 8192, 'Evaluation request exceeds its size limit')
          chunks.push(chunk)
        }
        data = invoke(req.url, JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        status = 400
        data = { message: error.message.slice(0, 1000) }
      }
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    })
    await new Promise((resolve, reject) => {
      controller.once('error', reject)
      controller.listen(socket, resolve)
    })
  } catch (error) {
    await close()
    throw error
  }
  return {
    start(seconds) {
      assert.equal(endsAt, undefined)
      endsAt = performance.now() + seconds * 1000
      deadline = new Date(Date.now() + seconds * 1000).toISOString()
      append('work-window', { seconds, deadline })
    },
    freeze,
    close,
    selected: () => selected,
  }
}
