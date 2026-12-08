import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { integrationRef } from '../git-command.js'
import { HubProblem, operation, type FleetRoutes, type HubServer } from '../hub/server.js'
import type { WorkspaceHandle, WorkspaceProvider } from '../providers/workspace-provider.js'
import type { FleetMessage } from './message.js'

type WorkerState = 'running' | 'waiting' | 'failed' | 'closed'

export interface WorkerStart {
  readonly name?: string
  readonly prompt: string
  readonly model?: string
  readonly provider?: string
  readonly workspace: WorkspaceHandle
  readonly token: string
  readonly signal: AbortSignal
  activity(state: 'running' | 'waiting' | 'failed'): void
}

export interface WorkerSession {
  send(message: FleetMessage, state: 'running' | 'waiting'): Promise<void>
  close(): Promise<void>
}

export interface AgentRuntime {
  start(options: WorkerStart): Promise<WorkerSession>
  deliverLead(message: FleetMessage): Promise<void>
}

interface Worker {
  readonly id: string
  readonly name?: string
  readonly token: string
  readonly controller: AbortController
  readonly pending: FleetMessage[]
  state: WorkerState
  workspace?: WorkspaceHandle
  startup?: Promise<WorkerSession>
  closing?: Promise<void>
  deliveries: Promise<void>
}

interface AgentOptions {
  readonly routes: FleetRoutes
  readonly hub: HubServer
  readonly workspaces: WorkspaceProvider
  readonly runtime: AgentRuntime
  readonly database: DatabaseSync
  readonly maxWorkers: number
  readonly maxWorkerStarts?: number
  integrationHead(): Promise<string>
  onFailure(workerId: string): Promise<unknown>
  reportError(error: unknown): void
}

const spawnInput = z.strictObject({
  name: z.string().min(1).max(32).regex(/^[a-z][a-z0-9-]*$/).optional(),
  prompt: z.string().min(1).max(24_000), baseRef: z.string().min(1).max(200).optional(),
  model: z.string().min(1).max(160).optional(), provider: z.string().min(1).max(160).optional(),
})

export class AgentModule {
  private readonly workers = new Map<string, Worker>()
  private readonly leadPending: FleetMessage[] = []
  private connected = true
  private disposed = false

  constructor(private readonly options: AgentOptions) {
    const { database, routes } = options
    database.exec(`
      CREATE TABLE IF NOT EXISTS _fleet_workers (
        id TEXT PRIMARY KEY, name TEXT, state TEXT NOT NULL, branch TEXT
      ) STRICT
    `)
    routes.register('agent', {
      description: 'Launch Workers, read the roster, and close a Worker.',
      operations: {
        spawn: operation('Start one Worker in its own Worktree before its first turn.', spawnInput, ['lead'],
          (input, { signal }) => this.spawn(input, signal), ['lead']),
        list: operation('Read Worker state and the latest integration commit.', z.strictObject({}), ['lead', 'worker'], () => this.list()),
        close: operation('Stop a Worker, revoke its token, and remove its Worktree.',
          z.strictObject({ workerId: z.string().min(1).max(96) }), ['lead'], ({ workerId }) => this.close(workerId), ['lead']),
      },
    })
  }

  active(id: string): boolean {
    const worker = this.workers.get(id)
    return worker?.state === 'running' || worker?.state === 'waiting'
  }

  disconnect(): void {
    this.connected = false
    this.options.routes.publish('lead', { connected: false })
  }

  async reattach(): Promise<void> {
    this.connected = true
    this.options.routes.publish('lead', { connected: true })
    const lead = this.leadPending.splice(0).map(message => this.options.runtime.deliverLead(message).catch(this.options.reportError))
    await Promise.all([...lead, ...[...this.workers.values()].map(worker => this.flush(worker))])
  }

  async deliver(message: FleetMessage): Promise<void> {
    const pending: Promise<void>[] = []
    if (message.from !== 'lead' && (message.to === 'lead' || message.to === 'all')) {
      if (this.connected) pending.push(this.options.runtime.deliverLead(message))
      else this.leadPending.push(message)
    }
    for (const worker of this.workers.values()) {
      if (worker.id !== message.from && this.active(worker.id) && (message.to === 'all' || message.to === worker.id)) {
        worker.pending.push(message)
        pending.push(this.flush(worker))
      }
    }
    const completed = await Promise.allSettled(pending)
    for (const result of completed) if (result.status === 'rejected') this.options.reportError(result.reason)
  }

