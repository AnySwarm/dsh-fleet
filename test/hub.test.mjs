import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { createFleet } from '../dist/hub/fleet.js'
import { HubServer } from '../dist/hub/server.js'
import { LocalWorktreeProvider } from '../dist/providers/local-worktree.js'

const exec = promisify(execFile)

async function setup(t, { maxWorkerStarts, evaluationSocket } = {}) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'dsh-fleet-hub-'))
  await exec('git', ['init', '-b', 'main'], { cwd: projectRoot })
  await writeFile(join(projectRoot, 'README.md'), 'fixture\n')
  await mkdir(join(projectRoot, '.dsh-fleet'))
  await writeFile(join(projectRoot, '.dsh-fleet', 'checks.json'), JSON.stringify({
    defaultCheck: 'default', checks: {
      default: { command: [process.execPath, '-e', ''] },
      'api-contract': { command: [process.execPath, 'contract.mjs'] },
    },
  }))
  await writeFile(join(projectRoot, 'contract.mjs'), `
    import { existsSync } from 'node:fs';
    if (existsSync('bad-contract.txt')) { console.error('contract rejects candidate'); process.exitCode = 1; }
  `)
  await exec('git', ['add', '.'], { cwd: projectRoot })
  await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'fixture'], { cwd: projectRoot })
  const workers = new Map()
  const leadInbox = []
  const errors = []
  let leadSession = 'first'
  const hub = new HubServer(error => errors.push(error))
  await hub.listen()
  let fleet
  t.after(async () => {
    try {
      await hub.close()
      await fleet?.close()
      assert.deepEqual(errors, [])
    } finally {
      await rm(projectRoot, { force: true, recursive: true })
    }
  })
  const runtime = {
    async start(opts) {
      assert.ok(existsSync(join(opts.workspace.workspacePath, 'README.md')))
      const mock = { ...opts, inbox: [], closed: false }
      workers.set(opts.workspace.workerId, mock)
      opts.activity('waiting')
      return {
        async send(message, state) { mock.inbox.push({ message, state }) },
        async close() { mock.closed = true },
      }
    },
    async deliverLead(message) { leadInbox.push(message) },
  }
  const workspaces = new LocalWorktreeProvider()
  fleet = await createFleet({
    id: 'fixture', projectRoot, hub, workspaces, runtime, maxWorkers: 2, maxWorkerStarts, evaluationSocket,
    async reattach(id) { leadSession = id }, reportError: error => errors.push(error),
  })
  const url = `${hub.url}/v1/fleets/${fleet.id}`
  async function api(path, { token = fleet.leadToken, body, expected = 200 } = {}) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {}
    const options = body === undefined ? { headers } : {
      method: 'POST', body: JSON.stringify(body), headers: { ...headers, 'Content-Type': 'application/json' },
    }
    const response = await fetch(`${url}${path}`, options)
    const data = await response.json()
    assert.equal(response.status, expected, JSON.stringify(data))
    return data
  }
  const post = (operation, body = {}, options) => api(`/modules/${operation}`, { ...options, body })
  async function spawn(prompt = 'fixture probe') {
    const row = await post('agent/spawn', { prompt })
    return workers.get(row.id)
  }
  return { fleet, hub, workspaces, url, api, post, spawn, leadInbox, leadSession: () => leadSession }
}

test('enforces the total Worker start limit after a Worker is closed', async t => {
  const f = await setup(t, { maxWorkerStarts: 2 })
  const first = await f.spawn()
  await f.post('agent/close', { workerId: first.workspace.workerId })
  await f.spawn()
  const rejected = await f.post('agent/spawn', { prompt: 'over total limit' }, { expected: 409 })
  assert.equal(rejected.code, 'WORKER_LIMIT')
  assert.equal((await f.post('agent/list')).workers.length, 2)
})

