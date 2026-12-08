import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { HubProblem, operation, type FleetRoutes, type Operation } from '../hub/server.js'
import type { VerificationCheck, VerificationRules } from './git.js'

const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
const acl = z.strictObject({ lead: z.array(name).max(64), worker: z.array(name).max(64) })
const registration = z.strictObject({
  id: name,
  description: z.string().min(1).max(1024),
  baseUrl: z.string().url().max(2048),
  transport: z.enum(['http', 'mcp']).default('http'),
  operations: z.array(z.strictObject({
    name, description: z.string().min(1).max(1024), inputSchema: z.record(z.string(), z.json()).optional(),
  })).min(1).max(64),
  acl,
})

async function boundedResponse(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Buffer[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks).toString('utf8')
      length += value.length
      if (length > 256 * 1024) throw new HubProblem(502, 'MODULE_RESPONSE_LIMIT', 'External response exceeds 256 KiB')
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function rpcResult(response: Response, id: number): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    const result = JSON.parse(await boundedResponse(response)) as Record<string, unknown>
    if (result.id === id) return result
  } else if (response.body) {
    const reader = response.body.getReader()
    try {
      const decoder = new TextDecoder()
      let pending = ''
      let bytes = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.length
        if (bytes > 256 * 1024) throw new HubProblem(502, 'MODULE_RESPONSE_LIMIT', 'MCP response exceeds 256 KiB')
        pending += decoder.decode(value, { stream: true })
        const frames = pending.split(/\r?\n\r?\n/)
        pending = frames.pop() ?? ''
        for (const frame of frames) {
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
          if (!data) continue
          const result = JSON.parse(data) as Record<string, unknown>
          if (result.id === id) return result
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
  throw new HubProblem(502, 'MCP_RESULT_MISSING', 'The external MCP server did not return the requested result')
}

async function moduleFetch(url: URL, options: RequestInit): Promise<Response> {
  try {
    const result = await fetch(url, { ...options, redirect: 'error' })
    if (result.ok) return result
    await result.body?.cancel()
  } catch (error) {
    if (options.signal?.aborted) options.signal.throwIfAborted()
    throw new HubProblem(502, 'MODULE_UNAVAILABLE', 'External module could not be reached')
  }
  throw new HubProblem(502, 'MODULE_REJECTED', 'External module rejected the request')
}

async function callMcp(endpoint: URL, toolName: string, input: unknown, signal: AbortSignal): Promise<unknown> {
  const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' })
  const submit = (body: object) => moduleFetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...body }), signal,
  })
  const protocolVersion = '2025-11-25'
  const initialized = await submit({ id: 1, method: 'initialize', params: {
    protocolVersion, capabilities: {}, clientInfo: { name: 'dsh-fleet', version: '0.1.0' },
  } })
  const sessionId = initialized.headers.get('mcp-session-id')
  const init = await rpcResult(initialized, 1)
  const result = init.result as { protocolVersion?: string } | undefined
  if (!result?.protocolVersion) throw new HubProblem(502, 'MCP_INIT_FAILED', 'The external MCP server did not initialize')
  headers.set('MCP-Protocol-Version', result.protocolVersion)
  if (sessionId) headers.set('Mcp-Session-Id', sessionId)
  try {
    const notified = await submit({ method: 'notifications/initialized' })
    await notified.body?.cancel()
    const tool = await submit({ id: 2, method: 'tools/call', params: { name: toolName, arguments: input } })
    const reply = await rpcResult(tool, 2)
    if ('error' in reply) throw new HubProblem(502, 'MCP_TOOL_FAILED', 'The external MCP tool reported an error')
    return reply.result
  } finally {
    if (sessionId) {
      await fetch(endpoint, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(1000) })
        .then(response => response.body?.cancel()).catch(() => {})
    }
  }
}

export class MetaModule {
  private version = 1
  private readonly checks: Map<string, VerificationCheck>
  private readonly enabled = new Set<string>()

