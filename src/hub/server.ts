import { appendFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { serveGit } from './git-transport.js'

export type Role = 'lead' | 'worker'

export interface CallerIdentity {
  readonly fleetId: string
  readonly actorId: string
  readonly role: Role
}

export interface OperationContext {
  readonly caller: CallerIdentity
  readonly signal: AbortSignal
}

export interface Operation {
  readonly description: string
  readonly inputSchema: unknown
  readonly roles: readonly Role[]
  readonly fixedRoles?: readonly Role[]
  execute(input: unknown, context: OperationContext): Promise<unknown>
}

export class HubProblem extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export function operation<S extends z.ZodType>(
  description: string,
  schema: S,
  roles: readonly Role[],
  action: (input: z.output<S>, context: OperationContext) => unknown | Promise<unknown>,
  fixedRoles?: readonly Role[],
): Operation {
  return {
    description, roles, fixedRoles, inputSchema: z.toJSONSchema(schema, { io: 'input' }),
    async execute(input, context) {
      const validated = schema.safeParse(input)
      if (!validated.success) throw new HubProblem(400, 'INVALID_INPUT', validated.error.message)
      return action(validated.data, context)
    },
  }
}

interface Module {
  readonly description: string
  readonly operations: Readonly<Record<string, Operation>>
}

interface Subscriber {
  readonly caller: CallerIdentity
  readonly response: ServerResponse
}

interface EventRow {
  readonly seq: number
  readonly kind: string
  readonly body: string
  readonly audience: string | null
}

function frame(row: EventRow): string {
  return `id: ${row.seq}\nevent: ${row.kind}\ndata: ${row.body}\n\n`
}

function visible(row: EventRow, caller: CallerIdentity): boolean {
  return row.audience === null || caller.role === 'lead' || (JSON.parse(row.audience) as string[]).includes(caller.actorId)
}

export class FleetRoutes {
  private readonly modules = new Map<string, Module>()
  private readonly access = new Map<string, Record<Role, Set<string>>>()
  private readonly subscribers = new Set<Subscriber>()

  constructor(
    readonly fleetId: string,
    private readonly state: DatabaseSync,
    private readonly auditPath: string,
    readonly reattach: (sessionId: string) => Promise<unknown>,
    readonly bareRepoPath?: string,
  ) {
    state.exec(`
      CREATE TABLE IF NOT EXISTS _fleet_events (
        seq INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        audience TEXT
      ) STRICT
    `)
  }

  register(id: string, module: Module): void {
    if (this.modules.has(id)) throw new HubProblem(409, 'MODULE_EXISTS', `Module ${id} is registered`)
    this.modules.set(id, module)
    const access: Record<Role, Set<string>> = { lead: new Set(), worker: new Set() }
    for (const [name, op] of Object.entries(module.operations)) {
      for (const role of op.roles) access[role].add(name)
    }
    this.access.set(id, access)
  }

  setAccess(moduleId: string, role: Role, names: string[]): void {
    const module = this.modules.get(moduleId)
    if (!module) throw new HubProblem(404, 'UNKNOWN_MODULE', `Unknown module ${moduleId}`)
    for (const name of names) {
      const op = Object.hasOwn(module.operations, name) ? module.operations[name] : undefined
      if (!op || (op.fixedRoles && !op.fixedRoles.includes(role))) {
        throw new HubProblem(400, 'INVALID_ACL', `${role} cannot be assigned ${moduleId}.${name}`)
      }
    }
    this.access.get(moduleId)![role] = new Set(names)
  }

  list(role: Role) {
    return [...this.modules].flatMap(([id, module]) => {
      const operations = [...this.access.get(id)![role]].map(name => {
        const { description, inputSchema } = module.operations[name]
        return { name, description, inputSchema }
      })
      return operations.length ? [{ id, description: module.description, operations }] : []
    })
  }

  async invoke(moduleId: string, name: string, input: unknown, context: OperationContext): Promise<unknown> {
    const { caller, signal } = context
    let status = 200
    try {
      signal.throwIfAborted()
      const module = this.modules.get(moduleId)
      const op = module && Object.hasOwn(module.operations, name) ? module.operations[name] : undefined
      if (!op) throw new HubProblem(404, 'UNKNOWN_OPERATION', `Unknown operation ${moduleId}.${name}`)
      if (!this.access.get(moduleId)![caller.role].has(name)) {
        throw new HubProblem(403, 'FORBIDDEN', `Role ${caller.role} cannot call ${moduleId}.${name}`)
      }
      return await op.execute(input, context)
    } catch (error) {
      status = error instanceof HubProblem ? error.status : 500
      throw error
    } finally {
      appendFileSync(this.auditPath, `${JSON.stringify({
        createdAt: new Date().toISOString(), ...caller, moduleId, operation: name, status,
      })}\n`, { mode: 0o600 })
    }
  }

  publish(kind: string, data: unknown, audience?: string[]): void {
    const body = JSON.stringify(data)
    const target = audience ? JSON.stringify(audience) : null
    const entry = this.state.prepare('INSERT INTO _fleet_events (kind, body, audience) VALUES (?, ?, ?)')
      .run(kind, body, target)
    const row: EventRow = { seq: Number(entry.lastInsertRowid), kind, body, audience: target }
    for (const subscriber of this.subscribers) {
      if (visible(row, subscriber.caller) && !subscriber.response.write(frame(row))) subscriber.response.destroy()
    }
  }

  stream(caller: CallerIdentity, response: ServerResponse, after: number, signal: AbortSignal): void {
    if (this.subscribers.size >= 128) throw new HubProblem(503, 'STREAM_LIMIT', 'Too many event streams')
    const subscriber = { caller, response }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    }).flushHeaders()
    response.write(': fleet stream open\n\n')
    const rows = this.state.prepare('SELECT * FROM _fleet_events WHERE seq > ? ORDER BY seq').iterate(after)
    for (const item of rows) {
      const row = item as unknown as EventRow
      if (visible(row, caller) && !response.write(frame(row))) {
        response.destroy()
        return
      }
    }
    const cancel = () => response.destroy()
    this.subscribers.add(subscriber)
    signal.addEventListener('abort', cancel, { once: true })
    response.once('close', () => {
      this.subscribers.delete(subscriber)
      signal.removeEventListener('abort', cancel)
    })
  }

  close(): void {
    for (const subscriber of this.subscribers) subscriber.response.end()
    this.subscribers.clear()
  }
}

