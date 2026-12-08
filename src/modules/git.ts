import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { git, gitBytes, gitEnvironment, integrationRef, moveIntegration } from '../git-command.js'
import { snapshotTree } from '../providers/local-worktree.js'

export interface VerificationCheck {
  readonly id: string
  readonly command: readonly [string, ...string[]]
}

export interface VerificationRules {
  readonly version: number
  readonly checks: readonly VerificationCheck[]
}

export interface VerifiedCandidate {
  readonly candidateSha: string
  readonly rulesVersion: number
  readonly branch: string
  readonly workerId: string
  readonly summary: string
}

interface GitModuleOptions {
  readonly projectRoot: string
  readonly bareRepoPath: string
  readonly baseCommitSha: string
  readonly state: DatabaseSync
  readonly rules: () => VerificationRules
  readonly runCheck?: typeof runCheck
}

export type SubmitResult =
  | ({ ok: true } & VerifiedCandidate)
  | { ok: false, code: 'MERGE_CONFLICT', conflicts: string[] }
  | { ok: false, code: 'CHECK_FAILED', failedCheck: string, outputTail: string }
  | { ok: false, code: 'INTEGRATION_CHANGED' | 'CHECKS_REQUIRED' }

const checksPath = '.dsh-fleet/checks.json'
const outputLimit = 8 * 1024

export async function readVerificationChecks(repo: string, baseCommitSha: string): Promise<{
  defaultCheck: string | undefined
  checks: VerificationCheck[]
}> {
  if (!(await git(repo, ['ls-tree', baseCommitSha, '--', checksPath])).trim()) {
    return { defaultCheck: undefined, checks: [] }
  }
  const data: unknown = JSON.parse(await git(repo, ['show', `${baseCommitSha}:${checksPath}`]))
  if (!data || typeof data !== 'object' || !('defaultCheck' in data) || typeof data.defaultCheck !== 'string'
    || !('checks' in data) || !data.checks || typeof data.checks !== 'object' || Array.isArray(data.checks)) {
    throw new Error(`Invalid ${checksPath}; expected defaultCheck and a map of checks`)
  }
  const checks: VerificationCheck[] = Object.entries(data.checks).map(([id, check]) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id) || !check || typeof check !== 'object'
      || !('command' in check) || !Array.isArray(check.command) || typeof check.command[0] !== 'string'
      || check.command[0].length === 0 || check.command.some((arg: unknown) => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new Error(`Invalid command for registered check ${id}`)
    }
    return { id, command: [check.command[0], ...check.command.slice(1)] }
  })
  if (!checks.some(check => check.id === data.defaultCheck)) throw new Error('Unregistered default check')
  return { defaultCheck: data.defaultCheck, checks }
}

function paths(output: string): string[] {
  return output.split('\0').filter(Boolean)
}

function tail(buffer: Buffer): string {
  const window = buffer.subarray(-outputLimit)
  const text = window.toString('utf8')
  if (Buffer.byteLength(text) <= outputLimit) return text
  return Buffer.from(text).subarray(-outputLimit).toString('utf8').replace(/^\uFFFD+/, '')
}

function runCheck(cwd: string, check: VerificationCheck, signal?: AbortSignal): Promise<{ ok: boolean, outputTail: string }> {
  const [command, ...args] = check.command
  return new Promise(resolve => {
    let output: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    function append(chunk: Buffer): void {
      output = Buffer.concat([output, chunk]).subarray(-outputLimit)
    }
    const child = spawn(command, args, { cwd, env: gitEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], signal })
    const timer = setTimeout(() => {
      append(Buffer.from('\nCheck timed out after 120 seconds.'))
      child.kill('SIGKILL')
    }, 120_000)
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', error => append(Buffer.from(error.message)))
    child.once('close', code => {
      clearTimeout(timer)
      resolve({ ok: code === 0, outputTail: tail(output) })
    })
  })
}

export class GitModule {
  private readonly root: string

  constructor(private readonly options: GitModuleOptions) {
    this.root = dirname(options.bareRepoPath)
    options.state.exec(`
      CREATE TABLE IF NOT EXISTS _fleet_verified (
        candidateSha TEXT NOT NULL,
        rulesVersion INTEGER NOT NULL,
        branch TEXT NOT NULL,
        workerId TEXT NOT NULL,
        summary TEXT NOT NULL,
        PRIMARY KEY (candidateSha, rulesVersion, branch, workerId)
      ) STRICT
    `)
  }

  async head(): Promise<string> {
    return (await git(this.options.bareRepoPath, ['rev-parse', '--verify', integrationRef])).trim()
  }

