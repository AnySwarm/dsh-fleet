import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { FleetHubService } from '../index.js'

const files = [
  ['/dsh-fleet/ui', 'index.html', 'text/html; charset=utf-8'],
  ['/dsh-fleet/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/dsh-fleet/style.css', 'style.css', 'text/css; charset=utf-8'],
] as const

function json(response: ServerResponse, data: unknown): void {
  response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
}

function getOnly(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method === 'GET') return true
  res.writeHead(405, { Allow: 'GET' }).end()
  return false
}

export async function installConsole(ctx: Context, fleetHub: FleetHubService): Promise<void> {
  const server = ctx.webServer
  const streams = new Set<ServerResponse>()
  const abort = new AbortController()
  const assets = await Promise.all(files.map(async ([path, file, type]) => ({
    path, type, content: await readFile(new URL(`../../web/${file}`, import.meta.url)),
  })))
  function owner(req: IncomingMessage, res: ServerResponse): boolean {
    const admission = ctx.connection.admit(req)
    if ('rejection' in admission) {
      res.writeHead(admission.rejection).end()
      return false
    }
    if (admission.peer.principal.kind === 'owner') return true
    res.writeHead(403).end()
    return false
  }
  ctx.effect(() => () => {
    for (const stream of streams) stream.end()
    abort.abort()
    streams.clear()
  }, 'dsh-fleet Console stream cleanup')

  for (const asset of assets) {
    ctx.effect(() => server.register({
      kind: 'exact', path: asset.path,
      handler(req, res) {
        if (!getOnly(req, res)) return
        res.writeHead(200, {
          'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        }).end(asset.content)
      },
    }), 'dsh-fleet Console assets')
  }
  ctx.effect(() => server.register({
    kind: 'prefix', path: '/dsh-fleet/api',
    async handler(req, res) {
      if (!getOnly(req, res) || !owner(req, res)) return
      const url = new URL(req.url ?? '', 'http://localhost')
      if (url.pathname === '/dsh-fleet/api/fleets') {
        json(res, fleetHub.consoleFleets())
        return
      }
      const match = /^\/dsh-fleet\/api\/fleets\/([A-Za-z0-9_-]+)\/(roster|diff|events)$/.exec(url.pathname)
      const fleet = match ? fleetHub.consoleFleet(match[1]) : undefined
      if (!fleet || !match) {
        res.writeHead(404).end()
        return
      }
      if (match[2] === 'roster') {
        json(res, await fleet.agents.list())
      } else if (match[2] === 'diff') {
        const commit = await fleet.git.head()
        const diff = await fleet.git.diff(commit)
        json(res, { commit, patch: diff.subarray(0, 256 * 1024).toString('utf8'), truncated: diff.length > 256 * 1024 })
      } else {
        const after = Number(req.headers['last-event-id'] ?? 0)
        if (!Number.isSafeInteger(after) || after < 0) {
          res.writeHead(400).end()
          return
        }
        fleet.routes.stream({ role: 'lead', actorId: 'lead', fleetId: fleet.id }, res, after, abort.signal)
        streams.add(res)
        res.once('close', () => streams.delete(res))
      }
    },
  }), 'dsh-fleet Console API')
}
