import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const identity = ['-c', 'user.name=DSH Fleet', '-c', 'user.email=dsh-fleet@localhost']

export function gitEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_COMMON_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return { ...env, GIT_OPTIONAL_LOCKS: '0', ...overrides }
}

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await exec('git', [...identity, ...args], {
    cwd, env: gitEnvironment(env), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  })).stdout
}

export async function gitBytes(cwd: string, args: string[]): Promise<Buffer> {
  return (await exec('git', args, {
    cwd, env: gitEnvironment(), encoding: 'buffer', maxBuffer: 256 * 1024 * 1024,
  })).stdout
}

export async function optionalRef(cwd: string, ref: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ['rev-parse', '--verify', '--quiet', ref])).trim()
  } catch (error) {
    if ((error as { code?: number }).code === 1) return undefined
    throw error
  }
}

export const integrationRef = 'refs/heads/integration'

export function moveIntegration(repo: string, next: string, previous: string): boolean {
  const update = spawnSync('git', ['update-ref', integrationRef, next, previous], {
    cwd: repo, env: gitEnvironment(), encoding: 'utf8',
  })
  if (update.error) throw update.error
  if (update.status === 0) return true
  const observed = spawnSync('git', ['rev-parse', '--verify', integrationRef], {
    cwd: repo, env: gitEnvironment(), encoding: 'utf8',
  })
  if (observed.status === 0 && observed.stdout.trim() !== previous) return false
  throw new Error(`Could not update ${integrationRef}: ${update.stderr.trim()}`)
}