  async list() {
    return {
      connected: this.connected,
      integrationRef,
      integrationHead: await this.options.integrationHead(),
      workers: [...this.workers.values()].map(worker => this.view(worker)),
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const result = await Promise.allSettled([...this.workers.values()].map(worker => this.close(worker.id)))
    const errors = result.filter(entry => entry.status === 'rejected').map(entry => entry.reason)
    if (errors.length) throw new AggregateError(errors, 'Could not close all Workers')
  }

  private view(worker: Worker) {
    return { id: worker.id, name: worker.name, state: worker.state, branch: worker.workspace?.branch }
  }

  private publish(worker: Worker): void {
    const row = this.view(worker)
    this.options.database.prepare(`
      INSERT INTO _fleet_workers (id, name, state, branch) VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET state = excluded.state, branch = excluded.branch
    `).run(row.id, row.name ?? null, row.state, row.branch ?? null)
    this.options.routes.publish('worker', row)
  }

  private async spawn({ baseRef, ...input }: z.output<typeof spawnInput>, signal: AbortSignal) {
    if (!this.connected || this.disposed) throw new HubProblem(409, 'LEAD_UNAVAILABLE', 'Attach a Lead Session before spawning')
    if (this.options.maxWorkerStarts !== undefined && this.workers.size >= this.options.maxWorkerStarts) {
      throw new HubProblem(409, 'WORKER_LIMIT', 'The Fleet has reached its total Worker start limit')
    }
    if ([...this.workers.values()].filter(worker => this.active(worker.id)).length >= this.options.maxWorkers) {
      throw new HubProblem(409, 'WORKER_LIMIT', 'The Fleet has reached maxWorkers')
    }
    if (input.name === 'lead' || (input.name && [...this.workers.values()].some(worker => this.active(worker.id) && worker.name === input.name))) {
      throw new HubProblem(409, 'WORKER_NAME', 'Choose a unique Worker name')
    }
    const { hub, routes, workspaces, runtime } = this.options
    const id = randomUUID()
    const token = hub.issue({ fleetId: routes.fleetId, actorId: id, role: 'worker' })
    const worker: Worker = { id, name: input.name, state: 'running', token, controller: new AbortController(), pending: [], deliveries: Promise.resolve() }
    this.workers.set(id, worker)
    this.publish(worker)
    worker.startup = (async () => {
      const startupSignal = AbortSignal.any([signal, worker.controller.signal])
      startupSignal.throwIfAborted()
      worker.workspace = await workspaces.createWorkspace({ fleetId: routes.fleetId, workerId: id, baseRef: baseRef ?? integrationRef })
      startupSignal.throwIfAborted()
      this.publish(worker)
      return runtime.start({
        ...input, workspace: worker.workspace, token, signal: startupSignal,
        activity: state => this.activity(worker, state),
      })
    })()
    try {
      await worker.startup
      return this.view(worker)
    } catch (error) {
      this.activity(worker, 'failed')
      await this.removeWorkspace(worker)
      this.options.reportError(error)
      throw new HubProblem(502, 'WORKER_START_FAILED', 'The Worker could not start')
    }
  }

  private activity(worker: Worker, state: 'running' | 'waiting' | 'failed'): void {
    if (!this.active(worker.id) || worker.state === state) return
    worker.state = state
    this.publish(worker)
    if (state === 'failed') {
      this.options.hub.revoke(worker.token)
      void this.options.onFailure(worker.id).catch(this.options.reportError)
    }
  }

  private flush(worker: Worker): Promise<void> {
    if (!this.connected || !worker.pending.length || !worker.startup) return Promise.resolve()
    const startup = worker.startup
    worker.deliveries = worker.deliveries.catch(this.options.reportError).then(async () => {
      const session = await startup
      while (this.connected && this.active(worker.id) && worker.pending.length) {
        const state = worker.state === 'waiting' ? 'waiting' : 'running'
        await session.send(worker.pending[0], state)
        worker.pending.shift()
        if (state === 'waiting') this.activity(worker, 'running')
      }
    })
    return worker.deliveries
  }

  private async close(workerId: string): Promise<{ closed: true }> {
    const worker = this.workers.get(workerId)
    if (!worker) throw new HubProblem(404, 'WORKER_NOT_FOUND', 'Unknown Worker')
    if (!worker.closing) {
      worker.state = 'closed'
      worker.controller.abort()
      this.options.hub.revoke(worker.token)
      this.publish(worker)
      worker.closing = (async () => {
        const session = await worker.startup?.catch(() => undefined)
        await worker.deliveries.catch(this.options.reportError)
        try {
          await session?.close()
        } finally {
          await this.removeWorkspace(worker)
        }
      })().catch(error => {
        worker.closing = undefined
        throw error
      })
    }
    await worker.closing
    return { closed: true }
  }

  private async removeWorkspace(worker: Worker): Promise<void> {
    if (worker.workspace) await this.options.workspaces.destroyWorkspace(this.options.routes.fleetId, worker.id)
  }
}