test('sends evaluation requests with Hub identity and reserves selection for the Lead', async t => {
  const dir = await mkdtemp(join('/tmp', 'fleet-eval-'))
  const socket = join(dir, 'judge.sock')
  const requests = []
  const judge = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ path: req.url, ...JSON.parse(Buffer.concat(chunks).toString()) })
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      jobId: '6f4e3651-6e16-45d1-8eaf-44cb9ca58d32', state: 'queued',
    }))
  })
  await new Promise(resolve => judge.listen(socket, resolve))
  t.after(async () => {
    await new Promise(resolve => judge.close(resolve))
    await rm(dir, { force: true, recursive: true })
  })
  const f = await setup(t, { evaluationSocket: socket })
  const worker = await f.spawn()
  const candidateSha = 'a'.repeat(40)
  const queued = await f.post('evaluation/submit', { candidateSha }, { token: worker.token })
  assert.equal(queued.state, 'queued')
  assert.equal(requests[0].caller.actorId, worker.workspace.workerId)
  assert.equal(requests[0].caller.role, 'worker')
  assert.equal(requests[0].candidateSha, candidateSha)
  await f.post('evaluation/select', { candidateSha }, { token: worker.token, expected: 403 })
  await f.post('evaluation/select', { candidateSha })
  assert.deepEqual(requests.map(({ path, caller }) => [path, caller.role]), [['/submit', 'worker'], ['/select', 'lead']])
})

test('Git HTTP admits native fetch and restricts pushes to the authenticated Worker branch', async t => {
  const f = await setup(t)
  const worker = await f.spawn()
  const { workerId, workspacePath, branch } = worker.workspace
  await f.workspaces.bindWorkerRemote(f.fleet.id, workerId, `${f.hub.url}/git/${f.fleet.id}/team.git`, worker.token)
  const git = (...args) => exec('git', args, { cwd: workspacePath })
  await git('fetch', 'origin')
  await writeFile(join(workspacePath, 'new.txt'), 'Worker commit\n')
  await git('add', 'new.txt')
  await git('commit', '-m', 'Worker')
  await git('push', 'origin', branch)
  await assert.rejects(git('push', 'origin', 'HEAD:refs/heads/integration'), /Fleet push denied/)
  await assert.rejects(git('push', 'origin', 'HEAD:refs/heads/worker/another'), /Fleet push denied/)
})

test('derives identity from the token, enforces operation ACL, and revokes a closed Worker', async t => {
  const f = await setup(t)
  assert.equal((await fetch(`${f.hub.url}/v1/health`)).status, 200)
  await f.api('/modules', { token: null, expected: 401 })
  assert.equal((await f.post('agent/spawn', { prompt: 42 }, { expected: 400 })).code, 'INVALID_INPUT')
  const worker = await f.spawn()
  const otherFleet = await fetch(`${f.hub.url}/v1/fleets/other/modules`, { headers: { Authorization: `Bearer ${worker.token}` } })
  assert.equal(otherFleet.status, 403)
  const listed = await f.api('/modules', { token: worker.token })
  assert.deepEqual(listed.find(module => module.id === 'agent').operations.map(op => op.name), ['list'])
  await f.post('agent/spawn', { prompt: 'should not spawn' }, { token: worker.token, expected: 403 })
  await f.post('git/apply', { candidateSha: '0'.repeat(40) }, { token: worker.token, expected: 403 })
  await f.post('git/submit', { branch: 'worker/another', summary: 'not mine' }, { token: worker.token, expected: 403 })
  await f.api('/reattach', { token: worker.token, expected: 403, body: { sessionId: 'new' } })
  await f.post('agent/close', { workerId: worker.workspace.workerId })
  assert.equal(worker.closed, true)
  assert.equal(existsSync(worker.workspace.workspacePath), false)
  await f.api('/modules', { token: worker.token, expected: 401 })
  const audit = await readFile(join(f.fleet.directory, 'audit.jsonl'), 'utf8')
  assert.ok(!audit.includes(worker.token))
  assert.ok(audit.split('\n').filter(Boolean).map(JSON.parse).some(entry => entry.actorId === worker.workspace.workerId && entry.status === 403))
})

test('wakes a waiting Worker immediately and publishes the delivery over SSE', async t => {
  const f = await setup(t)
  const worker = await f.spawn()
  const response = await fetch(`${f.url}/events`, { headers: { Authorization: `Bearer ${worker.token}` } })
  const reader = response.body.getReader()
  const to = worker.workspace.workerId
  const delivered = await f.post('message/send', { to, text: 'Wake up', kind: 'decision' })
  assert.deepEqual(worker.inbox, [{ message: delivered, state: 'waiting' }])
  assert.equal((await f.post('agent/list')).workers[0].state, 'running')
  let stream = ''
  while (!stream.includes('Wake up')) {
    const chunk = await reader.read()
    assert.equal(chunk.done, false)
    stream += Buffer.from(chunk.value).toString()
  }
  assert.match(stream, /event: message/)
  await reader.cancel()
  const reply = await f.post('message/send', { to: 'lead', text: 'Started' }, { token: worker.token })
  assert.deepEqual(f.leadInbox, [reply])
})

