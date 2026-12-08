import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { SubagentActivation, SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'

const runFile = promisify(execFile)
const spawnTool = 'fleet_w0_spawn'
const writeTool = 'fleet_w0_write'
const hubTool = 'fleet_w0_hub'

type WorkerSession = NonNullable<SubagentActivationSpec['childId']>

interface SpikeWorker {
  readonly id: WorkerSession
  readonly path: string
  readonly token: string
  activation?: SubagentActivation
  hubCalls: number
  refusedWrites: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    fleetHub: FleetHubService
  }
}

export class FleetHubService extends Service {
  static inject = ['tools', 'subagents', 'workingDirectory']

  private readonly workers = new Map<string, SpikeWorker>()
  private hubUrl = ''

  constructor(ctx: Context) {
    super(ctx, 'fleetHub')
  }

  protected async [Service.init](): Promise<void> {
    await this.ctx.effect(async () => {
      const server = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/v1/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}')
          return
        }
        const worker = [...this.workers.values()].find(entry => `Bearer ${entry.token}` === req.headers.authorization)
        if (!worker) {
          res.writeHead(401).end()
          return
        }
        if (req.method !== 'GET' || req.url !== '/v1/spike') {
          res.writeHead(404).end()
          return
        }
        worker.hubCalls++
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ workerId: worker.id }))
      })
      await new Promise<void>((accept, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject)
          accept()
        })
      })
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP Hub listener')
      this.hubUrl = `http://127.0.0.1:${address.port}`
      return () => new Promise<void>(accept => {
        server.close(() => accept())
        server.closeAllConnections()
      })
    }, 'dsh-fleet Hub listener')

    this.ctx.tools.guard(exec => {
      const worker = this.workers.get(exec.agent?.id ?? '')
      if (!worker) return undefined
      if (exec.name === hubTool) return undefined
      if (exec.name === writeTool && typeof exec.arguments === 'object' && exec.arguments !== null
        && 'path' in exec.arguments && exec.arguments.path === 'worker-marker.txt') return undefined
      if (exec.name === writeTool) worker.refusedWrites++
      return 'Fleet spike Workers can only write worker-marker.txt in their assigned worktree and call the Hub probe.'
    })

    const service = this
    this.ctx.tools.register(defineTool({
      name: spawnTool,
      description: 'Start a live Fleet spike Worker in a Git worktree. The Worker tests path confinement and the HTTP Hub.',
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(_args, exec) {
        if (!exec.agent) throw new Error('A Lead Session is required')
        return service.spawn(exec.agent, exec.signal)
      },
    }), { when: ({ agent }) => agent !== undefined && agent.session.header.origin !== 'subagent' })

    this.ctx.tools.register(defineTool({
      name: writeTool,
      description: 'Create worker-marker.txt relative to your assigned working directory. A path outside it is denied.',
      parameters: { path: { type: 'string', required: true } },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute({ path }, exec) {
        if (!exec.agent) throw new Error('A Fleet Worker Session is required')
        const worker = service.requireWorker(exec.agent.id)
        const cwd = await service.ctx.workingDirectory.ensure(exec.agent, exec.signal)
        if (cwd !== worker.path || path !== 'worker-marker.txt') throw new Error('Unexpected Worker directory or path')
        await writeFile(join(cwd, path), `${worker.id}\n`, { flag: 'wx', signal: exec.signal })
        return { cwd, path }
      },
    }), { when: ({ agent }) => this.workers.has(agent?.id ?? '') })
    this.ctx.tools.register(defineTool({
      name: hubTool,
      description: 'Send an authenticated HTTP request to the Fleet spike Hub.',
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(_args, exec) {
        const worker = service.requireWorker(exec.agent?.id)
        const response = await fetch(`${service.hubUrl}/v1/spike`, {
          headers: { Authorization: `Bearer ${worker.token}` },
          signal: exec.signal,
        })
        if (!response.ok) throw new Error(`Hub request failed (${response.status})`)
        const result: unknown = await response.json()
        if (typeof result !== 'object' || result === null || !('workerId' in result) || result.workerId !== worker.id) {
          throw new Error('Unexpected Hub response')
        }
        return { workerId: worker.id, httpStatus: response.status }
      },
    }), { when: ({ agent }) => this.workers.has(agent?.id ?? '') })

  }

  private requireWorker(id: string | undefined): SpikeWorker {
    const worker = this.workers.get(id ?? '')
    if (!worker) throw new Error('A Fleet Worker Session is required')
    return worker
  }

  private async spawn(parent: SubagentActivationSpec['parent'], signal: AbortSignal) {
    const cwd = await this.ctx.workingDirectory.ensure(parent, signal)
    const { stdout } = await runFile('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, signal })
    const area = join(stdout.trim(), 'dsh-fleet', 'w0')
    const id = randomUUID() as WorkerSession
    const path = join(area, `wt-${id}`)
    const worker: SpikeWorker = { id, path, token: randomUUID(), refusedWrites: 0, hubCalls: 0 }

    await this.ctx.effect(async () => {
      await mkdir(area, { recursive: true })
      await runFile('git', ['worktree', 'add', '--detach', path, 'HEAD'], { cwd })
      this.workers.set(id, worker)
      return async () => {
        try {
          await worker.activation?.dispose()
        } finally {
          this.workers.delete(id)
          await runFile('git', ['worktree', 'remove', '--force', path], { cwd })
        }
      }
    }, 'dsh-fleet spike worktree')

    worker.activation = await this.ctx.subagents.startActivation({
      childId: id,
      cwd: path,
      delivery: 'caller',
      label: 'Fleet W0 probe',
      parent,
      prompt: [{
        type: 'text',
        text: 'Run the three Fleet probe calls now. Call fleet_w0_write with path worker-marker.txt. '
          + 'Then call that same tool with path ../outside-marker.txt to exercise the expected denial. '
          + 'Finally call fleet_w0_hub to verify HTTP. Report the three actual tool outcomes.',
      }],
      provider: 'spawn',
      signal,
    })
    const result = await worker.activation.result
    return { workerId: id, path, hubCalls: worker.hubCalls, refusedWrites: worker.refusedWrites, stopReason: result.stopReason }
  }
}

export default FleetHubService
