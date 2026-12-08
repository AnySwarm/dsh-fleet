import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { confinedCommand } from '../dist/providers/confined-command.js'

const usable = spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', 'true']).status === 0
test('mounts the worktree and Worker Git data while hiding sibling files and preventing outside writes', { skip: !usable }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'fleet-confinement-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const worktree = join(folder, 'worktree')
  const gitDir = join(folder, 'worker.git')
  await Promise.all([mkdir(worktree), mkdir(gitDir)])
  await writeFile(join(folder, 'private'), 'private host data')
  const npm = existsSync(join(dirname(process.execPath), 'npm')) ? 'npm --version;' : ''
  const result = await confinedCommand(worktree, gitDir, [
    '/bin/bash', '-c', `set -e; node --version; ${npm} echo inside > marker; test ! -e ../private; if echo outside > ../outside; then exit 9; fi; if echo denied > /tmp/fleet-outside-check; then exit 10; fi`,
  ])
  assert.equal(result.ok, true, result.outputTail)
  assert.match(result.outputTail, /Read-only file system/)
  assert.ok(existsSync(join(worktree, 'marker')))
  assert.ok(!existsSync(join(folder, 'outside')))
})

test('allows the exact configured materials mount read-only', { skip: !usable }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'fleet-materials-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const workspace = join(folder, 'workspace')
  const materials = join(folder, 'materials')
  await Promise.all([mkdir(workspace), mkdir(materials)])
  await writeFile(join(materials, 'reference'), 'pinned reference')
  await writeFile(join(folder, 'private'), 'private data')
  const result = await confinedCommand(workspace, undefined, [
    '/bin/bash', '-c', 'set -e; test "$(cat "$1/reference")" = "pinned reference"; test ! -e ../private; ! touch "$1/changed"', 'test', materials,
  ], undefined, 8192, [materials])
  assert.equal(result.ok, true, result.outputTail)
  assert.ok(!existsSync(join(materials, 'changed')))
})
