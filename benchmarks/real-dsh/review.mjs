import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [root, home, evidence] = process.argv.slice(2)
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const rows = text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const save = (name, value) => writeFileSync(join(evidence, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
const runPath = join(evidence, 'run.json')
const run = existsSync(runPath) ? json(runPath) : {}
const state = join(root, '.git/dsh-fleet')
const dirs = existsSync(state) ? readdirSync(state).map(id => join(state, id)) : []
const dir = run.fleetId ? join(state, run.fleetId) : dirs[0]
const port = Number(readFileSync(join(evidence, 'host.log'), 'utf8').match(/dsh web: http:\/\/127\.0\.0\.1:(\d+)/)?.[1])
const listenerClosed = port ? await new Promise(resolve => {
  const socket = connect(port, '127.0.0.1')
  socket.once('error', error => resolve(error.code === 'ECONNREFUSED'))
  socket.once('connect', () => { socket.destroy(); resolve(false) })
  socket.setTimeout(2000, () => { socket.destroy(); resolve(false) })
}) : false
const temporaryWorktrees = dirs.flatMap(path => readdirSync(path).filter(name => /^(wt-|candidate-|repo-)/.test(name)))
save('cleanup.json', { listenerClosed, temporaryWorktrees })

const timeline = []
const sessions = []
const sessionDir = join(home, 'sessions')
const archive = join(evidence, 'sessions')
mkdirSync(archive, { mode: 0o700 })
if (existsSync(sessionDir)) {
  for (const group of readdirSync(sessionDir)) {
    const bucket = join(sessionDir, group)
    if (!statSync(bucket).isDirectory()) continue
    for (const session of readdirSync(bucket)) {
      const journal = join(bucket, session, 'session.v4.jsonl.zstd')
      if (!existsSync(journal)) continue
      copyFileSync(journal, join(archive, `${session}.jsonl.zstd`))
      const events = rows(execFileSync('zstd', ['-dc', journal], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }))
      const role = events.some(row => row.type === 'subagent/descriptor') ? 'worker' : 'lead'
      const models = new Set()
      const tools = new Set()
      const systemPrompts = []
      let outputTokens = 0, providerContextRecords = 0, modelSteps = 0
      for (const { type, seq, time, data } of events) {
        if (type === 'request/context') {
          models.add(`${data.provider}/${data.model}`)
          providerContextRecords++
        }
        if (type === 'step/start') modelSteps++
        if (type === 'system/message') {
          const text = data.message?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? ''
          systemPrompts.push({ seq, sha256: createHash('sha256').update(text).digest('hex'),
            fleetLead: text.includes('# Fleet Lead'), fleetWorker: text.includes('# Fleet Worker') })
        }
        if (type === 'tool/call') tools.add(data.name)
        if (type === 'assistant/message') outputTokens += data.usage?.outputTokens ?? 0
        const content = type === 'user/message' ? data.content
          : type === 'assistant/message' ? data.message?.content : undefined
        const text = content?.filter(block => block.type === 'text').map(block => block.text).join('\n')
        if (text || type === 'turn/end') timeline.push({ session, role, seq, time, type, ...(text ? { text } : { reason: data.reason }) })
      }
      sessions.push({ session, role, models: [...models], tools: [...tools], providerContextRecords, modelSteps,
        outputTokens, events: events.length, systemPrompts })
    }
  }
}
let hub = []
let hubAuditCaptured = false
if (dir && existsSync(join(dir, 'state.sqlite'))) {
  const db = new DatabaseSync(join(dir, 'state.sqlite'), { readOnly: true })
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_fleet_events'").get()
    if (exists) {
      hub = db.prepare('SELECT seq, kind, body FROM _fleet_events ORDER BY seq').all()
        .map(({ seq, kind, body }) => ({ seq, kind, data: JSON.parse(body) }))
    }
  } finally { db.close() }
  const audit = join(dir, 'audit.jsonl')
  if (existsSync(audit)) {
    copyFileSync(audit, join(evidence, 'hub-audit.jsonl'))
    hubAuditCaptured = true
  }
  save('hub-events.json', hub)
}
const actionsPath = join(evidence, 'browser-actions.jsonl')
const actions = existsSync(actionsPath) ? rows(readFileSync(actionsPath, 'utf8')) : []
const resumeText = actions.find(item => item.type.startsWith('user-resume'))?.text
const leadTimeline = timeline.filter(item => item.role === 'lead')
const resume = resumeText ? leadTimeline.find(item => item.type === 'user/message' && item.text.includes(resumeText)) : undefined
const reply = resume && leadTimeline.find(item => item.session === resume.session && item.seq > resume.seq && item.type === 'assistant/message')
const stopActions = actions.filter(item => item.type === 'user-stop')
const userCancellations = leadTimeline.filter(item => item.type === 'turn/end' && item.reason?.kind === 'aborted'
  && item.reason.reason?.kind === 'user')
const stopEvidence = stopActions.map(action => ({
  ...action, cancellation: userCancellations.find(item => Math.abs(item.time - Date.parse(action.at)) <= 10_000) ?? null,
}))
const contributors = run.candidate && dir ? execFileSync('git', [
  '--git-dir', join(dir, 'team.git'), 'log', '--no-merges', '--format=%an', `refs/dsh-fleet/base..${run.candidate}`,
], { encoding: 'utf8', timeout: 10_000 }).trim().split('\n').filter(Boolean).map(name => name.replace(/^DSH Worker /, '')) : []
const workerIds = new Set(hub.filter(item => item.kind === 'worker').map(item => item.data.id).filter(Boolean))
save('conversation.json', timeline)
save('review.json', {
  sessions, hubAuditCaptured, hubEvents: hub.length, hubMessages: hub.filter(item => item.kind === 'message').length,
  workerSessionIdsMissing: [...workerIds].filter(id => !sessions.some(item => item.session === id && item.role === 'worker')),
  leadSessions: sessions.filter(item => item.role === 'lead' && item.providerContextRecords).length,
  leadToolsOutsideFleet: [...new Set(sessions.filter(item => item.role === 'lead').flatMap(item => item.tools))]
    .filter(name => !['fleet', 'fleet_modules', 'fleet_apply', 'fleet_reattach'].includes(name)),
  userMessages: actions.filter(item => item.text).map(item => ({
    type: item.type, visibleInLeadJournal: leadTimeline.some(row => row.type === 'user/message' && row.text.includes(item.text)),
  })),
  stopEvidence, replyAfterResume: reply ?? null,
  finalCandidate: run.candidate ?? null,
  submission: run.submission ?? null,
  nativeClosingSummaries: leadTimeline.filter(item => item.type === 'user/message' && item.text.startsWith('Background subagent ')).length,
  evaluationRequests: hub.filter(item => item.kind === 'evaluation-request').length,
  evaluationResults: hub.filter(item => item.kind === 'evaluation-result').length,
  contributingWorkers: [...new Set(contributors)].filter(id => workerIds.has(id)),
})
assert.ok(listenerClosed && temporaryWorktrees.length === 0, 'DSH cleanup is incomplete')
