import { spawn } from 'node:child_process';

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function command(executable: string, args: readonly string[], options: {
  cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number; input?: Uint8Array;
}): Promise<ProcessResult> {
  const { cwd, env, input } = options;
  const timer = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timer]) : timer;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, signal, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let bytes = 0;
    let failure: unknown;
    const kill = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
    };
    const capture = (target: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 1024 * 1024) target.push(chunk);
      else {
        failure ??= new Error(`${executable} exceeded its output limit`);
        kill();
      }
    };
    child.stdout.on('data', capture(stdout));
    child.stderr.on('data', capture(stderr));
    child.stdin.on('error', () => {});
    child.once('error', error => { failure ??= error; });
    signal.addEventListener('abort', kill, { once: true });
    child.once('close', code => {
      signal.removeEventListener('abort', kill);
      if (failure || signal.aborted) reject(failure ?? signal.reason);
      else resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
    });
    child.stdin.end(input);
  });
}

export function requireSuccess(result: ProcessResult, description: string): string {
  if (result.code !== 0) throw new Error(`${description}: ${result.stderr.trim().slice(-2000) || `exit ${result.code}`}`);
  return result.stdout.trim();
}
