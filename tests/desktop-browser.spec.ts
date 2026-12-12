/** A desktop's own browser choice (POST /agents/environments/{id}) and the read-only `GET /agents/desktop-options`. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SandboxRegistry } from '../src/sandbox/registry.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { openAuthenticator } from './open-auth.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close() } })

async function start(allowed: string[] | 'down') {
  const store = new MemoryStore()
  await store.ensureOwner(ownerId('test'))
  const sandboxMeta = { sandbox_id: 'sbx_1', image: 'ghcr.io/fakhrulfaiz/agentry-sandbox-desktop:1' }
  await store.environments.create(ownerId('test'), { id: 'env_desktop', object: 'environment', status: 'connected', provider: 'sandbox', provider_metadata: sandboxMeta, created_at: 1 })
  await store.environments.create(ownerId('test'), { id: 'env_plain', object: 'environment', status: 'connected', provider: 'sandbox', provider_metadata: { sandbox_id: 'sbx_2' }, created_at: 1 })
  const desktopBrowser = vi.fn(async () => ({}))
  const registry = new SandboxRegistry('local')
  registry.register(createLocalProvider(join(tmpdir(), 'agentry-desktop-browser-spec')))
  registry.register({ kind: 'sandbox', describe: async () => undefined, api: () => ({ desktopBrowser }) } as never)
  const adminFetch = (async () => {
    if (allowed === 'down') throw new Error('down')
    return new Response(JSON.stringify({ allowed_browsers: allowed }), { status: 200 })
  }) as typeof fetch
  const ctx = { logger: { warn: vi.fn(), info: vi.fn() }, get: () => undefined } as unknown as Context
  const api = new AgentsGateway(ctx, openAuthenticator, '/v1', store, new SessionRegistry(), { ...testGatewayOptions(registry, new FakeSessionQuery()), sandboxService: { url: 'http://sandbox.test', adminKey: 'k' }, adminFetch })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/agents`
  return { base, desktopBrowser }
}

const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('desktop browser', () => {
  it('tells every owner which browsers are allowed, and nothing else; none when the service is down', async () => {
    expect(await (await fetch(`${(await start(['chrome', 'firefox'])).base}/desktop-options`)).json()).toEqual({ object: 'desktop_options', allowed_browsers: ['chrome', 'firefox'] })
    expect(await (await fetch(`${(await start([])).base}/desktop-options`)).json()).toMatchObject({ allowed_browsers: [] })
    expect(await (await fetch(`${(await start('down')).base}/desktop-options`)).json()).toMatchObject({ allowed_browsers: [] })
  })

  it('sets a desktop\'s browser and Firefox through the sandbox service and remembers them in its metadata', async () => {
    const { base, desktopBrowser } = await start(['edge'])
    const edge = await post(`${base}/environments/env_desktop`, { desktop_browser: 'edge', desktop_firefox: true })
    expect(edge.status).toBe(200)
    expect(desktopBrowser).toHaveBeenCalledWith('sbx_1', { browser: 'edge', firefox: true })
    expect(await edge.json()).toMatchObject({ provider_metadata: { desktop_browser: 'edge', desktop_firefox: '1' } })
    const back = await (await post(`${base}/environments/env_desktop`, { desktop_browser: 'chromium', desktop_firefox: false })).json() as { provider_metadata: Record<string, string> }
    expect(back.provider_metadata['desktop_browser']).toBeUndefined()
    expect(back.provider_metadata['desktop_firefox']).toBeUndefined()
    expect(desktopBrowser).toHaveBeenLastCalledWith('sbx_1', { browser: 'chromium', firefox: false })
  })

  it('refuses a bad browser, a non-desktop and an empty update', async () => {
    const { base, desktopBrowser } = await start([])
    expect((await post(`${base}/environments/env_desktop`, { desktop_browser: 'firefox' })).status).toBe(400)
    expect((await post(`${base}/environments/env_plain`, { desktop_browser: 'chrome' })).status).toBe(400)
    expect((await post(`${base}/environments/env_desktop`, {})).status).toBe(400)
    expect(desktopBrowser).not.toHaveBeenCalled()
  })
})

describe('desktop template choice', () => {
  it('folds the browser and Firefox into a template\'s env without touching its other variables, and reads them back', async () => {
    const { base } = await start([])
    const made = await (await post(`${base}/environments/templates`, { name: 'Desk', env: { TZ: 'UTC' }, desktop_browser: 'brave', desktop_firefox: true })).json() as { id: string; desktop_browser?: string; desktop_firefox?: boolean; env?: unknown }
    expect(made).toMatchObject({ desktop_browser: 'brave', desktop_firefox: true })
    expect(made.env).toBeUndefined()
    const edited = await (await post(`${base}/environments/templates/${made.id}`, { desktop_browser: 'chromium' })).json() as { desktop_browser?: string; desktop_firefox?: boolean }
    expect(edited.desktop_browser).toBeUndefined()
    expect(edited.desktop_firefox).toBe(true)
    expect((await post(`${base}/environments/templates`, { name: 'x', desktop_browser: 'firefox' })).status).toBe(400)
  })
})
