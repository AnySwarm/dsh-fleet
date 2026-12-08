import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createFateChecker, loadFateProject, sha256 } from './upstream/fate/fate-checker.ts'

const [operation, fixture, lean, target, evidence] = process.argv.slice(2)
assert.ok(['prepare', 'score'].includes(operation) && fixture && lean && target, 'Usage: fatex.mjs prepare|score <fixture> <lean-root> <new-project|frozen-proof> [score.json]')
const project = await loadFateProject({ projectRoot: fixture, leanRoot: lean, benchmark: 'FATE-X' })
const checker = await createFateChecker(project)
try {
  if (operation === 'prepare') {
    const root = resolve(target)
    const git = (...args) => execFileSync('git', args, { cwd: root, timeout: 10000 })
    const entry = (await checker.evaluate('by exact True.intro', { timeoutMs: 30_000 }))
    assert.equal(entry.code, 'LEAN_REJECTED', JSON.stringify(entry))
    await mkdir(root)
    await mkdir(join(root, '.dsh-fleet'))
    await writeFile(join(root, 'STATEMENT.lean'), project.formal + '\n')
    await writeFile(join(root, 'PROBLEM.md'), project.informal + '\n')
    const leanQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"
    const libraryMounts = await Promise.all(project.libraries.map(path => realpath(path)))
    await writeFile(join(root, 'check-proof.sh'), `#!/usr/bin/env bash
set -euo pipefail
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
python3 - "\${1:-solution/proof.lean}" "$scratch/Candidate.lean" <<'PY'
from pathlib import Path
import re, sys
formal = Path("STATEMENT.lean").read_text()
proof = Path(sys.argv[1]).read_text()
assert proof.strip().startswith("by"), "Submit a Lean proof term beginning with by"
assert not re.search(r"\\b(sorry|admit|axiom)\\b", proof), "The term has an unfinished or unsupported proof"
out, count = re.subn(r":= by\\s+sorry(?=\\s*end Problem31\\s*$)", lambda _: ":= " + proof, formal)
assert count == 1
Path(sys.argv[2]).write_text(out)
PY
LEAN_PATH=${leanQuote(libraryMounts.join(':'))} \\
  ${leanQuote(join(project.leanRoot, 'bin', 'lean'))} --threads=2 "$scratch/Candidate.lean"
`, { mode: 0o755 })
    await writeFile(join(root, '.dsh-fleet/checks.json'), JSON.stringify({
      defaultCheck: 'proof-term-present', checks: { 'proof-term-present': { command: ['/usr/bin/test', '-s', 'solution/proof.lean'] } },
    }) + '\n')
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=Benchmark', '-c', 'user.email=benchmark@example.invalid', 'commit', '-qm', 'Pin FATE-X #31 submission')
    console.log(JSON.stringify({ problemSha256: project.problemSha256, readOnlyMaterials: [project.leanRoot, ...libraryMounts] }, null, 2))
  } else {
    const { readFile } = await import('node:fs/promises')
    const proof = await readFile(target, 'utf8')
    const result = await checker.evaluate(proof, { timeoutMs: 120_000 })
    const score = { ...result, proofSha256: sha256(proof), problemSha256: project.problemSha256, pins: project.pins }
    await writeFile(evidence, JSON.stringify(score, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    console.log(score.status, score.code)
  }
} finally {
  await checker.close()
}
