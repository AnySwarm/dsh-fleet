import { spawn } from 'node:child_process'
import { basename, dirname, join } from 'node:path'

export interface CommandResult {
  readonly ok: boolean
  readonly exitCode: number | null
  readonly outputTail: string
}

const systemPaths = [
  '/bin', '/sbin', '/lib', '/lib64', '/usr',
  '/etc/alternatives', '/etc/ca-certificates', '/etc/ssl', '/etc/hosts', '/etc/ld.so.cache',
  '/etc/nsswitch.conf', '/etc/os-release', '/etc/passwd', '/etc/resolv.conf',
]
const nodeBin = dirname(process.execPath)
const runtimePaths = [
  ...systemPaths,
  ...(basename(nodeBin) === 'bin' ? [nodeBin, join(nodeBin, '..', 'lib')] : [process.execPath]),
]

export function confinedCommand(
  cwd: string,
  writableGit: string | undefined,
  command: readonly [string, ...string[]],
  signal?: AbortSignal,
  outputLimit = 8192,
  readOnlyMaterials: readonly string[] = [],
): Promise<CommandResult> {
  return new Promise(resolve => {
    let output: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    function append(chunk: Buffer): void {
      output = Buffer.concat([output, chunk]).subarray(-outputLimit)
    }
    const child = spawn('bwrap', [
      '--unshare-all', ...(writableGit ? ['--share-net'] : []), '--die-with-parent', '--new-session',
      ...[...new Set(runtimePaths)].flatMap(path => ['--ro-bind-try', path, path]),
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run',
      '--bind', cwd, cwd, ...(writableGit ? ['--bind', writableGit, writableGit] : []),
      ...readOnlyMaterials.flatMap(path => ['--ro-bind', path, path]),
      '--remount-ro', '/tmp', '--remount-ro', '/run', '--remount-ro', '/',
      '--chdir', cwd, '--', ...command,
    ], {
      env: { PATH: `${nodeBin}:/usr/local/bin:/usr/bin:/bin`, HOME: '/nonexistent', TMPDIR: cwd, LANG: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0' },
      signal, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      append(Buffer.from('\nCommand timed out after 120 seconds.'))
      child.kill('SIGKILL')
    }, 120_000)
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    child.on('error', error => append(Buffer.from(error.message)))
    child.once('close', exitCode => {
      clearTimeout(timer)
      let outputTail = output.toString('utf8')
      if (Buffer.byteLength(outputTail) > outputLimit) {
        outputTail = Buffer.from(outputTail).subarray(-outputLimit).toString('utf8').replace(/^\uFFFD+/, '')
      }
      resolve({ ok: exitCode === 0, exitCode, outputTail })
    })
  })
}
