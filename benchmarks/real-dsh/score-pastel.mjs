import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [project, evidence, evaluator] = process.argv.slice(2, 5).map(path => resolve(path))
const phase = process.argv[5] ?? 'development'
assert.ok(project && evidence && evaluator, 'Usage: score-pastel.mjs <project> <evidence> <pinned-evaluator> [development|final]')
assert.ok(phase === 'development' || phase === 'final', 'Unknown ProgramBench scoring phase')
const instance = 'sharkdp__pastel.b60e899'
const evaluatorRevision = '895f65916bc5ba34a915d36da321fde0301125ad'
const testsRevision = '5954a1957b5e0d770ec2c5523506abd212806315'
const image = 'programbench/sharkdp_1776_pastel.b60e899'
const digest = 'sha256:e75597f4307bf02746598d2b7eb8ae136b9978f0c2551e04b065b14e9e5f9c4e'
const tag = 'task_cleanroom_v6'
const branchWorkers = 4
const dockerCpus = 4
const timeoutMinutes = phase === 'development' ? 30 : 60
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const run = JSON.parse(readFileSync(join(evidence, 'run.json'), 'utf8'))
assert.match(run.candidate, /^[a-f0-9]{40}$/)
const exec = (command, args, options) => execFileSync(command, args, {
  encoding: 'utf8', timeout: 20_000, maxBuffer: 20 * 1024 ** 2, ...options,
}).trim()
assert.equal(exec('git', ['rev-parse', 'HEAD'], { cwd: evaluator }), evaluatorRevision, 'Wrong evaluator revision')
assert.equal(exec('git', ['status', '--porcelain'], { cwd: evaluator }), '', 'Evaluator checkout has local changes')
const images = JSON.parse(exec('docker', ['image', 'inspect', `${image}:${tag}`, '--format', '{{json .RepoDigests}}']))
assert.ok(images.includes(`${image}@${digest}`), 'Wrong cleanroom digest')
const env = Object.fromEntries(['PATH', 'HOME', 'HF_HOME', 'HF_HUB_CACHE', 'XDG_CACHE_HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT']
  .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
const label = `com.anyswarm.dsh.programbench-job=${randomUUID()}`
Object.assign(env, {
  HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
  PROGRAMBENCH_HF_REPO: 'programbench/ProgramBench-Tests', PROGRAMBENCH_HF_REVISION: testsRevision,
  PROGRAMBENCH_DOCKER_EXECUTABLE: fileURLToPath(new URL('./programbench-docker.sh', import.meta.url)),
  DSH_PROGRAMBENCH_LABEL: label,
})
const options = { cwd: evaluator, env }
const python = join(evaluator, '.venv/bin/python')
const testBlobs = exec(python, ['-c', 'from programbench.utils.blob_store import get_blob_dir; import sys; print(get_blob_dir(sys.argv[1]))', instance], options)
assert.ok(testBlobs.endsWith(`/snapshots/${testsRevision}/${instance}`), 'Pinned test snapshot is unavailable')
const source = join(evidence, 'source')
const submissions = join(evidence, 'programbench')
mkdirSync(source, { mode: 0o700 })
const repo = join(project, '.git/dsh-fleet', run.fleetId, 'team.git')
const git = (...args) => execFileSync('git', ['--git-dir', repo, ...args], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 })
const tree = git('ls-tree', '-r', '-z', `${run.candidate}:solution`).toString().split('\0').filter(Boolean)
assert.ok(tree.every(entry => /^100(644|755) blob /.test(entry)), 'Expected a regular-file source tree')
const archived = git('archive', `${run.candidate}:solution`)
execFileSync('tar', ['-xf', '-'], { cwd: source, input: archived, timeout: 10_000 })
const packer = fileURLToPath(new URL('./upstream/pack-submission.py', import.meta.url))
const receipt = JSON.parse(exec('python3', [packer, source, submissions]))
const log = openSync(join(evidence, 'programbench.log'), 'wx', 0o600)
const started = performance.now()
let judged
try {
  judged = spawnSync(join(evaluator, '.venv/bin/programbench'), [
    'eval', submissions, '--workers', '1', '--branch-workers', String(branchWorkers), '--docker-cpus', String(dockerCpus), '--image-tag', tag,
  ], { ...options, timeout: timeoutMinutes * 60 * 1000, stdio: ['ignore', log, log] })
} finally {
  closeSync(log)
  const docker = (...args) => exec('docker', args, { env })
  const matching = (...args) => [...new Set(docker(...args, '--filter', `label=${label}`).split('\n').filter(Boolean))]
  const containers = matching('ps', '-aq')
  if (containers.length) docker('rm', '-f', ...containers)
  const images = matching('image', 'ls', '-aq')
  if (images.length) docker('image', 'rm', ...images)
  const cleanup = { label, containers, images, branchWorkers, dockerCpus, timeoutMinutes, elapsedSeconds: (performance.now() - started) / 1000,
    exitCode: judged?.status ?? null, errorCode: judged?.error?.code ?? null }
  writeFileSync(join(evidence, 'programbench-cleanup.json'), JSON.stringify(cleanup, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
}
assert.equal(judged.status, 0, judged.error?.message ?? 'Official evaluator failed. See programbench.log')
const resultPath = join(submissions, instance, `${instance}.eval.json`)
const raw = readFileSync(resultPath)
const result = JSON.parse(raw)
const officialScore = `
import json, sys
from pathlib import Path
from programbench.eval.eval import EvaluationResult
from programbench.eval.eval_batch import InstanceEvalSummary
from programbench.utils.load_data import get_active_branches, get_expected_tests, get_ignored_tests, load_all_instances
instance = next(row for row in load_all_instances(include_tests=True) if row['instance_id'] == sys.argv[1])
result = EvaluationResult.model_validate_json(Path(sys.argv[2]).read_text())
result = result.for_branches(get_active_branches(instance)).only_expected(get_expected_tests(instance)).without_ignored(get_ignored_tests(instance))
summary = InstanceEvalSummary.from_eval_result(sys.argv[1], result)
print(json.dumps({'score': summary.score, 'resolved': summary.n_resolved, 'testsScored': summary.n_tests}))
`
const score = {
  candidate: run.candidate, archive: receipt, evaluatorRevision, testsRevision, image: `${image}@${digest}`, branchWorkers, dockerCpus,
  resultSha256: hash(raw), errorCode: result.error_code ?? null, executableSha256: result.executable_hash ?? null,
  branchErrors: Object.keys(result.test_branch_errors ?? {}).length,
  ...JSON.parse(exec(python, ['-c', officialScore, instance, resultPath], options)),
}
writeFileSync(join(evidence, 'score.json'), JSON.stringify(score, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
console.log(JSON.stringify(score))