  constructor(
    private readonly state: DatabaseSync,
    private readonly routes: FleetRoutes,
    checks: readonly VerificationCheck[],
    defaultCheck: string | undefined,
  ) {
    this.checks = new Map(checks.map(check => [check.id, check]))
    if (defaultCheck) this.enabled.add(defaultCheck)
    state.exec('CREATE TABLE IF NOT EXISTS _fleet_rules (version INTEGER PRIMARY KEY, checks TEXT NOT NULL) STRICT')
    this.saveRules(this.version, [...this.enabled])
    const lead = ['lead'] as const
    routes.register('meta', {
      description: 'Manage registered checks, external coordination modules, and operation access.',
      operations: {
        list_modules: operation('List modules by role, declared checks, and current rulesVersion.', z.strictObject({}), lead,
          () => ({ modules: { lead: routes.list('lead'), worker: routes.list('worker') }, rulesVersion: this.version,
            checks: [...this.checks.keys()].map(id => ({ id, enabled: this.enabled.has(id) })) }), lead),
        enable_check: operation('Enable a check declared in the baseline .dsh-fleet/checks.json.', z.strictObject({ checkId: name }), lead,
          ({ checkId }) => this.enableCheck(checkId), lead),
        register_http_module: operation('Register an external HTTP module or Streamable HTTP MCP tools.', registration, lead,
          input => this.register(input), lead),
        update_acl: operation('Replace the list of operations currently available to a role.', z.strictObject({
          moduleId: name, role: z.enum(['lead', 'worker']), operations: z.array(name).max(64),
        }), lead, ({ moduleId, role, operations }) => {
          routes.setAccess(moduleId, role, operations)
          routes.publish('acl', { moduleId, role, operations })
          return { moduleId, role, operations }
        }, lead),
      },
    })
  }

  rules(): VerificationRules {
    return { version: this.version, checks: [...this.enabled].map(id => this.checks.get(id)!) }
  }

  private saveRules(version: number, checks: string[]): void {
    this.state.prepare('INSERT INTO _fleet_rules VALUES (?, ?)').run(version, JSON.stringify(checks))
  }

  private enableCheck(checkId: string) {
    if (!this.checks.has(checkId)) throw new HubProblem(404, 'CHECK_NOT_REGISTERED', 'Only baseline repository checks may be enabled')
    if (!this.enabled.has(checkId)) {
      this.saveRules(this.version + 1, [...this.enabled, checkId])
      this.enabled.add(checkId)
      this.version++
      this.routes.publish('rules', { rulesVersion: this.version, checkId })
    }
    return { rulesVersion: this.version, checkId }
  }

  private register(input: z.output<typeof registration>) {
    const base = new URL(input.baseUrl)
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.hash || base.search) {
      throw new HubProblem(400, 'INVALID_MODULE_URL', 'Use an HTTP(S) URL without embedded credentials, query, or fragment')
    }
    const names = new Set(input.operations.map(op => op.name))
    if (names.size !== input.operations.length || [...input.acl.lead, ...input.acl.worker].some(name => !names.has(name))) {
      throw new HubProblem(400, 'INVALID_MODULE_OPS', 'Operation names must be unique and ACL entries must refer to registered operations')
    }
    const acl = input.acl
    const operations: Record<string, Operation> = Object.create(null)
    for (const op of input.operations) {
      const schema = op.inputSchema ?? { type: 'object' }
      let inputCheck: z.ZodType
      try {
        inputCheck = z.fromJSONSchema(schema)
      } catch {
        throw new HubProblem(400, 'INVALID_MODULE_SCHEMA', `Unsupported JSON Schema for ${op.name}`)
      }
      const path = new URL(base)
      path.pathname = `${base.pathname.replace(/\/$/, '')}/${op.name}`
      operations[op.name] = {
        description: op.description, inputSchema: schema, roles: (['lead', 'worker'] as const).filter(role => acl[role].includes(op.name)),
        async execute(args, context) {
          if (!inputCheck.safeParse(args).success) throw new HubProblem(400, 'INVALID_INPUT', `Input does not match ${op.name} schema`)
          const signal = AbortSignal.any([context.signal, AbortSignal.timeout(12_000)])
          if (input.transport === 'mcp') return callMcp(base, op.name, args, signal)
          const response = await moduleFetch(path, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(args), signal,
          })
          try {
            return JSON.parse(await boundedResponse(response))
          } catch (error) {
            if (error instanceof HubProblem) throw error
            throw new HubProblem(502, 'MODULE_BAD_RESPONSE', 'External module did not return JSON')
          }
        },
      }
    }
    this.routes.register(input.id, { description: input.description, operations })
    this.routes.publish('module', { id: input.id, description: input.description })
    return { id: input.id, operations: [...names] }
  }
}
