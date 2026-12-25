/**
 * Machines (admin): `GET /agents/me` and `/agents/admin/...`, which forward to the Agentry Sandbox service's
 * `/v1/admin/...` with its admin key. Request bodies carry SSH private keys and E2B keys, so they are streamed
 * through and never logged, and the admin key never appears in an answer.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { json } from '../http.ts'

/**
 * Owners that are admins: `auth.admins`, then `AGENTRY_ADMIN_OWNERS`; unset, the dev key's owner in `development` mode.
 * @param auth - resolved `auth` block (only the fields read here).
 * @param env - process environment, injectable in tests.
 * @returns the admin owner ids.
 */
export function resolveAdmins(
  auth: { mode?: string; admins?: readonly string[] | null; devKey?: { owner: string } | null } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const clean = (list: readonly string[]): string[] => list.map(item => item.trim()).filter(item => item !== '')
  const configured = clean(auth?.admins ?? [])
  if (configured.length > 0) return configured
  const fromEnv = clean((env['AGENTRY_ADMIN_OWNERS'] ?? '').split(','))
  if (fromEnv.length > 0) return fromEnv
  return auth?.mode === 'development' && auth.devKey != null ? [auth.devKey.owner] : []
}

/** What the routes need from the gateway's options. */
export interface MachinesOptions {
  admins: readonly string[]
  sandboxService: { url: string; adminKey?: string } | undefined
  fetch: typeof fetch
  /** Whether the owner sees `/agents/monitoring`. */
  canMonitor: (owner: OwnerId) => boolean
}


function failure(res: ServerResponse, status: number, type: string, code: string, message: string): void {
  json(res, status, { error: { type, code, message } })
}

/** Machine-management routes for admins. */
export class MachineRoutes {
  constructor(private readonly options: MachinesOptions) {}

  private isAdmin(owner: OwnerId): boolean {
    return this.options.admins.includes(owner)
  }

  private get configured(): { url: string; adminKey: string } | undefined {
    const service = this.options.sandboxService
    return service?.adminKey === undefined ? undefined : { url: service.url, adminKey: service.adminKey }
  }

  /** `GET /agents/me`. */
  me(res: ServerResponse, owner: OwnerId): void {
    const isAdmin = this.isAdmin(owner)
    json(res, 200, { object: 'owner', id: owner, is_admin: isAdmin, can_manage_machines: isAdmin && this.configured !== undefined, can_monitor: this.options.canMonitor(owner) })
  }

  /**
   * `GET /agents/desktop-options`: the browsers the admin allows on desktops (`allowed_browsers`, a subset of chrome, edge,
   * brave, firefox; Chromium is always allowed), for any owner (only this list is read from the service's admin setting).
   * Empty when the service is not configured or cannot be reached.
   */
  async desktopOptions(res: ServerResponse): Promise<void> {
    json(res, 200, { object: 'desktop_options', allowed_browsers: await this.fetchAllowedBrowsers() })
  }

  /** The admin's allowed browsers; empty when the service is not configured or cannot be reached. */
  private async fetchAllowedBrowsers(): Promise<string[]> {
    const service = this.configured
    if (service === undefined) return []
    try {
      const upstream = await this.options.fetch(`${service.url}/v1/admin/desktop`, { headers: { authorization: `Bearer ${service.adminKey}` }, signal: AbortSignal.timeout(10_000) })
      if (!upstream.ok) return []
      const list = ((await upstream.json()) as { allowed_browsers?: unknown }).allowed_browsers
      return Array.isArray(list) ? list.filter((b): b is string => typeof b === 'string') : []
    } catch {
      return []
    }
  }

  #browsersCache: { at: number; list: string[] } | undefined

  /** {@link fetchAllowedBrowsers}, remembered for a minute (15 s when it came back empty) so session starts do not each call the service. */
  async allowedBrowsers(): Promise<string[]> {
    const cached = this.#browsersCache
    if (cached !== undefined && Date.now() - cached.at < (cached.list.length > 0 ? 60_000 : 15_000)) return cached.list
    const list = await this.fetchAllowedBrowsers()
    this.#browsersCache = { at: Date.now(), list }
    return list
  }

  /**
   * Forward one admin call.
   * @param upstreamPath - path under the service, such as `/v1/admin/places/abc`.
   */
  async forward(req: IncomingMessage, res: ServerResponse, owner: OwnerId, upstreamPath: string): Promise<void> {
    if (!this.isAdmin(owner)) {
      failure(res, 403, 'permission_error', 'admin_only', 'Only an admin can manage machines')
      return
    }
    const service = this.configured
    if (service === undefined) {
      failure(res, 501, 'server_error', 'machines_not_configured', 'Machine management is off: set AGENTRY_SANDBOX_URL, AGENTRY_SANDBOX_KEY and AGENTRY_SANDBOX_ADMIN_KEY')
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const chunks: Buffer[] = []
    if (method !== 'GET' && method !== 'DELETE') for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks)
    let upstream: Response
    try {
      upstream = await this.options.fetch(`${service.url}${upstreamPath}`, {
        method,
        headers: { authorization: `Bearer ${service.adminKey}`, ...(body.length > 0 ? { 'content-type': 'application/json' } : {}) },
        ...(body.length > 0 ? { body } : {}),
        signal: AbortSignal.timeout(60_000),
      })
    } catch {
      failure(res, 502, 'server_error', 'sandbox_unreachable', 'The sandbox service could not be reached')
      return
    }
    const text = await upstream.text()
    let parsed: unknown
    try {
      parsed = text === '' ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (upstream.ok) {
      if (parsed === undefined) res.writeHead(upstream.status).end()
      else json(res, upstream.status, parsed)
      return
    }
    const inner = (parsed as { error?: { code?: unknown; message?: unknown } } | undefined)?.error
    const code = typeof inner?.code === 'string' ? inner.code : upstream.status === 401 ? 'sandbox_admin_rejected' : 'sandbox_error'
    const message = typeof inner?.message === 'string' ? inner.message : `The sandbox service answered ${String(upstream.status)}`
    // A rejected admin key is this server's misconfiguration, not the caller's credential problem.
    const status = upstream.status === 401 ? 502 : upstream.status
    failure(res, status, status >= 500 ? 'server_error' : 'invalid_request_error', code, message)
  }
}
