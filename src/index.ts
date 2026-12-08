import { randomUUID } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-working-directory'
import { git } from './git-command.js'
import { createFleet, type Fleet } from './hub/fleet.js'
import { HubServer } from './hub/server.js'
import type { WorkerSession, WorkerStart } from './modules/agent.js'
import type { FleetMessage } from './modules/message.js'
import { installConsole } from './plugins/console-plugin.js'
import { confinedCommand } from './providers/confined-command.js'
import { LocalWorktreeProvider } from './providers/local-worktree.js'
export { createFleet, type Fleet, type FleetOptions } from './hub/fleet.js'
export { HubServer } from './hub/server.js'
export type { AgentRuntime, WorkerSession, WorkerStart } from './modules/agent.js'
export { LocalWorktreeProvider } from './providers/local-worktree.js'
export type { WorkspaceHandle, WorkspaceProvider } from './providers/workspace-provider.js'

type DshAgent = SubagentActivationSpec['parent']
type SessionId = DshAgent['id']

interface Config {
  readonly host?: string
  readonly port?: number
  readonly maxWorkers?: number
  readonly maxWorkerStarts?: number
  readonly fleetToolsOnlyForLead?: boolean
  readonly readOnlyMaterials?: readonly string[]
  readonly setupCommand?: readonly [string, ...string[]]
}

interface Binding {
  readonly fleet: Fleet
  lead: DshAgent
}

interface LiveWorker {
  readonly fleet: Fleet
  readonly token: string
  readonly workspace: string
  readonly gitDir: string
  readonly branch: string
  readonly activity: WorkerStart['activity']
  archive?: Promise<void>
}

const workerTools = ['fleet', 'fleet_modules', 'fleet_shell']
const leadTools = ['fleet', 'fleet_modules', 'fleet_apply', 'fleet_reattach']
const output = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
}

declare module '@deepseek-ai/cordis' {
  interface Context { fleetHub: FleetHubService }
}

function userMessage(message: FleetMessage): Parameters<DshAgent['followup']>[0] {
  return {
    role: 'user', source: { kind: 'user' },
    id: randomUUID() as Parameters<DshAgent['followup']>[0]['id'],
    content: [{ type: 'text', text: `[Fleet ${message.kind} from ${message.from}, message ${message.seq}]\n${message.text}` }],
  }
}

export class FleetHubService extends Service {
  static inject = ['tools', 'subagents', 'workingDirectory', 'agents', 'systemPrompt']

  private readonly hub = new HubServer(error => this.report(error))
  private readonly providers: LocalWorktreeProvider
  private readonly fleets = new Map<string, Binding>()
  private readonly leads = new Map<string, Binding>()
  private readonly starting = new Map<string, Promise<Binding>>()
  private readonly workers = new Map<string, LiveWorker>()
  private disposing = false
  private materials: string[] = []

  constructor(ctx: Context, private readonly config: Config = {}) {
    super(ctx, 'fleetHub')
    this.providers = new LocalWorktreeProvider(config.setupCommand)
  }

  protected async [Service.init](): Promise<void> {
    const maxWorkers = this.config.maxWorkers ?? 4
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 32) throw new Error('maxWorkers must be between 1 and 32')
    const maxWorkerStarts = this.config.maxWorkerStarts
    if (maxWorkerStarts !== undefined && (!Number.isSafeInteger(maxWorkerStarts) || maxWorkerStarts < 1)) {
      throw new Error('maxWorkerStarts must be a positive integer')
    }
    this.materials = await Promise.all((this.config.readOnlyMaterials ?? []).map(path => realpath(path)))
    await this.ctx.effect(async () => {
      await this.hub.listen(this.config.host, this.config.port)
      return async () => {
        this.disposing = true
        await this.hub.close()
        await Promise.allSettled(this.starting.values())
        const result = await Promise.allSettled([...this.fleets.values()].map(({ fleet }) => fleet.close()))
        this.fleets.clear()
        this.leads.clear()
        for (const item of result) if (item.status === 'rejected') this.report(item.reason)
      }
    }, 'dsh-fleet lifecycle')

