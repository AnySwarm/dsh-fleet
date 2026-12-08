import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import { GitModule, readVerificationChecks } from '../dist/modules/git.js'
import { LocalWorktreeProvider } from '../dist/providers/local-worktree.js'

const exec = promisify(execFile)
const git = async (cwd, ...args) => (await exec('git', [
  '-c', 'user.name=Fleet Test', '-c', 'user.email=fleet-test@localhost', ...args,
], { cwd })).stdout.trimEnd()

async function fixture(t, check, checkArgs = []) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fleet-git-'))
  const projectRoot = join(root, 'project')
  await mkdir(join(projectRoot, '.dsh-fleet'), { recursive: true })
  const provider = new LocalWorktreeProvider()
  let database
  let prepared = false
  t.after(async () => {
    if (database) database.close()
    if (prepared) await provider.disposeFleet('fleet')
    await rm(root, { recursive: true, force: true })
  })
  await git(projectRoot, 'init', '-b', 'main')
  await writeFile(join(projectRoot, '.gitignore'), 'ignored.txt\n')
  await writeFile(join(projectRoot, 'existing.txt'), 'committed\n')
  await writeFile(join(projectRoot, 'edited-again.txt'), 'first\nmiddle\nlast\n')
  await writeFile(join(projectRoot, 'check.mjs'), check)
  await writeFile(join(projectRoot, '.dsh-fleet/checks.json'), JSON.stringify({
    defaultCheck: 'repo-test',
    checks: { 'repo-test': { command: [process.execPath, 'check.mjs', ...checkArgs.map(arg => arg === '$root' ? root : arg)] } },
  }))
  await git(projectRoot, 'add', '.')
  await git(projectRoot, 'commit', '-m', 'Base')

  await writeFile(join(projectRoot, 'existing.txt'), 'staged\n')
  await git(projectRoot, 'add', 'existing.txt')
  await writeFile(join(projectRoot, 'existing.txt'), 'unstaged work on staged file\n')
  await writeFile(join(projectRoot, 'untracked.txt'), 'user work\n')
  await writeFile(join(projectRoot, 'ignored.txt'), 'local-only\n')
  const index = join(projectRoot, '.git', 'index')
  const indexBytes = await readFile(index)

  const { bareRepoPath, baseCommitSha } = await provider.prepareFleet('fleet', projectRoot)
  prepared = true
  database = new DatabaseSync(join(dirname(bareRepoPath), 'state.sqlite'))
  const configured = await readVerificationChecks(bareRepoPath, baseCommitSha)
  const active = configured.checks.filter(check => check.id === configured.defaultCheck)
  const integration = new GitModule({ bareRepoPath, baseCommitSha, projectRoot, state: database, rules: () => ({ version: 1, checks: active }) })

  async function worker(workerId) {
    const { workspacePath: path, branch } = await provider.createWorkspace({ fleetId: 'fleet', workerId, baseRef: 'refs/heads/integration' })
    return {
      path, branch,
      async publish(name, content) {
        await writeFile(join(path, name), content)
        await git(path, 'add', '--', name)
        await git(path, 'commit', '-m', `Worker ${workerId} change`)
        await git(path, 'push', 'origin', branch)
      },
      submit: () => integration.submit(workerId, branch, `Worker ${workerId} change`),
    }
  }

  return { root, projectRoot, bareRepoPath, baseCommitSha, database, index, indexBytes, integration, worker }
}

test('captures dirty tracked and non-ignored untracked files with the original index intact', async t => {
  const f = await fixture(t, '')
  assert.deepEqual(await readFile(f.index), f.indexBytes)
  assert.equal(await git(f.projectRoot, 'show', ':existing.txt'), 'staged')
  assert.equal(await readFile(join(f.projectRoot, 'existing.txt'), 'utf8'), 'unstaged work on staged file\n')
  assert.equal(await git(f.bareRepoPath, 'show', `${f.baseCommitSha}:existing.txt`), 'unstaged work on staged file')
  assert.equal(await git(f.bareRepoPath, 'show', `${f.baseCommitSha}:untracked.txt`), 'user work')
  assert.equal(await git(f.bareRepoPath, 'ls-tree', f.baseCommitSha, '--', 'ignored.txt'), '')
  assert.equal(await f.integration.head(), f.baseCommitSha)
  const worker = await f.worker('first')
  assert.equal(await git(worker.path, 'rev-parse', 'HEAD'), f.baseCommitSha)
  assert.equal(await git(worker.path, 'remote', 'get-url', 'origin'), f.bareRepoPath)
  await worker.publish('git.txt', 'only the worker branch\n')
  await assert.rejects(git(worker.path, 'push', 'origin', 'HEAD:refs/heads/integration'), /Fleet push denied/)
  assert.equal(await f.integration.head(), f.baseCommitSha)
})

