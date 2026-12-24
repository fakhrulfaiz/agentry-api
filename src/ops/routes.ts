/** `/agents/storage` for each owner and `/agents/monitoring` for admins. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import type { Route } from '../gateway/types.ts'
import { json, readBody, writeRequestError } from '../http.ts'
import { LOG_LEVELS, type LogLevel } from './logs.ts'
import type { Operations } from './service.ts'
import { daysOf } from './storage.ts'

export function operationsRoutes(ops: () => Operations, isAdmin: (owner: OwnerId) => boolean): Route[] {
  type Work = (context: { req: IncomingMessage; res: ServerResponse; url: URL; owner: OwnerId }) => Promise<unknown>
  /** Answers what `work` returns; a problem the person can put right is a sentence. */
  const route = (method: Route['method'], pattern: string, work: Work, admin = false): Route => ({
    method, pattern,
    handler: async (req, res, url, _params, p) => {
      if (admin && !isAdmin(p.owner)) return json(res, 403, { error: { type: 'permission_error', code: 'forbidden', message: 'Only an admin can see this' } })
      let answer: unknown
      try {
        answer = await work({ req, res, url, owner: p.owner })
      } catch (error: unknown) {
        if (error instanceof AgentsApiRequestError) return writeRequestError(res, error)
        throw error
      }
      if (answer !== undefined) json(res, 200, answer)
    },
  })
  const monitoring = (method: Route['method'], pattern: string, work: Work): Route => route(method, `/agents/monitoring${pattern}`, work, true)

  return [
    route('GET', '/agents/storage', async ({ url, owner }) => ({
      object: 'storage', ...await ops().storage.use(owner, url.searchParams.get('fresh') === '1'), server: isAdmin(owner) ? await ops().server() : null,
    })),
    route('POST', '/agents/storage/clear', async ({ req, owner }) => {
      if ((await readBody(req))['what'] !== 'leftovers') throw new AgentsApiRequestError('"what" must be "leftovers"', 400, 'invalid_value')
      return ops().storage.clearLeftovers(owner)
    }),
    route('GET', '/agents/storage/auto-delete', async ({ url, owner }) => {
      const query = url.searchParams
      const asked = query.has('chat_days') || query.has('run_days')
      return ops().storage.autoDelete(owner, asked ? { chat_days: daysOf(query.get('chat_days'), 'chat_days'), run_days: daysOf(query.get('run_days'), 'run_days') } : undefined)
    }),
    route('PUT', '/agents/storage/auto-delete', async ({ req, owner }) => {
      await ops().storage.setAutoDelete(owner, await readBody(req))
      return ops().storage.autoDelete(owner)
    }),

    monitoring('GET', '/health', () => ops().health()),
    monitoring('GET', '/logs', ({ url }) => {
      const query = url.searchParams
      const level = (query.get('level') ?? 'debug') as LogLevel
      if (!LOG_LEVELS.includes(level)) throw new AgentsApiRequestError(`"level" must be one of ${LOG_LEVELS.join(', ')}`, 400, 'invalid_value')
      const limit = Number(query.get('limit') ?? 100)
      const before = query.get('before')
      return ops().logs.read({ level, q: (query.get('q') ?? '').slice(0, 200), limit: Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100, ...(before === null ? {} : { before }) })
    }),
    monitoring('GET', '/logs/download', async ({ res }) => {
      const logs = ops().logs
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Content-Disposition': `attachment; filename="agentry-logs-${new Date().toISOString().slice(0, 10)}.jsonl"`, 'Cache-Control': 'no-store' })
      // A person who closes the download early is no error.
      await pipeline(Readable.from(logs.download()), res).catch((error: unknown) => { if (!res.destroyed) throw error })
      return undefined
    }),
    monitoring('GET', '/logs/settings', () => ops().logSettings()),
    monitoring('PUT', '/logs/settings', async ({ req }) => {
      await ops().setLogSettings(await readBody(req))
      return ops().logSettings()
    }),
    monitoring('DELETE', '/logs', async () => ({ freed_bytes: await ops().logs.clear() })),
    monitoring('GET', '/tracing', () => ops().tracing()),
    monitoring('PUT', '/tracing', async ({ req }) => {
      await ops().setTracing(await readBody(req))
      return ops().tracing()
    }),
    monitoring('POST', '/tracing/test', async ({ req }) => ops().testTracing(await readBody(req))),
    monitoring('GET', '/metrics', () => Promise.resolve(ops().metricsState())),
    monitoring('POST', '/metrics', async ({ req }) => ops().setMetrics(await readBody(req))),
  ]
}
