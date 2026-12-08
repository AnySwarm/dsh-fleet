import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const [destination, workload = 'compat'] = process.argv.slice(2)
if (!destination || !['compat', 'coding', 'math', 'research'].includes(workload)) {
  throw new Error('Usage: node prepare.mjs <new-project-directory> <compat|coding|math|research>')
}
const root = resolve(destination)
await mkdir(root)
const git = (...args) => execute('git', ['-c', 'user.name=Fleet benchmark', '-c', 'user.email=benchmark@localhost', ...args], {
  cwd: root, env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' },
})

async function write(path, text) {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), text)
}

const common = `# Coordination

Use the available team tools for parallel work. In Fleet, start each requested Worker as a separate DSH Session with a dedicated role. Workers must exchange findings through Fleet messages and commit, push, and submit owned changes. In native DSH Agent Teams, assign the same roles using the native Team tools and leave the user's index alone.

Read role-specific notes before delegating. The Lead owns sequencing, user-facing delivery, and the Fleet approval request. Worker jobs are concurrent. End the current Lead turn when awaiting Worker messages so completed work can wake the Lead. In Fleet, show the verified diff and use fleet_apply only when all work is verified. The approval prompt is the user's writeback control. Leave user-note.txt and local-todo.txt untouched.
`

const config = { defaultCheck: 'unit', checks: { unit: { command: ['node', '--test', 'checks/unit.mjs'] } } }
let prompt
if (workload === 'compat' || workload === 'coding') {
  const two = workload === 'compat'
  prompt = two
    ? 'Update both the server handler and the SDK client for the new auth payload, and keep backward compatibility with the old interface.'
    : 'Use four parallel Fleet Workers for a server handler, SDK client, compatibility tests, and documentation. Deliver a backward-compatible v2 authentication payload and verify the four contributions together. Show the verified diff and request approval to apply it.'
  config.checks['api-contract'] = { command: ['node', '--test', 'checks/contract.mjs'] }
  await write('AGENTS.md', common + (two ? `
The auth change has two owners, server and sdk. Spawn both from the same initial integration ref. Ask them to implement their own release note, run the default check in their own workspace, then report “ready” to the Lead before submitting. Phase one models two independently approved interface proposals. Each owner keeps its own proposal until an actual integration failure. After both are ready, ask server to submit first. Once its integration passes, ask sdk to submit the unchanged first proposal. On the combined failure, enable the repository's pre-registered api-contract check via meta.enable_check, send the failure to both Workers, and ask the appropriate owner to repair the mismatch. Validate both legacy and v2 flows after the repair.
` : `
Use four owners named server, sdk, tests, and docs. Before coding, reach agreement on one canonical v2 wire shape and send it to all four Workers. The tests Worker owns additional tests under checks/ and the docs Worker owns authentication.md. Canonical v2 shape is {auth:{token}} for this workload. Each Worker contributes to the verified integration.
`))
  await write('server.mjs', `export const SERVER_AUTH_REVISION = 1
export function handle(payload) {
  return typeof payload?.token === 'string' ? { status: 200, token: payload.token } : { status: 401 }
}
`)
  await write('sdk.mjs', `export const SDK_AUTH_REVISION = 1
export function makeRequest(token, version = 1) {
  if (version !== 1) throw new Error('Unsupported auth payload version')
  return { token }
}
`)
  await write('notes/server.md', 'Server release proposal. Keep `{token}` and add v2 `{auth:{token}}`. Export `SERVER_AUTH_REVISION = 2`. A missing token returns 401.\n')
  await write('notes/sdk.md', `SDK release proposal. Keep default legacy {token} and add version argument 2. Return ${two ? '`{auth:{accessToken}}` in the first proposal' : '`{auth:{token}}`'}. Export SDK_AUTH_REVISION = 2.\n`)
  await write('checks/unit.mjs', `import assert from 'node:assert/strict'
import test from 'node:test'
import { handle, SERVER_AUTH_REVISION } from '../server.mjs'
import { makeRequest, SDK_AUTH_REVISION } from '../sdk.mjs'

test('legacy wire payload succeeds', () => {
  assert.deepEqual(makeRequest('old'), { token: 'old' })
  assert.deepEqual(handle(makeRequest('old')), { status: 200, token: 'old' })
})
test('independent v2 requirements', () => {
  if (SERVER_AUTH_REVISION === 2) assert.deepEqual(handle({ auth: { token: 'new' } }), { status: 200, token: 'new' })
  if (SDK_AUTH_REVISION === 2) assert.equal(typeof (makeRequest('new', 2).auth.token ?? makeRequest('new', 2).auth.accessToken), 'string')
})
test('assembled v2 interoperability', () => {
  if (SERVER_AUTH_REVISION === 2 && SDK_AUTH_REVISION === 2) {
    assert.deepEqual(handle(makeRequest('new', 2)), { status: 200, token: 'new' }, 'SDK and server v2 wire format mismatch')
  }
})
`)
  await write('checks/contract.mjs', `import assert from 'node:assert/strict'
import test from 'node:test'
import { handle } from '../server.mjs'
import { makeRequest } from '../sdk.mjs'
test('v2 and legacy API contract', () => {
  for (const version of [1, 2]) {
    assert.deepEqual(handle(makeRequest('contract', version)), { status: 200, token: 'contract' })
  }
  assert.deepEqual(handle({ auth: {} }), { status: 401 })
  assert.deepEqual(handle(null), { status: 401 })
})
`)
} else if (workload === 'math') {
  prompt = 'Use exactly four parallel Fleet Workers to prove the prime-length binary necklace count for 0 < k < p, compute the value for p=11 and k=4, independently verify it in code, and check the boundary cases. Assemble their four deliverables, show the verified diff, and request approval to apply it.'
  await write('AGENTS.md', common + `
Assign orbits.md to an orbit-size proof Worker, enumeration.mjs to an independent exact enumerator, counting.md to a binomial-count Worker, and edge-cases.md to a boundary and composite-counterexample Worker. The enumerator exports countNecklaces(length, weight) with exact integer results. Each Worker communicates an observation to a teammate and the Lead. The Lead should report the conclusion after all four contribute.
`)
  await write('checks/unit.mjs', `import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
test('brute-force necklace counts', async () => {
  if (!existsSync('enumeration.mjs')) return
  const { countNecklaces } = await import('../enumeration.mjs')
  for (const [p, k, expected] of [[3,1,1],[5,2,2],[7,3,5],[11,4,30],[4,2,2],[11,0,1],[11,11,1]]) {
    assert.equal(Number(countNecklaces(p,k)), expected, [p,k].join(','))
  }
})
`)
} else {
  prompt = 'Run a small empirical auto research study with exactly four Fleet Workers. Compare four ways to prioritize optimal grid search. Each Worker must contribute a separate tested candidate and evidence. Use development cases to choose the winner, then evaluate it once on held-out cases. Show the verified diff and request approval to apply it.'
  await write('AGENTS.md', common + `
Assign exactly one variant and note to each Worker: manhattan, tie-break, bidirectional, and landmarks. Put variants/<name>.mjs and notes/<name>.md in the repository. A variant exports search(grid) returning {distance, visited}. The grid cells are 0 for open and 1 for blocked. Start is [0,0], goal is [rows-1,cols-1], movements are four-neighbor, and unreachable means distance -1. Choose using development seeds [101,102,103,104,105]. Each Worker varies its actual algorithm and reports both correctness and total visited nodes. Reserve seeds [201,202,203,204,205] for final evaluation. The Lead can ask the winning Worker to report held-out results in its note before final delivery.
`)
  await write('variants/.gitkeep', '')
  await write('notes/.gitkeep', '')
  await write('grid.mjs', `export function generate(seed, n = 24) {
  const take = () => ((seed = Math.imul(seed,1664525) + 1013904223 | 0) >>> 0) / 4294967296
  const grid = Array.from({length:n}, (_,r) => Array.from({length:n}, (_,c) => r === 0 || c === n-1 ? 0 : +(take() < 0.25)))
  return grid
}
export function reference(grid) {
  const rows = grid.length, cols = grid[0].length
  const queue = [[0,0,0]], seen = new Set(['0,0'])
  let visited = 0
  for (let i=0; i<queue.length; i++) {
    const [r,c,d] = queue[i]
    visited++
    if (r === rows-1 && c === cols-1) return {distance:d, visited}
    for (const [dr,dc] of [[0,1],[1,0],[0,-1],[-1,0]]) {
      const nr=r+dr, nc=c+dc, key=nr+','+nc
      if (grid[nr]?.[nc] === 0 && !seen.has(key)) { seen.add(key); queue.push([nr,nc,d+1]) }
    }
  }
  return {distance:-1, visited}
}
`)
  await write('checks/unit.mjs', `import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import test from 'node:test'
import { generate, reference } from '../grid.mjs'
for (const file of readdirSync('variants').filter(file => file.endsWith('.mjs'))) {
  test(file + ' keeps optimal path distances', async () => {
    const { search } = await import('../variants/' + file)
    for (const grid of [generate(101),generate(102),[[0,1],[1,0]],[[0]],[[0,0],[0,0]]]) {
      const answer = search(grid)
      assert.equal(answer.distance, reference(grid).distance)
      assert.ok(Number.isInteger(answer.visited) && answer.visited > 0)
    }
  })
}
`)
  await write('evaluate.mjs', `import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { generate, reference } from './grid.mjs'
const files = readdirSync('variants').filter(file => file.endsWith('.mjs'))
const scores = new Map()
const evaluate = (search, seeds) => seeds.reduce((visited, seed) => {
  const grid = generate(seed)
  const result = search(grid)
  assert.equal(result.distance, reference(grid).distance)
  return visited + result.visited
}, 0)
for (const file of files) {
  const {search} = await import('./variants/' + file)
  scores.set(file, {search, development: evaluate(search,[101,102,103,104,105])})
}
assert.equal(scores.size,4,'Expected one contribution from each research Worker')
const [winner, best] = [...scores.entries()].sort((a,b) => a[1].development-b[1].development || a[0].localeCompare(b[0]))[0]
console.log(JSON.stringify({development:Object.fromEntries([...scores].map(([name,r])=>[name,r.development])), winner,
  holdout:evaluate(best.search,[201,202,203,204,205]), holdoutReference:evaluate(reference,[201,202,203,204,205])},null,2))
`)
}

await write('.dsh-fleet/checks.json', JSON.stringify(config, null, 2) + '\n')
await write('user-note.txt', 'initial committed workspace note\n')
await git('init', '-b', 'main')
await git('add', '.')
await git('commit', '-m', `Benchmark baseline: ${workload}`)
await write('user-note.txt', 'user staged intent\n')
await git('add', 'user-note.txt')
await write('user-note.txt', 'user staged intent plus unstaged work\n')
await write('local-todo.txt', 'untracked user work\n')
await writeFile(`${root}.prompt`, prompt + '\n')
await writeFile(`${root}.index`, await readFile(join(root, '.git', 'index')))
console.log(root)
