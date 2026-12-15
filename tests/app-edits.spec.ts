/**
 * Hand edits of an app: `PUT /v1/agents/sessions/{id}/apps/{app_id}`, the listing, and `show_app` / `read_app`.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { createSessionHistory } from '../src/history/session-history.ts'
import { mountShowApp, SHOW_APP_HTML_MAX } from '../src/mount-show-app.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, logEvent, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-app-edits-spec'))
const servers: Server[] = []

const ownerHeader: Authenticator = {
  authenticate: req => Promise.resolve({
    ok: true as const,
    principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) },
  }),
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })))
})

async function start() {
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const store = new MemoryStore()
  const query = new FakeSessionQuery()
  for (const owner of ['alice', 'bob']) await store.ensureOwner(ownerId(owner))
  const at = new Date()
  await store.sessions.insert({ id: 's1', ownerId: ownerId('alice'), agentId: null, environmentId: null, projectId: null, status: 'idle', lastError: null, model: 'm', reasoningEffort: null, createdAt: at, updatedAt: at, dshSessionId: 's1', body: null })
  let seq = 0
  const show = (callId: string, args: object, result: object, time: number) => {
    query.append('s1', logEvent('tool/call', { callId, name: 'show_app', arguments: JSON.stringify(args) }, ++seq, time))
    query.append('s1', logEvent('tool/result', { message: { source: { kind: 'tool', callId }, content: [{ toolCallId: callId, content: [{ type: 'text', text: JSON.stringify(result) }], isError: false }] } }, ++seq, time))
  }
  show('c1', { title: 'Deck', kind: 'slides', html: '<p>one</p>' }, { app_id: 'app_a', title: 'Deck', kind: 'slides' }, 10_000)
  const api = new AgentsGateway(ctx, ownerHeader, '/v1', store, new SessionRegistry(), testGatewayOptions(environments, query))
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (owner: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}/v1${path}`, { method, headers: { 'x-owner': owner }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  return { call, store, query, show, history: createSessionHistory(query) }
}

describe('app edits', () => {
  it('saves an edit as the newest version and lists it as edited', async () => {
    const t = await start()
    const saved = await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>1 &lt; 2 &amp; <b>x</b></p>', base_updated_at: 10 })
    expect(saved).toMatchObject({ status: 200, body: { app_id: 'app_a', kind: 'slides', edited: true, versions: 2, html: '<p>1 &lt; 2 &amp; <b>x</b></p>' } })
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data).toEqual([saved.body])
  })

  it('answers 409 app_changed when the agent showed the app again meanwhile, and keeps nothing', async () => {
    const t = await start()
    t.show('c2', { title: 'Deck 2', app_id: 'app_a', html: '<p>two</p>' }, { app_id: 'app_a', title: 'Deck 2', kind: 'slides' }, 20_000)
    const stale = await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>mine</p>', base_updated_at: 10 })
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'app_changed' } } })
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data[0]).toMatchObject({ html: '<p>two</p>', edited: false, updated_at: 20 })
    // A second save on top of the first one needs the first one's updated_at.
    expect((await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>mine</p>', base_updated_at: 20 })).status).toBe(200)
  })

  it('is 404 for another owner, an unknown app and a missing session, 413 when too large', async () => {
    const t = await start()
    const put = (owner: string, session: string, app: string, html = '<p>x</p>') => t.call(owner, 'PUT', `/agents/sessions/${session}/apps/${app}`, { html, base_updated_at: 10 })
    expect((await put('bob', 's1', 'app_a')).status).toBe(404)
    expect(await put('alice', 's1', 'app_nope')).toMatchObject({ status: 404, body: { error: { code: 'app_not_found' } } })
    expect((await put('alice', 'nope', 'app_a')).status).toBe(404)
    expect(await put('alice', 's1', 'app_a', 'a'.repeat(SHOW_APP_HTML_MAX + 1))).toMatchObject({ status: 413, body: { error: { code: 'app_too_large' } } })
  })
})

describe('show_app and read_app after an edit', () => {
  function tools(t: Awaited<ReturnType<typeof start>>) {
    const registered = new Map<string, (args: unknown) => Promise<any>>()
    mountShowApp({ tools: { register: (d: { name: string; execute: (a: unknown) => Promise<unknown> }) => { registered.set(d.name, d.execute) } } } as unknown as Context, {
      store: t.store, owner: ownerId('alice'), sessionId: 's1', apps: id => t.history.apps(id),
    })
    return { show: registered.get('show_app')!, read: registered.get('read_app')! }
  }

  it('refuses to replace an app with an unread edit, naming read_app, then allows it once read', async () => {
    const t = await start()
    await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>edited</p>', base_updated_at: 10 })
    const { show, read } = tools(t)
    await expect(show({ title: 'Deck', app_id: 'app_a', html: '<p>new</p>' })).rejects.toThrow(/Call read_app first/u)
    expect(await read({ app_id: 'app_a' })).toEqual({ app_id: 'app_a', title: 'Deck', kind: 'slides', html: '<p>edited</p>' })
    expect(await show({ title: 'Deck', app_id: 'app_a', html: '<p>new</p>' })).toMatchObject({ app_id: 'app_a', kind: 'slides' })
    // A new app, and an app nobody edited, never need a read.
    expect(await show({ title: 'Other', html: '<p/>' })).toMatchObject({ title: 'Other' })
  })

  it('does not ask again once the agent has shown a version after the edit', async () => {
    const t = await start()
    await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>edited</p>', base_updated_at: 10 })
    t.show('c2', { title: 'Deck', app_id: 'app_a', html: '<p>built on it</p>' }, { app_id: 'app_a', title: 'Deck', kind: 'slides' }, Date.now() + 5000)
    expect(await tools(t).show({ title: 'Deck', app_id: 'app_a', html: '<p>again</p>' })).toMatchObject({ app_id: 'app_a' })
  })
})