  async submit(workerId: string, branch: string, summary: string, signal?: AbortSignal): Promise<SubmitResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(workerId) || branch !== `worker/${workerId}`) {
      throw new Error('Workers can only submit their own branch')
    }
    const { bareRepoPath, state, rules } = this.options
    const branchSha = (await git(bareRepoPath, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`])).trim()

    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted()
      const headSha = await this.head()
      const snapshot = rules()
      if (snapshot.checks.length === 0) return { ok: false, code: 'CHECKS_REQUIRED' }
      const worktree = await mkdtemp(join(this.root, 'candidate-'))
      let mounted = false
      try {
        await git(bareRepoPath, ['worktree', 'add', '--detach', worktree, headSha])
        mounted = true
        try {
          await git(worktree, ['-c', 'commit.gpgSign=false', 'merge', '--no-ff', '--no-edit', branchSha])
        } catch (error) {
          const conflicts = paths(await git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z']))
          if (conflicts.length > 0) return { ok: false, code: 'MERGE_CONFLICT', conflicts }
          throw error
        }
        const candidateSha = (await git(worktree, ['rev-parse', 'HEAD'])).trim()
        for (const check of snapshot.checks) {
          signal?.throwIfAborted()
          const result = await (this.options.runCheck ?? runCheck)(worktree, check, signal)
          signal?.throwIfAborted()
          if (!result.ok) return { ok: false, code: 'CHECK_FAILED', failedCheck: check.id, outputTail: result.outputTail }
          if ((await git(worktree, ['rev-parse', 'HEAD'])).trim() !== candidateSha
            || paths(await git(worktree, ['diff', '--name-only', '-z', candidateSha])).length > 0) {
            return { ok: false, code: 'CHECK_FAILED', failedCheck: check.id, outputTail: 'Check modified the candidate checkout.' }
          }
        }

        // Publication, including the rules-version check, is synchronous. No
        // SQLite write lock is held while assembling the candidate or testing it.
        signal?.throwIfAborted()
        if (rules().version !== snapshot.version || !moveIntegration(bareRepoPath, candidateSha, headSha)) continue
        const verified = { candidateSha, rulesVersion: snapshot.version, branch, workerId, summary }
        try {
          state.prepare('INSERT OR IGNORE INTO _fleet_verified VALUES (?, ?, ?, ?, ?)')
            .run(candidateSha, snapshot.version, branch, workerId, summary)
        } catch (error) {
          moveIntegration(bareRepoPath, headSha, candidateSha)
          throw error
        }
        return { ok: true, ...verified }
      } finally {
        if (mounted) await git(bareRepoPath, ['worktree', 'remove', '--force', worktree])
        else await rm(worktree, { recursive: true, force: true })
      }
    }
    return { ok: false, code: 'INTEGRATION_CHANGED' }
  }

  async diff(candidateSha?: string): Promise<Buffer> {
    const sha = await this.verifiedSha(candidateSha)
    return gitBytes(this.options.bareRepoPath, [
      'diff', '--binary', '--full-index', '--no-ext-diff', '--no-renames', this.options.baseCommitSha, sha, '--',
    ])
  }

  async apply(candidateSha?: string): Promise<
    | { ok: true, candidateSha: string, paths: string[] }
    | { ok: false, code: 'WORKSPACE_CONFLICT', conflicts: string[], patchPath: string }
  > {
    const { baseCommitSha, bareRepoPath, projectRoot } = this.options
    const sha = await this.verifiedSha(candidateSha)
    const changed = paths(await git(bareRepoPath, ['diff', '--name-only', '--no-renames', '-z', baseCommitSha, sha, '--']))
    if (changed.length === 0) return { ok: true, candidateSha: sha, paths: [] }
    const directory = await mkdtemp(join(this.root, 'apply-'))
    const patchPath = join(directory, 'verified.patch')
    let preserve = false
    try {
      await writeFile(patchPath, await this.diff(sha), { mode: 0o600 })
      let conflicts = await this.workingTreeConflicts(changed)
      if (conflicts.length === 0) {
        // Git checks the complete patch before installing it. --no-index keeps
        // the user's staging area out of both the check and the write.
        try {
          await git(projectRoot, ['apply', '--no-index', '--', patchPath])
          return { ok: true, candidateSha: sha, paths: changed }
        } catch (error) {
          conflicts = await this.workingTreeConflicts(changed)
          if (conflicts.length === 0) throw error
        }
      }
      preserve = true
      return { ok: false, code: 'WORKSPACE_CONFLICT', conflicts, patchPath }
    } catch (error) {
      preserve = true
      throw new Error(`Unable to apply verified patch; it is saved at ${patchPath}`, { cause: error })
    } finally {
      if (!preserve) await rm(directory, { recursive: true, force: true })
    }
  }

  private async workingTreeConflicts(changed: string[]): Promise<string[]> {
    const { projectRoot, baseCommitSha } = this.options
    const liveTree = await snapshotTree(projectRoot, this.root)
    const updated = paths(await git(projectRoot, ['diff', '--name-only', '--no-renames', '-z', baseCommitSha, liveTree, '--']))
    return changed.filter(path => updated.some(live => path === live || path.startsWith(`${live}/`) || live.startsWith(`${path}/`)))
  }

  private async verifiedSha(candidateSha?: string): Promise<string> {
    const sha = candidateSha ?? await this.head()
    if (sha !== this.options.baseCommitSha
      && !this.options.state.prepare('SELECT 1 FROM _fleet_verified WHERE candidateSha = ?').get(sha)) {
      throw new Error('A verified candidate SHA is required')
    }
    return sha
  }
}
