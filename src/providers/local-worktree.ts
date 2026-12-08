import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { git, gitEnvironment, integrationRef, optionalRef } from '../git-command.js'
import type { WorkspaceHandle, WorkspaceProvider } from './workspace-provider.js'

const exec = promisify(execFile)

interface LocalFleet {
  readonly projectRoot: string
  readonly directory: string
  readonly bareRepoPath: string
  readonly baseCommitSha: string
  readonly workers: Map<string, { repo: string, path: string }>
}

function checkId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(id)) throw new Error('Invalid Fleet or Worker ID')
}

/** Write the current worktree to Git objects using a private copy of the index. */
export async function snapshotTree(projectRoot: string, scratch: string): Promise<string> {
  const temporary = await mkdtemp(join(scratch, 'index-'))
  const index = join(temporary, 'index')
  const env = { GIT_INDEX_FILE: index }
  try {
    const userIndex = (await git(projectRoot, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trimEnd()
    try {
      await copyFile(userIndex, index)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await git(projectRoot, ['read-tree', (await optionalRef(projectRoot, 'HEAD')) ?? '--empty'], env)
    }
    await git(projectRoot, ['add', '--all', '--', '.'], env)
    return (await git(projectRoot, ['write-tree'], env)).trim()
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export class LocalWorktreeProvider implements WorkspaceProvider {
  readonly name = 'local-worktree'
  private readonly fleets = new Map<string, LocalFleet>()

  constructor(private readonly setupCommand?: readonly [string, ...string[]]) {}

  async prepareFleet(fleetId: string, projectDirectory: string) {
    checkId(fleetId)
    const projectRoot = (await git(projectDirectory, ['rev-parse', '--show-toplevel'])).trimEnd()
    const common = (await git(projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd()
    const fleetDirectory = join(common, 'dsh-fleet')
    await mkdir(fleetDirectory, { recursive: true, mode: 0o700 })
    const directory = join(fleetDirectory, fleetId)
    await mkdir(directory, { mode: 0o700 })
    const bareRepoPath = join(directory, 'team.git')
    try {
      const tree = await snapshotTree(projectRoot, directory)
      const parent = await optionalRef(projectRoot, 'HEAD')
      const baseCommitSha = (await git(projectRoot, [
        'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'DSH Fleet baseline',
      ])).trim()
      const format = (await git(projectRoot, ['rev-parse', '--show-object-format'])).trim()
      await git(directory, ['init', '--bare', `--object-format=${format}`, '--initial-branch=integration', bareRepoPath])
      await git(bareRepoPath, ['config', 'core.hooksPath', join(bareRepoPath, 'hooks')])
      await git(projectRoot, ['push', '--no-verify', bareRepoPath, `${baseCommitSha}:${integrationRef}`])
      await git(bareRepoPath, ['update-ref', 'refs/dsh-fleet/base', baseCommitSha])
      await writeFile(join(bareRepoPath, 'hooks', 'pre-receive'), `#!/bin/sh
while read -r old new ref; do
  if [ -n "$DSH_FLEET_WORKER" ] && [ "$ref" != "refs/heads/worker/$DSH_FLEET_WORKER" ]; then
    echo "Fleet push denied for $ref" >&2; exit 1
  fi
  case "$ref" in
    refs/heads/worker/*) ;;
    *) echo "Fleet push denied for $ref" >&2; exit 1 ;;
  esac
done
`, { mode: 0o700 })
      this.fleets.set(fleetId, { projectRoot, directory, bareRepoPath, baseCommitSha, workers: new Map() })
      return { bareRepoPath, baseCommitSha }
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  }

  async createWorkspace({ fleetId, workerId, baseRef }: {
    fleetId: string
    workerId: string
    baseRef: string
  }): Promise<WorkspaceHandle> {
    checkId(workerId)
    const fleet = this.requireFleet(fleetId)
    const branch = `worker/${workerId}`
    const path = join(fleet.directory, `wt-${workerId}`)
    const repo = join(fleet.directory, `repo-${workerId}.git`)
    await mkdir(repo, { mode: 0o700 })
    try {
      const commit = await git(fleet.bareRepoPath, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`])
      const format = (await git(fleet.bareRepoPath, ['rev-parse', '--show-object-format'])).trim()
      await git(repo, ['init', '--bare', `--object-format=${format}`])
      await git(repo, ['config', 'user.name', `DSH Worker ${workerId}`])
      await git(repo, ['config', 'user.email', 'worker@dsh-fleet.localhost'])
      await git(repo, ['config', 'commit.gpgSign', 'false'])
      await git(repo, ['remote', 'add', 'origin', fleet.bareRepoPath])
      await git(repo, ['fetch', '--no-tags', 'origin', commit.trim()])
      await git(repo, ['worktree', 'add', '-b', branch, path, 'FETCH_HEAD'])
      if (this.setupCommand) {
        const [command, ...args] = this.setupCommand
        await exec(command, args, { cwd: path, env: gitEnvironment() })
      }
      fleet.workers.set(workerId, { repo, path })
      return { workerId, workspacePath: path, branch }
    } catch (error) {
      await rm(path, { recursive: true, force: true })
      await rm(repo, { recursive: true, force: true })
      throw error
    }
  }

  async destroyWorkspace(fleetId: string, workerId: string): Promise<void> {
    const fleet = this.requireFleet(fleetId)
    const workspace = fleet.workers.get(workerId)
    if (!workspace) return
    await git(workspace.repo, ['worktree', 'remove', '--force', workspace.path])
    await rm(workspace.repo, { recursive: true, force: true })
    fleet.workers.delete(workerId)
  }

  async bindWorkerRemote(fleetId: string, workerId: string, url: string, token: string): Promise<string> {
    const workspace = this.requireFleet(fleetId).workers.get(workerId)
    if (!workspace) throw new Error('Unknown Worker workspace')
    await git(workspace.repo, ['remote', 'set-url', 'origin', url])
    await git(workspace.repo, ['config', `http.${url}.extraHeader`, `Authorization: Bearer ${token}`])
    return workspace.repo
  }

  async disposeFleet(fleetId: string): Promise<void> {
    const fleet = this.requireFleet(fleetId)
    const results = await Promise.allSettled([...fleet.workers].map(([id]) => this.destroyWorkspace(fleetId, id)))
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length) throw new AggregateError(errors, 'Could not remove every Fleet workspace')
    this.fleets.delete(fleetId)
  }

  private requireFleet(id: string): LocalFleet {
    const fleet = this.fleets.get(id)
    if (!fleet) throw new Error('Unknown Fleet')
    return fleet
  }
}
