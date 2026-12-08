import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [project, evidence] = process.argv.slice(2)
const run = JSON.parse(readFileSync(join(evidence, 'run.json'), 'utf8'))
if (!run.candidate) {
  console.log('Final submission unavailable because no eligible candidate was frozen')
  process.exitCode = 1
} else {
  assert.match(run.candidate, /^[a-f0-9]{40}$/)
  const script = name => join(import.meta.dirname, name)
  let command
  if (run.workload === 'pastel') {
    command = [script('score-pastel.mjs'), project, evidence, process.env.PROGRAMBENCH_EVALUATOR, 'final']
  } else if (run.workload === 'fatex') {
    const path = join(evidence, 'proof.lean')
    const repo = join(project, '.git/dsh-fleet', run.fleetId, 'team.git')
    const proof = execFileSync('git', ['--git-dir', repo, 'show', `${run.candidate}:solution/proof.lean`], {
      timeout: 10000, maxBuffer: 128 * 1024,
    })
    writeFileSync(path, proof, { mode: 0o600, flag: 'wx' })
    command = [script('fatex.mjs'), 'score', process.env.FATE_FIXTURE, process.env.FATE_LEAN_ROOT, path, join(evidence, 'score.json')]
  } else {
    assert.equal(run.workload, 'frontier')
    command = [script('frontier.mjs'), 'final', project, evidence]
  }
  const result = spawnSync(process.execPath, command, { stdio: 'inherit' })
  assert.equal(result.status, 0, result.error?.message ?? `Final evaluator exited with status ${result.status}`)
}
