/** `/agents/moves`: a person's bots go from their computer to this server. `out` is the computer's side, the rest the server's. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Principal } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { json, readBody, routeParam, writeRequestError } from '../http.ts'
import type { Route } from '../gateway/types.ts'
import type { MoveIn, MoveRecord } from './in.ts'
import type { MoveOut } from './out.ts'
import type { Manifest } from './records.ts'

/** Small enough for the limits of common proxies. */
export const LARGEST_PART = 2 * 1024 * 1024

const wire = ({ owner: _owner, presence: _presence, schedules: _schedules, ...record }: MoveRecord) => record

async function raw(req: IncomingMessage): Promise<Buffer> {
  const pieces: Buffer[] = []
  let size = 0
  for await (const piece of req) {
    size += (piece as Buffer).length
    if (size > LARGEST_PART) throw new AgentsApiRequestError('The part is too large', 413, 'part_too_large')
    pieces.push(piece as Buffer)
  }
  return Buffer.concat(pieces)
}

export function moveRoutes(out: () => MoveOut | undefined, into: () => MoveIn | undefined): Route[] {
  const route = (method: string, pattern: string, work: (req: IncomingMessage, res: ServerResponse, params: Record<string, string>, p: Principal) => Promise<unknown>): Route => ({
    method, pattern,
    handler: async (req, res, _url, params, p) => {
      try {
        const answer = await work(req, res, params, p)
        if (answer !== undefined) json(res, 200, answer)
      } catch (error: unknown) {
        if (!(error instanceof AgentsApiRequestError) || res.headersSent) throw error
        writeRequestError(res, error)
      }
    },
  })
  const has = <T>(one: T | undefined): T => { if (one === undefined) throw new AgentsApiRequestError('Bots cannot be moved here', 501, 'move_unavailable'); return one }
  const id = (params: Record<string, string>): string => routeParam(params, 'move_id')
  return [
    route('GET', '/agents/moves/out', async (_req, _res, _params, p) => has(out()).preview(p.owner)),
    route('POST', '/agents/moves/out', async (req, _res, _params, p) => {
      const body = await readBody(req)
      if (typeof body['id'] !== 'string' || typeof body['to'] !== 'string') throw new AgentsApiRequestError('Fields "id" and "to" are required', 400, 'bad_request')
      return has(out()).begin(p.owner, body['id'], body['to'])
    }),
    route('GET', '/agents/moves/out/:move_id/records', async (_req, res, params, p) => {
      const lines = has(out()).read(p.owner, id(params))
      // The first record tells whether the move is still on.
      let next = await lines.next()
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
      const closed = new Promise<void>((resolve) => { res.once('close', resolve) })
      try {
        while (next.done !== true && !res.destroyed) {
          if (!res.write(`${JSON.stringify(next.value)}\n`)) await Promise.race([new Promise((resolve) => { res.once('drain', resolve) }), closed])
          next = await lines.next()
        }
        res.end()
      } catch (error: unknown) {
        res.destroy(error instanceof Error ? error : undefined)
      } finally { await lines.return(undefined) }
      return undefined
    }),
    route('POST', '/agents/moves/out/:move_id/done', async (_req, _res, params, p) => { await has(out()).done(p.owner, id(params)); return { ok: true } }),
    route('DELETE', '/agents/moves/out', async (_req, _res, _params, p) => { await has(out()).goOn(p.owner); return { ok: true } }),
    route('GET', '/agents/moves', async (_req, _res, _params, p) => ({ object: 'list', data: has(into()).list(p.owner).map(wire) })),
    route('POST', '/agents/moves', async (req, _res, _params, p) => { const body = await readBody(req); return wire(await has(into()).begin(p.owner, String(body['id']), body as unknown as Manifest)) }),
    route('PUT', '/agents/moves/:move_id/parts/:number', async (req, _res, params, p) => has(into()).part(p.owner, id(params), Number(routeParam(params, 'number')), await raw(req))),
    route('POST', '/agents/moves/:move_id/finish', async (_req, _res, params, p) => wire(await has(into()).finish(p.owner, id(params)))),
    route('POST', '/agents/moves/:move_id/start', async (_req, _res, params, p) => wire(await has(into()).start(p.owner, id(params)))),
    route('POST', '/agents/moves/:move_id/stop', async (_req, _res, params, p) => wire(await has(into()).stop(p.owner, id(params)))),
    route('DELETE', '/agents/moves/:move_id', async (_req, _res, params, p) => { await has(into()).remove(p.owner, id(params)); return { ok: true } }),
  ]
}
