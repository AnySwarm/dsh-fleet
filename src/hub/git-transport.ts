import { spawn } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { HubProblem, type CallerIdentity } from './server.js'

export async function serveGit(
  bareRepoPath: string,
  suffix: string,
  query: string,
  caller: CallerIdentity,
  signal: AbortSignal,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (caller.role !== 'worker') throw new HubProblem(403, 'FORBIDDEN', 'Worker credential required for Git')
  if (!((request.method === 'GET' && suffix === 'info/refs' && /^service=git-(upload|receive)-pack$/.test(query))
    || (request.method === 'POST' && /^git-(upload|receive)-pack$/.test(suffix)))) {
    throw new HubProblem(404, 'NOT_FOUND', 'Unknown Git endpoint')
  }
  const backend = spawn('git', ['http-backend'], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: dirname(bareRepoPath), GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: `/team.git/${suffix}`, QUERY_STRING: query,
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers['content-type'] ?? '', CONTENT_LENGTH: request.headers['content-length'],
      HTTP_GIT_PROTOCOL: typeof request.headers['git-protocol'] === 'string' ? request.headers['git-protocol'] : undefined,
      REMOTE_USER: caller.actorId, DSH_FLEET_WORKER: caller.actorId,
    },
    stdio: ['pipe', 'pipe', 'ignore'], signal,
  })
  const finished = new Promise<Error | null>(resolve => {
    backend.once('error', resolve)
    backend.once('close', () => resolve(null))
  })
  request.pipe(backend.stdin)
  backend.stdin.on('error', () => request.unpipe(backend.stdin))
  let header = Buffer.alloc(0)
  for await (const part of backend.stdout) {
    const chunk = Buffer.from(part)
    if (!response.headersSent) {
      header = Buffer.concat([header, chunk])
      const end = header.indexOf('\r\n\r\n')
      if (end === -1) {
        if (header.length > 16_384) throw new HubProblem(502, 'GIT_FAILURE', 'Malformed Git backend header')
        continue
      }
      let status = 200
      const headers: Record<string, string> = {}
      for (const line of header.subarray(0, end).toString().split('\r\n')) {
        const field = /^([^:]+):\s*(.*)$/.exec(line)
        if (!field) continue
        const [, name, value] = field
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0])
        else headers[name] = value
      }
      response.writeHead(status, headers)
      response.write(header.subarray(end + 4))
      header = Buffer.alloc(0)
    } else if (!response.write(chunk)) {
      await new Promise<void>(resolve => {
        const finish = () => {
          response.off('drain', finish)
          response.off('close', finish)
          resolve()
        }
        response.once('drain', finish)
        response.once('close', finish)
      })
    }
  }
  const error = await finished
  signal.throwIfAborted()
  if (error || !response.headersSent) throw new HubProblem(502, 'GIT_FAILURE', 'Git backend did not return a response')
  response.end()
}