function json(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
}

async function requestBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const data of req.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.from(data)
    size += chunk.length
    if (size > 64 * 1024) {
      req.resume()
      throw new HubProblem(413, 'PAYLOAD_TOO_LARGE', 'Maximum JSON body is 64 KiB')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HubProblem(400, 'INVALID_JSON', 'Expected a valid JSON body')
  }
}

interface Credential {
  readonly caller: CallerIdentity
  readonly controller: AbortController
}

export class HubServer {
  private readonly fleets = new Map<string, FleetRoutes>()
  private readonly credentials = new Map<string, Credential>()
  private readonly requests = new Set<Promise<void>>()
  private readonly server: Server
  private closing = false
  url = ''

  constructor(private readonly reportError: (error: unknown) => void = () => {}) {
    this.server = createServer((req, res) => {
      const request = this.handle(req, res).catch(error => {
        if (res.headersSent) {
          res.destroy()
          return
        }
        const problem = error instanceof HubProblem ? error : new HubProblem(500, 'INTERNAL', 'The Hub could not finish the request')
        if (problem.status === 500) this.reportError(error)
        json(res, problem.status, { ok: false, code: problem.code, message: problem.message })
      }).finally(() => this.requests.delete(request))
      this.requests.add(request)
    })
  }

  async listen(host = '127.0.0.1', port = 0): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, host, () => {
        this.server.removeListener('error', reject)
        resolve()
      })
    })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('Hub requires a TCP listener')
    this.url = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`
  }

  mount(fleet: FleetRoutes): void {
    if (this.closing || this.fleets.has(fleet.fleetId)) throw new Error('Cannot mount Fleet')
    this.fleets.set(fleet.fleetId, fleet)
  }

  issue(caller: CallerIdentity): string {
    if (this.closing || !this.fleets.has(caller.fleetId)) throw new Error('Cannot issue a credential for an inactive Fleet')
    const token = randomBytes(32).toString('base64url')
    this.credentials.set(token, { caller: Object.freeze({ ...caller }), controller: new AbortController() })
    return token
  }

  revoke(token: string): void {
    this.credentials.get(token)?.controller.abort(new HubProblem(401, 'TOKEN_REVOKED', 'The Hub token was revoked'))
    this.credentials.delete(token)
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    for (const token of this.credentials.keys()) this.revoke(token)
    for (const routes of this.fleets.values()) routes.close()
    await new Promise<void>(resolve => {
      this.server.close(() => resolve())
      this.server.closeAllConnections()
    })
    await Promise.allSettled(this.requests)
    this.fleets.clear()
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      json(res, 200, { ok: true })
      return
    }
    const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const auth = token ? this.credentials.get(token) : undefined
    if (!auth) throw new HubProblem(401, 'UNAUTHORIZED', 'A valid Fleet Bearer token is required')
    const disconnected = new AbortController()
    res.once('close', () => { if (!res.writableFinished) disconnected.abort() })
    const signal = AbortSignal.any([auth.controller.signal, disconnected.signal])
    const git = /^\/git\/([A-Za-z0-9_-]+)\/team\.git\/(info\/refs|git-(?:upload|receive)-pack)$/.exec(url.pathname)
    if (git) {
      if (auth.caller.fleetId !== git[1]) throw new HubProblem(403, 'FLEET_FORBIDDEN', 'The token belongs to a different Fleet')
      const bareRepoPath = this.fleets.get(git[1])?.bareRepoPath
      if (!bareRepoPath) throw new HubProblem(404, 'FLEET_NOT_FOUND', 'The Fleet is unavailable')
      await serveGit(bareRepoPath, git[2], url.search.slice(1), auth.caller, signal, req, res)
      return
    }
    const match = /^\/v1\/fleets\/([A-Za-z0-9_-]+)\/(modules|events|reattach)(?:\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+))?$/.exec(url.pathname)
    if (!match) throw new HubProblem(404, 'NOT_FOUND', 'Unknown Hub route')
    const [, fleetId, route, module, op] = match
    const { caller } = auth
    if (caller.fleetId !== fleetId) throw new HubProblem(403, 'FLEET_FORBIDDEN', 'The token belongs to a different Fleet')
    const fleet = this.fleets.get(fleetId)
    if (!fleet) throw new HubProblem(404, 'FLEET_NOT_FOUND', 'The Fleet is unavailable')
    if (req.method === 'GET' && route === 'modules' && module === undefined) {
      json(res, 200, fleet.list(caller.role))
    } else if (req.method === 'POST' && route === 'modules' && op !== undefined) {
      json(res, 200, await fleet.invoke(module, op, await requestBody(req), { caller, signal }))
    } else if (req.method === 'GET' && route === 'events' && module === undefined) {
      const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('since') ?? 0)
      if (!Number.isSafeInteger(after) || after < 0) throw new HubProblem(400, 'INVALID_EVENT_ID', 'Expected a nonnegative event ID')
      fleet.stream(caller, res, after, signal)
    } else if (req.method === 'POST' && route === 'reattach' && module === undefined) {
      if (caller.role !== 'lead') throw new HubProblem(403, 'FORBIDDEN', 'Only a Lead can reattach')
      const body = z.strictObject({ sessionId: z.string().min(1).max(160) }).safeParse(await requestBody(req))
      if (!body.success) throw new HubProblem(400, 'INVALID_INPUT', 'A Lead Session ID is required')
      json(res, 200, await fleet.reattach(body.data.sessionId))
    } else {
      throw new HubProblem(404, 'NOT_FOUND', 'Unknown Hub route')
    }
  }
}
