import { request } from 'node:http'
import { z } from 'zod'
import { FleetRoutes, HubProblem, operation, type OperationContext } from '../hub/server.js'

const candidate = z.strictObject({ candidateSha: z.string().regex(/^[a-f0-9]{40}$/) })
const job = z.strictObject({ jobId: z.string().uuid() })
const judges = ['lead', 'worker'] as const

export function registerEvaluation(routes: FleetRoutes, socketPath: string, baseCommitSha: string): void {
  const recorded = new Set<string>()

  function call(operation: string, input: object, { caller, signal }: OperationContext): Promise<Record<string, unknown>> {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const body = JSON.stringify({ caller, baseCommitSha, ...input })
      const req = request({
        socketPath, method: 'POST', path: '/' + operation,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      }, response => {
        const chunks: Buffer[] = []
        let bytes = 0
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 64 * 1024) response.destroy(new Error('Evaluation response exceeded its limit'))
          else chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (response.statusCode !== 200 || !data || typeof data !== 'object') {
              throw new HubProblem(400, 'EVALUATION_REJECTED', data?.message ?? 'The evaluator rejected the request')
            }
            resolve(data)
          } catch (error) { reject(error) }
        })
      })
      req.on('error', error => reject(new HubProblem(502, 'EVALUATION_UNAVAILABLE', error.message)))
      req.end(body)
    }).catch(error => {
      if (error instanceof HubProblem) throw error
      throw new HubProblem(502, 'EVALUATION_UNAVAILABLE', 'The trusted evaluator did not return a valid response')
    })
  }

  routes.register('evaluation', {
    description: 'Request a trusted check of a pushed candidate, read its result, or select the final submission.',
    operations: {
      info: operation('Read the active benchmark deadline, evaluator budget and admission state.',
        z.strictObject({}), judges, (input, context) => call('info', input, context), judges),
      submit: operation('Submit a pushed commit SHA for development scoring. Returns a job ID; use status after waiting.',
        candidate, judges, async (input, context) => {
          const result = await call('submit', input, context)
          routes.publish('evaluation-request', { actorId: context.caller.actorId, ...input, ...result })
          return result
        }, judges),
      status: operation('Read a job state and its evaluator feedback by jobId.', job, judges, async (input, context) => {
        const result = await call('status', input, context)
        if ((result.state === 'completed' || result.state === 'error') && !recorded.has(input.jobId)) {
          recorded.add(input.jobId)
          routes.publish('evaluation-result', { ...input, ...result })
        }
        return result
      }, judges),
      select: operation('Lock the exact pushed commit SHA for final submission and end the work window after your summary.',
        candidate, ['lead'], async (input, context) => {
          const result = await call('select', input, context)
          routes.publish('evaluation-selection', { actorId: context.caller.actorId, ...input })
          return result
        }, ['lead']),
    },
  })
}