    this.ctx.systemPrompt.section({
      name: 'fleet:coordination',
      order: 650,
      interpolate: false,
      text: ({ agent }) => this.instructions(agent),
    })
    this.ctx.tools.guard(exec => {
      if (!exec.agent) return undefined
      if (this.workers.has(exec.agent.id)) {
        if (!workerTools.includes(exec.name)) return 'Fleet Workers are confined to the Fleet tools and workspace shell.'
      } else if (this.config.fleetToolsOnlyForLead && !leadTools.includes(exec.name)) {
        return 'This DSH profile allows Lead coordination only through the Fleet Hub.'
      }
      return undefined
    })
    this.ctx.on('agent/created', ({ agent }) => {
      if (this.workers.has(agent.id)) agent.ctx.tools.restrict({ allow: workerTools })
      else if (this.config.fleetToolsOnlyForLead) agent.ctx.tools.restrict({ allow: leadTools })
      return undefined
    }, { global: true })
    this.ctx.on('agent/status', ({ agent, status }) => {
      this.workers.get(agent.id)?.activity(status === 'idle' ? 'waiting' : 'running')
    }, { global: true })
    this.ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end' && event.data.reason.kind === 'error') this.workers.get(session.id)?.activity('failed')
    }, { global: true })
    this.ctx.on('agent/disposed', ({ agent }) => {
      const worker = this.workers.get(agent.id)
      if (worker) this.archiveWorker(agent, worker)
      const binding = this.leads.get(agent.id)
      if (binding && !this.disposing && binding.lead === agent) binding.fleet.agents.disconnect()
    }, { global: true })
    this.registerTools()
    this.ctx.inject(['webServer', 'connection'], async ctx => installConsole(ctx, this))
  }

  consoleFleets(): { id: string, projectRoot: string }[] {
    return [...this.fleets.values()].map(({ fleet }) => ({ id: fleet.id, projectRoot: fleet.projectRoot }))
  }

  consoleFleet(id: string): Fleet | undefined {
    return this.fleets.get(id)?.fleet
  }

  private instructions(agent: DshAgent | undefined): string {
    if (!agent) return ''
    const worker = this.workers.get(agent.id)
    const evaluator = process.env.DSH_FLEET_EVALUATION_SOCKET
    if (worker) {
      return `# Fleet Worker

Your assigned worktree is your current directory and your branch is ${worker.branch}. Work on the task assigned by the Lead. Use fleet_shell for files and Git, and fleet_modules for Hub schemas. Commit and push your own branch before calling git.submit. Use Hub message.send to report blockers, findings and exact commit IDs. Finish your turn when your work is done. The Hub wakes you for subsequent work.`
        + (evaluator ? '\nUse evaluation.submit with candidateSha for a trusted development check, then evaluation.status with its jobId. Share the result with the Lead through the Hub.' : '')
    }
    if (agent.session.header.origin === 'subagent' || (!this.config.fleetToolsOnlyForLead && !this.leads.has(agent.id))) return ''
    return `# Fleet Lead

Start with fleet_modules to open the Fleet and see available Hub operations. Plan the work and use agent.spawn only for the Workers you need. Each spawn assigns a concrete task in an isolated worktree. Coordinate follow-ups and get summaries, score receipts and commits through the Hub. Review the verified integration or the pushed candidate evidence. Reply directly to user checkpoints, interruptions and follow-up priorities.`
      + (evaluator
        ? '\nUse evaluation.info for the remaining budget and evaluator limits. Workers push their commits. Lead and Workers can evaluate pushed candidates with evaluation.submit({candidateSha}) and read the outcome with evaluation.status({jobId}). Continue work while a job runs. Ask Workers to share the receipt and recommend a candidate. When the team agrees, use evaluation.select({candidateSha}) to lock that pushed commit for final submission, then give the user a final summary. The controller owns the deadline and may freeze a candidate automatically. Report incomplete results accurately.'
        : '\nUse git.preview to review an integrated diff and fleet_apply to request user approval before applying it.')
  }

  private registerTools(): void {
    const service = this
    const visible = ({ agent }: { agent?: DshAgent }) => agent !== undefined
      && (this.workers.has(agent.id) || agent.session.header.origin !== 'subagent')
    const leadOnly = ({ agent }: { agent?: DshAgent }) => Boolean(agent && agent.session.header.origin !== 'subagent')

    this.ctx.tools.register(defineTool({
      name: 'fleet',
      description: 'Call a Fleet Hub operation. Use agent.spawn {name,prompt} to delegate in parallel, agent.list {} for each Worker ID and branch, '
        + 'message.send {to,text} to coordinate, git.submit {branch,summary} from a Worker, and git.preview {} from the Lead. Use fleet_modules to discover schemas.',
      parameters: {
        module: { type: 'string', required: true }, operation: { type: 'string', required: true },
        input: { type: 'json', required: true },
      }, output,
      async execute(args, exec) {
        const agent = service.requireAgent(exec.agent)
        const { fleet, token } = await service.identity(agent, exec.signal)
        if (![args.module, args.operation].every(name => /^[A-Za-z0-9_-]{1,96}$/.test(name))) throw new Error('Invalid Hub operation')
        return service.http(fleet, token, `/modules/${args.module}/${args.operation}`, exec.signal, args.input)
      },
    }), { when: visible })
    this.ctx.tools.register(defineTool({
      name: 'fleet_modules',
      description: 'List the Fleet ID, available modules, and role-authorized operations with input schemas.',
      parameters: {}, output,
      async execute(_args, exec) {
        const { fleet, token } = await service.identity(service.requireAgent(exec.agent), exec.signal)
        const modules = await service.http(fleet, token, '/modules', exec.signal)
        return { fleetId: fleet.id, console: `/dsh-fleet/ui?fleet=${fleet.id}`, modules }
      },
    }), { when: visible })
    this.ctx.tools.register(defineTool({
      name: 'fleet_shell', description: 'Run a shell command in your assigned Fleet Worktree. Use Git commands here to fetch, commit, and push your branch.',
      parameters: { command: { type: 'string', required: true } }, output, timeoutMs: 125_000,
      async execute({ command }, exec) {
        const worker = service.workers.get(exec.agent?.id ?? '')
        if (!worker) throw new Error('A Fleet Worker is required')
        return { ...await confinedCommand(worker.workspace, worker.gitDir, ['/bin/bash', '--noprofile', '--norc', '-c', command], exec.signal, 16_384, service.materials) }
      },
    }), { when: ({ agent }) => this.workers.has(agent?.id ?? '') })
    this.ctx.tools.register(defineTool({
      name: 'fleet_apply', description: 'Request explicit user approval for the exact verified Fleet candidate, then apply it to the original working tree.',
      parameters: { candidateSha: { type: 'string' } }, output,
      async execute({ candidateSha }, exec) {
        const agent = service.requireAgent(exec.agent)
        if (!leadOnly({ agent })) throw new Error('Only the Lead can apply a verified diff')
        const { fleet, token } = await service.identity(agent, exec.signal)
        const candidate = candidateSha ?? await fleet.git.head()
        const patch = await fleet.git.diff(candidate)
        const approval = service.ctx.get('approval')
        if (!approval) throw new Error('The DSH human approval service is unavailable')
        if (!patch.length) return { ok: true, candidateSha: candidate, paths: [] }
        const decision = await approval.request({ agent, toolName: 'fleet_apply', callId: exec.callId, signal: exec.signal,
          reason: `Apply the verified Fleet diff for ${candidate} to ${fleet.projectRoot}? Your Git index will be preserved.` })
        if (decision !== 'allowed-once') return { ok: false, code: 'APPROVAL_REQUIRED', decision }
        return service.http(fleet, token, '/modules/git/apply', exec.signal, { candidateSha: candidate, approvalId: fleet.grantApply(candidate) })
      },
    }), { when: leadOnly })
    this.ctx.tools.register(defineTool({
      name: 'fleet_reattach', description: 'Attach this Lead Session to an existing Fleet in the same project.',
      parameters: { fleetId: { type: 'string', required: true } }, output,
      async execute({ fleetId }, exec) {
        const binding = service.fleets.get(fleetId)
        if (!binding) throw new Error('Unknown Fleet')
        const agent = service.requireAgent(exec.agent)
        return service.http(binding.fleet, binding.fleet.leadToken, '/reattach', exec.signal, { sessionId: agent.id })
      },
    }), { when: leadOnly })
  }

  private requireAgent(agent: DshAgent | undefined): DshAgent {
    if (!agent) throw new Error('A DSH Session is required')
    return agent
  }

  private async project(agent: DshAgent, signal?: AbortSignal): Promise<string> {
    const cwd = await this.ctx.workingDirectory.ensure(agent, signal)
    return (await git(cwd, ['rev-parse', '--show-toplevel'])).trimEnd()
  }

  private async identity(agent: DshAgent, signal: AbortSignal): Promise<{ fleet: Fleet, token: string }> {
    const worker = this.workers.get(agent.id)
    if (worker) return worker
    if (agent.session.header.origin === 'subagent' || this.disposing) throw new Error('An active Fleet Lead is required')
    let binding = this.leads.get(agent.id)
    if (!binding) {
      let opening = this.starting.get(agent.id)
      if (!opening) {
        opening = this.open(agent, signal).finally(() => this.starting.delete(agent.id))
        this.starting.set(agent.id, opening)
      }
      binding = await opening
    }
    return { fleet: binding.fleet, token: binding.fleet.leadToken }
  }

  private async open(lead: DshAgent, signal: AbortSignal): Promise<Binding> {
    const id = randomUUID()
    const projectRoot = await this.project(lead, signal)
    const fleet = await createFleet({
      id, projectRoot, hub: this.hub, workspaces: this.providers, maxWorkers: this.config.maxWorkers ?? 4,
      maxWorkerStarts: this.config.maxWorkerStarts,
      evaluationSocket: process.env.DSH_FLEET_EVALUATION_SOCKET,
      runCheck: (cwd, check, signal) => confinedCommand(cwd, undefined, check.command, signal, 8192, this.materials),
      reportError: error => this.report(error),
      runtime: {
        start: options => this.startWorker(binding, options),
        async deliverLead(message) { binding.lead.steer(userMessage(message)) },
      },
      reattach: async sessionId => {
        const next = this.ctx.agents.get(sessionId as SessionId)
        if (!next || next.session.header.origin === 'subagent' || await this.project(next) !== projectRoot) {
          throw new Error('A live Lead rooted in the same project is required')
        }
        if (this.leads.has(next.id) && this.leads.get(next.id) !== binding) throw new Error('That Session already owns a Fleet')
        this.leads.delete(binding.lead.id)
        this.leads.set(next.id, binding)
        binding.lead = next
      },
    })
    const binding = { fleet, lead }
    this.fleets.set(id, binding)
    this.leads.set(lead.id, binding)
    return binding
  }

  private async startWorker(binding: Binding, options: WorkerStart): Promise<WorkerSession> {
    const { workspace, signal } = options
    const { fleet, lead: parent } = binding
    const id = workspace.workerId as SessionId
    const gitUrl = `${this.hub.url}/git/${fleet.id}/team.git`
    const gitDir = await this.providers.bindWorkerRemote(fleet.id, id, gitUrl, options.token)
    this.workers.set(id, { fleet, token: options.token, workspace: workspace.workspacePath, gitDir, branch: workspace.branch, activity: options.activity })
    const signals = new AbortController()
    const agentOptions = { ...(options.model && { model: options.model }), ...(options.provider && { provider: options.provider }) }
    try {
      const activation = await this.ctx.subagents.startActivation({
        childId: id, cwd: workspace.workspacePath, provider: 'spawn', parent, signal, delivery: 'caller',
        label: options.name ?? 'Fleet Worker', name: `fleet-${id.slice(0, 12)}`,
        prompt: [{ type: 'text', text: options.prompt }], agentOptions,
      })
      void activation.result.then(result => {
        if (result.stopReason === 'completed') options.activity('waiting')
        else if (!signals.signal.aborted) options.activity('failed')
      }, error => { this.report(error); options.activity('failed') })
      let resumed: Awaited<ReturnType<Context['agents']['resume']>> | undefined
      return {
        send: async (message, state) => {
          const agent = this.ctx.agents.get(id) ?? (resumed = await this.ctx.agents.resume({ resumeSessionId: id, signal: signals.signal })).agent
          agent.send(userMessage(message), state === 'running' ? 'next-step' : 'next-turn', true)
        },
        close: async () => {
          signals.abort()
          const agent = this.ctx.agents.get(id)
          if (agent) {
            agent.cancel({ kind: 'parent' })
            await agent.whenIdle()
            const worker = this.workers.get(id)
            if (worker) this.archiveWorker(agent, worker)
          }
          try {
            await activation.dispose()
            await resumed?.dispose()
          } finally {
            await this.workers.get(id)?.archive
            this.workers.delete(id)
          }
        },
      }
    } catch (error) {
      this.workers.delete(id)
      throw error
    }
  }

  private archiveWorker(agent: DshAgent, worker: LiveWorker): void {
    const directory = join(worker.fleet.directory, 'logs')
    const contents = agent.session.snapshotEvents().map(event => JSON.stringify(event)).join('\n') + '\n'
    worker.archive = (worker.archive ?? Promise.resolve())
      .then(() => mkdir(directory, { recursive: true, mode: 0o700 }))
      .then(() => writeFile(join(directory, `${agent.id}.jsonl`), contents, { mode: 0o600 }))
      .catch(error => this.report(error))
  }

  private async http(fleet: Fleet, token: string, path: string, signal: AbortSignal, body?: unknown) {
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const response = await fetch(`${this.hub.url}/v1/fleets/${fleet.id}${path}`, {
      method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers, signal,
    })
    if (response.status >= 500) this.ctx.logger.warn(`Fleet request failed (${response.status})`)
    return response.json()
  }

  private report(error: unknown): void {
    this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)))
  }
}

export default FleetHubService
