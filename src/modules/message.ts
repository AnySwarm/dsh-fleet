import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { HubProblem, operation, type CallerIdentity, type FleetRoutes } from '../hub/server.js'

export type MessageKind = 'chat' | 'blocker' | 'decision'

export interface FleetMessage {
  readonly seq: number
  readonly from: string
  readonly to: string
  readonly kind: MessageKind
  readonly text: string
  readonly createdAt: string
}

export class MessageModule {
  constructor(
    private readonly state: DatabaseSync,
    private readonly routes: FleetRoutes,
    private readonly active: (id: string) => boolean,
    private readonly deliver: (message: FleetMessage) => Promise<void>,
  ) {
    state.exec(`
      CREATE TABLE IF NOT EXISTS _fleet_messages (
        seq INTEGER PRIMARY KEY,
        "from" TEXT NOT NULL,
        "to" TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        createdAt TEXT NOT NULL
      ) STRICT
    `)
    routes.register('message', {
      description: 'Send immediate messages to the Lead or Workers and recover chat history.',
      operations: {
        send: operation('Send a message and deliver it immediately to its recipient.', z.strictObject({
          to: z.string().min(1).max(96), text: z.string().min(1).max(12_000),
          kind: z.enum(['chat', 'blocker', 'decision']).default('chat'),
        }), ['lead', 'worker'], ({ to, text, kind }, { caller }) => {
          if (to !== 'lead' && to !== 'all' && !this.active(to)) {
            throw new HubProblem(404, 'WORKER_UNAVAILABLE', 'The message recipient is unavailable')
          }
          return this.send(caller.actorId, to, text, kind)
        }),
        history: operation('Read messages visible to your Fleet Session in sequence order.', z.strictObject({
          sinceSeq: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).default(50),
        }), ['lead', 'worker'], ({ sinceSeq, limit }, { caller }) => this.history(caller, sinceSeq, limit)),
      },
    })
  }

  async send(from: string, to: string, text: string, kind: MessageKind): Promise<FleetMessage> {
    const createdAt = new Date().toISOString()
    const params = [from, to, kind, text, createdAt] as const
    const result = this.state.prepare('INSERT INTO _fleet_messages ("from", "to", kind, text, createdAt) VALUES (?, ?, ?, ?, ?)').run(...params)
    const message = { seq: Number(result.lastInsertRowid), from, to, kind, text, createdAt }
    this.routes.publish('message', message, to === 'all' ? undefined : [from, to])
    await this.deliver(message)
    return message
  }

  private history(caller: CallerIdentity, after: number, limit: number): FleetMessage[] {
    const all = 'SELECT * FROM _fleet_messages WHERE seq > ?'
    const order = ' ORDER BY seq LIMIT ?'
    return (caller.role === 'lead'
      ? this.state.prepare(all + order).all(after, limit)
      : this.state.prepare(all + ` AND ("to" = 'all' OR "to" = ? OR "from" = ?)` + order)
        .all(after, caller.actorId, caller.actorId, limit)) as unknown as FleetMessage[]
  }
}