test('protects SQLite system tables and transaction boundaries', async t => {
  const f = await setup(t)
  const worker = await f.spawn()
  await f.post('sql/exec', { sql: 'CREATE TABLE app_tasks (id INTEGER PRIMARY KEY, task TEXT)' })
  await f.post('sql/exec', { sql: 'INSERT INTO app_tasks VALUES (?, ?)', params: [1, 'read _fleet_events if you can'] }, { token: worker.token })
  assert.deepEqual(await f.post('sql/query', { sql: 'WITH x AS (SELECT * FROM app_tasks) SELECT task FROM x' }, { token: worker.token }), {
    rows: [{ task: 'read _fleet_events if you can' }], truncated: false,
  })
  for (const [op, sql] of [
    ['query', 'SELECT * FROM main."_fleet_workers"'],
    ['query', "SELECT * FROM '_fleet_workers'"],
    ['query', 'SELECT * FROM [_FlEeT_events]'],
    ['query', 'SELECT * FROM pragma_table_list'],
    ['query', 'WITH x AS (SELECT 1) DELETE FROM app_tasks'],
    ['exec', 'DELETE FROM app_tasks; DELETE FROM _fleet_workers'],
    ['exec', 'CREATE TABLE bypass (id)'],
    ['exec', 'ALTER TABLE app_tasks RENAME TO bypass'],
    ['exec', 'DROP TABLE _fleet_workers'],
    ['exec', 'ATTACH DATABASE \'elsewhere\' AS bypass'],
  ]) assert.equal((await f.post(`sql/${op}`, { sql }, { expected: 400 })).code, 'SQL_FORBIDDEN', sql)
  await f.post('sql/exec', { sql: 'INSERT INTO app_tasks VALUES (1, \'failure\')' }, { expected: 400 })
  assert.deepEqual((await f.post('sql/query', { sql: 'SELECT id FROM app_tasks' })).rows, [{ id: 1 }])
})

test('lets the active turn settle during disconnect and reattaches pending deliveries to a new Lead', async t => {
  const f = await setup(t)
  const worker = await f.spawn()
  worker.activity('running')
  f.fleet.agents.disconnect()
  assert.equal((await f.post('agent/list')).workers[0].state, 'running')
  worker.activity('waiting')
  await f.post('message/send', { to: worker.workspace.workerId, text: 'New instructions' })
  const forLead = await f.post('message/send', { to: 'lead', text: 'I finished the turn' }, { token: worker.token })
  assert.deepEqual(worker.inbox, [])
  assert.deepEqual(f.leadInbox, [])
  const attached = await f.api('/reattach', { body: { sessionId: 'second' } })
  assert.equal(f.leadSession(), 'second')
  assert.equal(attached.connected, true)
  assert.equal(worker.inbox[0].state, 'waiting')
  assert.deepEqual(f.leadInbox, [forLead])
  worker.activity('failed')
  assert.equal((await f.post('agent/list')).workers[0].state, 'failed')
  await f.api('/modules', { token: worker.token, expected: 401 })
  assert.equal(f.leadInbox.at(-1).kind, 'blocker')
})

