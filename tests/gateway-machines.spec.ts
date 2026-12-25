/**
 * Machines (admin): the admin gate, the 501 when the sandbox admin key is missing, `/agents/me`, and the
 * pass-through to the Agentry Sandbox service's `/v1/admin/...`.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { resolveAdmins } from '../src/gateway/machines.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

const byHeader: Authenticator = {
  authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'root')), roles: new Set(['agentry-user' as const]) } }),
}

interface Seen { url: string; method: string; authorization: string | null; body: string }

async function start(sandboxService: { url: string; adminKey?: string } | undefined, upstream?: (seen: Seen) => Response) {
  const seen: Seen[] = []
  const adminFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const entry = { url: String(url), method: init?.method ?? 'GET', authorization: new Headers(init?.headers).get('authorization'), body: init?.body === undefined ? '' : Buffer.from(init.body as Buffer).toString('utf8') }
    seen.push(entry)
    return upstream?.(entry) ?? new Response('{}', { status: 200 })
  }) as typeof fetch
  const api = new AgentsGateway({ logger: { warn() {}, info() {}, error() {}, debug() {} } } as unknown as Context, byHeader, '/v1', new MemoryStore(), new SessionRegistry(), {
    ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-machines-spec')), new FakeSessionQuery()),
    admins: ['root'],
    ...(sandboxService === undefined ? {} : { sandboxService }),
    adminFetch,
  })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/agents`
  const call = (path: string, init: RequestInit & { owner?: string } = {}) => fetch(`${base}${path}`, { ...init, headers: { 'x-owner': init.owner ?? 'root', ...(init.body ? { 'content-type': 'application/json' } : {}) } })
  return { call, seen }
}

const SERVICE = { url: 'http://sandbox.test', adminKey: 'adm-secret' }

describe('machines (admin)', () => {
  it('answers /agents/me for an admin and a non-admin', async () => {
    const { call } = await start(SERVICE)
    expect(await (await call('/me')).json()).toEqual({ object: 'owner', id: 'root', is_admin: true, can_manage_machines: true, can_monitor: true })
    expect(await (await call('/me', { owner: 'bob' })).json()).toEqual({ object: 'owner', id: 'bob', is_admin: false, can_manage_machines: false, can_monitor: false })
    const off = await start({ url: 'http://sandbox.test' })
    expect(await (await off.call('/me')).json()).toMatchObject({ is_admin: true, can_manage_machines: false })
  })

  it('refuses a non-admin with 403 admin_only and never calls the service', async () => {
    const { call, seen } = await start(SERVICE)
    const res = await call('/admin/machines', { owner: 'bob' })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ error: { code: 'admin_only' } })
    expect(seen).toEqual([])
  })

  it('answers 501 machines_not_configured without the admin key or the service url', async () => {
    for (const service of [undefined, { url: 'http://sandbox.test' }]) {
      const { call } = await start(service)
      const res = await call('/admin/machines')
      expect(res.status).toBe(501)
      expect(await res.json()).toMatchObject({ error: { code: 'machines_not_configured' } })
    }
  })

  it('forwards to /v1/admin with the admin bearer and passes status and body through', async () => {
    const { call, seen } = await start(SERVICE, (s) => s.method === 'POST' && s.url.endsWith('/places')
      ? new Response(JSON.stringify({ id: 'p1', name: 'studio' }), { status: 201 })
      : new Response(JSON.stringify({ error: { code: 'place_in_use', message: 'sandboxes still run there' } }), { status: 409 }))
    const created = await call('/admin/machines', { method: 'POST', body: JSON.stringify({ name: 'studio', secrets: { private_key: 'KEY' } }) })
    expect(created.status).toBe(201)
    expect(await created.json()).toEqual({ id: 'p1', name: 'studio' })
    expect(seen[0]).toEqual({ url: 'http://sandbox.test/v1/admin/places', method: 'POST', authorization: 'Bearer adm-secret', body: JSON.stringify({ name: 'studio', secrets: { private_key: 'KEY' } }) })
    const removed = await call('/admin/machines/p%201', { method: 'DELETE' })
    expect(removed.status).toBe(409)
    expect(await removed.json()).toMatchObject({ error: { code: 'place_in_use', message: 'sandboxes still run there' } })
    expect(seen[1]).toMatchObject({ url: 'http://sandbox.test/v1/admin/places/p%201', method: 'DELETE' })
    await call('/admin/machines/test', { method: 'POST', body: '{}' })
    await call('/admin/sandbox-limits')
    await call('/admin/sandbox-overview')
    await call('/admin/desktop-settings', { method: 'PUT', body: JSON.stringify({ allowed_browsers: ['chrome'] }) })
    expect(seen.slice(2).map(s => s.url)).toEqual(['http://sandbox.test/v1/admin/places/test', 'http://sandbox.test/v1/admin/limits', 'http://sandbox.test/v1/admin/overview', 'http://sandbox.test/v1/admin/desktop'])
  })
})

describe('resolveAdmins', () => {
  it('prefers config, then the env var, then the dev key owner in development', () => {
    expect(resolveAdmins({ mode: 'development', admins: ['a'], devKey: { owner: 'dev' } }, { AGENTRY_ADMIN_OWNERS: 'x' })).toEqual(['a'])
    expect(resolveAdmins({ mode: 'development', devKey: { owner: 'dev' } }, { AGENTRY_ADMIN_OWNERS: 'x, y' })).toEqual(['x', 'y'])
    expect(resolveAdmins({ mode: 'development', devKey: { owner: 'dev' } }, {})).toEqual(['dev'])
    expect(resolveAdmins({ mode: 'apiKeys' }, {})).toEqual([])
  })
})
