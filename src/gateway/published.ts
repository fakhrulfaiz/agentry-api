/** `/agents/published` (the owner's published sites) and the public `/p/<slug>/...` files of Agentry-link sites. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { json, notFound, readBody } from '../http.ts'
import { PublishError } from '../publish/files.ts'
import type { PublishService } from '../publish/service.ts'

export class PublishedRoutes {
  constructor(private readonly service: PublishService) {}

  async list(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { object: 'list', data: (await this.service.list(owner)).map(row => this.service.wire(row)) })
  }

  async destinations(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { object: 'list', data: (await this.service.destinations(owner)).map(id => ({ id, ready: true })) })
  }

  async remove(res: ServerResponse, owner: OwnerId, id: string): Promise<void> {
    try {
      if (!(await this.service.remove(owner, id))) { notFound(res, `Published site "${id}" not found`); return }
    } catch (error: unknown) {
      if (error instanceof PublishError) { json(res, 502, { error: { type: 'server_error', message: error.message, code: 'unpublish_failed' } }); return }
      throw error
    }
    json(res, 200, { id, object: 'agent.published.deleted', deleted: true })
  }

  /** Its own domain: `GET` looks again, `PUT { domain }` chooses one, `null` takes it away. */
  async domain(req: IncomingMessage, res: ServerResponse, owner: OwnerId, id: string): Promise<void> {
    try {
      let found: Awaited<ReturnType<PublishService['domain']>>
      if (req.method === 'PUT') {
        const body = await readBody(req)
        if (body.domain !== null && typeof body.domain !== 'string') throw new PublishError('Send domain as a text, or null to take it away.')
        found = await this.service.setDomain(owner, id, body.domain)
      } else found = await this.service.domain(owner, id)
      if (found === undefined) { notFound(res, `Published site "${id}" not found`); return }
      json(res, 200, { object: 'agent.published.domain', site_id: id, ...(found ?? { domain: null, state: null, records: [], reason: null }) })
    } catch (error: unknown) {
      if (error instanceof PublishError) { json(res, 422, { error: { type: 'invalid_request_error', message: error.message, code: 'domain_failed' } }); return }
      throw error
    }
  }

  /** Static files only: GET and HEAD, a locked CSP, nothing that sets a cookie. */
  async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const headers = { 'Content-Security-Policy': 'sandbox allow-scripts', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { ...headers, Allow: 'GET, HEAD' }); res.end(); return }
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    let found: Awaited<ReturnType<PublishService['serve']>>
    try { found = await this.service.serve(path) } catch { found = undefined }
    if (found === undefined) { res.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return }
    if ('redirect' in found) { res.writeHead(308, { ...headers, Location: found.redirect }); res.end(); return }
    res.writeHead(200, { ...headers, 'Content-Type': found.type, 'Content-Length': String(found.body.length) })
    res.end(req.method === 'HEAD' ? undefined : Buffer.from(found.body))
  }
}