test('enabling a baseline check increments the version and makes the next submit run it', async t => {
  const f = await setup(t)
  const worker = await f.spawn()
  const { workerId, workspacePath, branch } = worker.workspace
  const git = (...args) => exec('git', args, { cwd: workspacePath })
  await f.workspaces.bindWorkerRemote(f.fleet.id, workerId, `${f.hub.url}/git/${f.fleet.id}/team.git`, worker.token)
  await f.post('meta/enable_check', { checkId: 'unregistered' }, { expected: 404 })
  const initial = await f.post('meta/list_modules')
  assert.equal(initial.rulesVersion, 1)
  await writeFile(join(workspacePath, 'first.txt'), 'verified under default\n')
  await git('add', 'first.txt')
  await git('commit', '-m', 'initial work')
  await git('push', 'origin', branch)
  const first = await f.post('git/submit', { branch, summary: 'first' }, { token: worker.token })
  assert.equal(first.rulesVersion, 1)
  assert.deepEqual(await f.post('meta/enable_check', { checkId: 'api-contract' }), { checkId: 'api-contract', rulesVersion: 2 })
  await writeFile(join(workspacePath, 'bad-contract.txt'), 'must fail new check\n')
  await git('add', 'bad-contract.txt')
  await git('commit', '-m', 'bad contract')
  await git('push', 'origin', branch)
  const rejected = await f.post('git/submit', { branch, summary: 'new work' }, { token: worker.token })
  assert.equal(rejected.code, 'CHECK_FAILED')
  assert.equal(rejected.failedCheck, 'api-contract')
  assert.match(rejected.outputTail, /contract rejects candidate/)
  assert.equal(await f.fleet.git.head(), first.candidateSha)
  await git('rm', 'bad-contract.txt')
  await git('commit', '-m', 'repair')
  await git('push', 'origin', branch)
  assert.equal((await f.post('git/submit', { branch, summary: 'repair' }, { token: worker.token })).rulesVersion, 2)
})

test('registers a live external operation and revokes its Worker ACL immediately', async t => {
  const f = await setup(t)
  const worker = await f.spawn()
  const received = []
  const upstream = createServer(async (req, res) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    received.push({ url: req.url, authorization: req.headers.authorization, input: JSON.parse(Buffer.concat(body).toString('utf8')) })
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ alive: true }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections() }))
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/tools`
  await f.post('meta/register_http_module', {
    id: 'external', description: 'Local live service', baseUrl, acl: { lead: ['ping'], worker: ['ping'] },
    operations: [{ name: 'ping', description: 'Check the service', inputSchema: {
      type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false,
    } }],
  })
  const operations = await f.api('/modules', { token: worker.token })
  assert.ok(operations.some(module => module.id === 'external' && module.operations[0].name === 'ping'))
  await f.post('external/ping', { count: 'wrong' }, { token: worker.token, expected: 400 })
  assert.deepEqual(await f.post('external/ping', { count: 2 }, { token: worker.token }), { alive: true })
  await f.post('meta/update_acl', { moduleId: 'external', role: 'worker', operations: [] })
  await f.post('external/ping', { count: 2 }, { token: worker.token, expected: 403 })
  assert.deepEqual(received, [{ url: '/tools/ping', authorization: undefined, input: { count: 2 } }])
  await f.post('meta/update_acl', { moduleId: 'agent', role: 'worker', operations: ['spawn'] }, { expected: 400 })
})

test('calls an MCP tool over Streamable HTTP and closes the upstream session', async t => {
  const f = await setup(t)
  const worker = await f.spawn()
  const calls = []
  const server = createServer(async (req, res) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    const input = body.length ? JSON.parse(Buffer.concat(body).toString('utf8')) : undefined
    calls.push({ input, method: req.method, session: req.headers['mcp-session-id'], authorization: req.headers.authorization })
    if (input?.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'MCP-Session-Id': 'upstream-session' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: input.id, result: { protocolVersion: '2025-11-25' } }))
    } else if (input?.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        .end('data: ' + JSON.stringify({ jsonrpc: '2.0', id: input.id, result: { content: [{ type: 'text', text: 'alive' }] } }) + '\n\n')
    } else {
      res.writeHead(req.method === 'DELETE' ? 204 : 202).end()
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  await f.post('meta/register_http_module', {
    id: 'mcp', description: 'MCP probe', transport: 'mcp',
    baseUrl: `http://127.0.0.1:${server.address().port}/mcp`,
    acl: { lead: [], worker: ['ping'] }, operations: [{ name: 'ping', description: 'Check the service' }],
  })
  const result = await f.post('mcp/ping', { count: 2 }, { token: worker.token })
  assert.deepEqual(result, { content: [{ type: 'text', text: 'alive' }] })
  assert.deepEqual(calls.map(call => [call.method, call.input?.method, call.session, call.authorization]), [
    ['POST', 'initialize', undefined, undefined],
    ['POST', 'notifications/initialized', 'upstream-session', undefined],
    ['POST', 'tools/call', 'upstream-session', undefined],
    ['DELETE', undefined, 'upstream-session', undefined],
  ])
  assert.deepEqual(calls[2].input.params, { name: 'ping', arguments: { count: 2 } })
})