test('accepts A, rejects independently passing B when only their assembled tree fails', async t => {
  const f = await fixture(t, `
    import { existsSync } from 'node:fs';
    if (existsSync('server.txt') && existsSync('sdk.txt')) {
      process.stderr.write('界'.repeat(7000) + ' incompatible assembled contract\\n');
      process.exitCode = 1;
    }
  `)
  const a = await f.worker('server')
  const b = await f.worker('sdk')
  await a.publish('server.txt', 'server\n')
  await b.publish('sdk.txt', 'sdk\n')
  await exec(process.execPath, ['check.mjs'], { cwd: a.path })
  await exec(process.execPath, ['check.mjs'], { cwd: b.path })
  const first = await a.submit()
  assert.equal(first.ok, true)
  const rejected = await b.submit()
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'CHECK_FAILED')
  assert.equal(rejected.failedCheck, 'repo-test')
  assert.match(rejected.outputTail, /incompatible assembled contract/)
  assert.ok(Buffer.byteLength(rejected.outputTail) <= 8192)
  assert.equal(await f.integration.head(), first.candidateSha)
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM _fleet_verified').get().count, 1)
  assert.ok(!(await readdir(dirname(f.bareRepoPath))).some(path => path.startsWith('candidate-')))
})

test('records each verification tuple when two Worker branches resolve to the same integrated commit', async t => {
  const f = await fixture(t, '')
  const a = await f.worker('server')
  const b = await f.worker('sdk')
  await a.publish('server.txt', 'server\n')
  const first = await a.submit()
  assert.equal(first.ok, true)
  await git(b.path, 'fetch', 'origin', 'integration')
  await git(b.path, 'reset', '--hard', 'FETCH_HEAD')
  await git(b.path, 'push', 'origin', b.branch)
  const second = await b.submit()
  assert.equal(second.candidateSha, first.candidateSha)
  assert.deepEqual(f.database.prepare('SELECT workerId FROM _fleet_verified WHERE candidateSha = ? ORDER BY workerId')
    .all(first.candidateSha).map(row => row.workerId), ['sdk', 'server'])
})

test('reassembles and reruns the check after a concurrent CAS advance', async t => {
  const f = await fixture(t, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    const root = process.argv[2];
    const shape = (existsSync('a.txt') ? 'a' : '') + (existsSync('b.txt') ? 'b' : '');
    writeFileSync(join(root, 'checked-' + shape), '');
    for (let i = 0; i < 250; i++) {
      if (existsSync(join(root, 'checked-a')) && existsSync(join(root, 'checked-b'))) process.exit(0);
      await delay(20);
    }
    process.exit(1);
  `, ['$root'])
  const a = await f.worker('a')
  const b = await f.worker('b')
  await Promise.all([a.publish('a.txt', 'a\n'), b.publish('b.txt', 'b\n')])
  const results = await Promise.all([a.submit(), b.submit()])
  assert.ok(results.every(result => result.ok))
  assert.ok(existsSync(join(f.root, 'checked-ab')))
  const finalHead = await f.integration.head()
  assert.ok(results.some(result => result.candidateSha === finalHead))
  assert.equal(await git(f.bareRepoPath, 'show', `${finalHead}:a.txt`), 'a')
  assert.equal(await git(f.bareRepoPath, 'show', `${finalHead}:b.txt`), 'b')
  assert.equal(f.database.prepare('SELECT count(*) AS count FROM _fleet_verified').get().count, 2)
})

test('reports Git merge conflicts by path and preserves the earlier verified head', async t => {
  const f = await fixture(t, '')
  const a = await f.worker('a')
  const b = await f.worker('b')
  await a.publish('existing.txt', 'A changes the same line\n')
  await b.publish('existing.txt', 'B changes the same line\n')
  const verified = await a.submit()
  assert.equal(verified.ok, true)
  assert.deepEqual(await b.submit(), { ok: false, code: 'MERGE_CONFLICT', conflicts: ['existing.txt'] })
  assert.equal(await f.integration.head(), verified.candidateSha)
})

test('applies a verified patch without writing the index and keeps conflicting user edits and the patch', async t => {
  const f = await fixture(t, '')
  const worker = await f.worker('deliver')
  await worker.publish('existing.txt', 'Fleet version including unstaged baseline\n')
  const first = await worker.submit()
  assert.equal(first.ok, true)
  assert.deepEqual(await f.integration.apply(first.candidateSha), {
    ok: true, candidateSha: first.candidateSha, paths: ['existing.txt'],
  })
  assert.deepEqual(await readFile(f.index), f.indexBytes)
  assert.equal(await git(f.projectRoot, 'show', ':existing.txt'), 'staged')
  assert.equal(await readFile(join(f.projectRoot, 'existing.txt'), 'utf8'), 'Fleet version including unstaged baseline\n')

  const f2 = await fixture(t, '')
  const secondWorker = await f2.worker('deliver')
  await secondWorker.publish('edited-again.txt', 'first\nmiddle\nFleet last\n')
  const second = await secondWorker.submit()
  assert.equal(second.ok, true)
  await writeFile(join(f2.projectRoot, 'edited-again.txt'), 'user first\nmiddle\nlast\n')
  const rejected = await f2.integration.apply(second.candidateSha)
  assert.equal(rejected.code, 'WORKSPACE_CONFLICT')
  assert.deepEqual(rejected.conflicts, ['edited-again.txt'])
  assert.match(await readFile(rejected.patchPath, 'utf8'), /\+Fleet last/)
  assert.deepEqual(await readFile(f2.index), f2.indexBytes)
  assert.equal(await readFile(join(f2.projectRoot, 'edited-again.txt'), 'utf8'), 'user first\nmiddle\nlast\n')
})
