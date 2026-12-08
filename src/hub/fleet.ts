import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { AgentModule, type AgentRuntime } from '../modules/agent.js'
import { registerEvaluation } from '../modules/evaluation.js'
import { GitModule, readVerificationChecks, type VerificationCheck } from '../modules/git.js'
import { MessageModule } from '../modules/message.js'
import { MetaModule } from '../modules/meta.js'
import { SqlModule } from '../modules/sql.js'
import type { WorkspaceProvider } from '../providers/workspace-provider.js'
import { FleetRoutes, HubProblem, operation, type HubServer } from './server.js'

export interface FleetOptions {
  readonly id: string
  readonly projectRoot: string
  readonly hub: HubServer
  readonly workspaces: WorkspaceProvider
  readonly runtime: AgentRuntime
  readonly maxWorkers: number
  readonly maxWorkerStarts?: number
  readonly evaluationSocket?: string
  runCheck?(cwd: string, check: VerificationCheck, signal?: AbortSignal): Promise<{ ok: boolean, outputTail: string }>
  reattach(sessionId: string): Promise<void>
  reportError(error: unknown): void
}

export interface Fleet {
  readonly id: string
  readonly projectRoot: string
  readonly leadToken: string
  readonly routes: FleetRoutes
  readonly agents: AgentModule
  readonly git: GitModule
  readonly directory: string
  grantApply(candidateSha: string): string
  close(): Promise<void>
}

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)

export async function createFleet(options: FleetOptions): Promise<Fleet> {
  const { id, projectRoot, hub, workspaces, runtime, maxWorkers, reportError } = options
  const { bareRepoPath, baseCommitSha } = await workspaces.prepareFleet(id, projectRoot)
  const directory = dirname(bareRepoPath)
  let database: DatabaseSync | undefined
  try {
    const state = database = new DatabaseSync(join(directory, 'state.sqlite'), { allowExtension: false })
    state.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;')
    const declared = await readVerificationChecks(bareRepoPath, baseCommitSha)
    const git = new GitModule({ projectRoot, bareRepoPath, baseCommitSha, state, rules: () => meta.rules(), runCheck: options.runCheck })
    const approvals = new Map<string, { candidateSha: string, expires: number }>()
    const routes: FleetRoutes = new FleetRoutes(id, state, join(directory, 'audit.jsonl'), async sessionId => {
      await options.reattach(sessionId)
      approvals.clear()
      await agents.reattach()
      return agents.list()
    }, bareRepoPath)
    const agents: AgentModule = new AgentModule({
      routes, hub, workspaces, runtime, database: state, maxWorkers, maxWorkerStarts: options.maxWorkerStarts,
      integrationHead: () => git.head(),
      onFailure: workerId => messages.send('system', 'lead', `Worker ${workerId} failed.`, 'blocker'),
      reportError,
    })
    if (options.evaluationSocket) registerEvaluation(routes, options.evaluationSocket, baseCommitSha)
    const messages: MessageModule = new MessageModule(state, routes, id => agents.active(id), message => agents.deliver(message))
    new SqlModule(state, routes)
    const meta = new MetaModule(state, routes, declared.checks, declared.defaultCheck)
    routes.register('git', {
      description: 'Assemble candidate commits, verify integration, and preview approved changes.',
      operations: {
        submit: operation('Submit your pushed Worker branch for assemble-then-verify integration.', z.strictObject({
          branch: z.string().regex(/^worker\/[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/), summary: z.string().min(1).max(2048),
        }), ['worker'], async ({ branch, summary }, { caller, signal }) => {
          if (branch !== `worker/${caller.actorId}`) throw new HubProblem(403, 'BRANCH_FORBIDDEN', 'Submit only your Worker branch')
          const result = await git.submit(caller.actorId, branch, summary, signal)
          if (result.ok) {
            routes.publish('integration', result)
            await messages.send('system', 'lead', `Verified ${result.branch} at ${result.candidateSha} (rules v${result.rulesVersion}). ${result.summary}`, 'decision')
          } else {
            routes.publish('integration-rejected', { workerId: caller.actorId, branch, ...result }, [caller.actorId])
            await messages.send('system', 'lead', `Rejected ${branch}: ${JSON.stringify(result)}`, 'blocker')
          }
          return result
        }, ['worker']),
        preview: operation('Read the verified diff to show the user before requesting approval.', z.strictObject({ candidateSha: sha.optional() }), ['lead'],
          async ({ candidateSha }) => {
            const candidate = candidateSha ?? await git.head()
            const diff = await git.diff(candidate)
            return { candidateSha: candidate, patch: diff.subarray(0, 48 * 1024).toString('utf8'), truncated: diff.length > 48 * 1024 }
          }, ['lead']),
        apply: operation('Apply one verified candidate with a one-use human approval.', z.strictObject({
          candidateSha: sha, approvalId: z.string().uuid(),
        }), ['lead'], async ({ candidateSha, approvalId }) => {
          const approval = approvals.get(approvalId)
          approvals.delete(approvalId)
          if (!approval || approval.candidateSha !== candidateSha || approval.expires < Date.now()) {
            throw new HubProblem(403, 'APPROVAL_REQUIRED', 'Human approval for this candidate is required')
          }
          const result = await git.apply(candidateSha)
          routes.publish('apply', result, ['lead'])
          return result
        }, ['lead']),
      },
    })

    hub.mount(routes)
    const leadToken = hub.issue({ fleetId: id, actorId: 'lead', role: 'lead' })
    return {
      id, projectRoot, leadToken, routes, agents, git, directory,
      grantApply(candidateSha) {
        const approval = randomUUID()
        approvals.set(approval, { candidateSha, expires: Date.now() + 60_000 })
        return approval
      },
      async close() {
        hub.revoke(leadToken)
        routes.close()
        try {
          await agents.dispose()
        } finally {
          try {
            await workspaces.disposeFleet(id)
          } finally {
            state.close()
          }
        }
      },
    }
  } catch (error) {
    database?.close()
    await workspaces.disposeFleet(id)
    throw error
  }
}
