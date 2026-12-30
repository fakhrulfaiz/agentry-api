/**
 * `POST /v1/agents/sessions/{id}/apps/{app_id}/publish`: the canvas Publish button. The page comes in the request, so a chat in a
 * sandbox and a chat on this machine publish the same way; nothing is read from either workspace.
 */

import { mkdtemp, readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import type { NetlifyClient } from '../src/publish/netlify.ts'
import type { VercelClient } from '../src/publish/vercel.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, logEvent, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-publish-app-spec'))
const servers: Server[] = []
const ownerHeader: Authenticator = {
  authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) } }),
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

async function start(options: { publicUrl?: string; tokens?: boolean } = {}) {
  const calls: string[] = []
  const netlify: NetlifyClient = {
    createSite: (_t, name) => { calls.push(`netlify create ${name}`); return Promise.resolve({ id: 'site_1', url: `https://${name}.netlify.app` }) },
    deploy: (_t, id) => { calls.push(`netlify deploy ${id}`); return Promise.resolve() },
    deleteSite: () => Promise.resolve(), setDomain: () => Promise.resolve(), secure: () => Promise.resolve(true),
  }
  const vercel: VercelClient = {
    deploy: (_t, project, files) => { calls.push(`vercel deploy ${project} ${[...files.keys()].join(',')}`); return Promise.resolve(`https://${project}.vercel.app`) },
    deleteProject: () => Promise.resolve(), addDomain: () => Promise.resolve(), removeDomain: () => Promise.resolve(), domain: () => Promise.reject(new Error('not asked here')),
  }
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const store = new MemoryStore()
  const query = new FakeSessionQuery()
  for (const owner of ['alice', 'bob']) await store.ensureOwner(ownerId(owner))
  const at = new Date()
  // A local chat (no environment) and a chat that runs in a sandbox environment; the publish route must not need either workspace.
  for (const [id, environmentId] of [['local1', null], ['sbx1', 'env_sandbox']] as const) {
    await store.sessions.insert({ id, ownerId: ownerId('alice'), agentId: 'agent_1', environmentId, projectId: null, status: 'idle', lastError: null, model: 'm', reasoningEffort: null, createdAt: at, updatedAt: at, dshSessionId: id, body: null })
    query.append(id, logEvent('tool/call', { callId: 'c1', name: 'show_app', arguments: JSON.stringify({ title: 'Loan Deck', kind: 'slides', html: '<p>agent</p>' }) }, 1, 10_000))
    query.append(id, logEvent('tool/result', { message: { source: { kind: 'tool', callId: 'c1' }, content: [{ toolCallId: 'c1', content: [{ type: 'text', text: JSON.stringify({ app_id: 'app_a', title: 'Loan Deck', kind: 'slides' }) }], isError: false }] } }, 2, 10_000))
  }
  const publishDir = await mkdtemp(join(tmpdir(), 'agentry-publish-app-'))
  const api = new AgentsGateway(ctx, ownerHeader, '/v1', store, new SessionRegistry(), {
    ...testGatewayOptions(environments, query), netlify, vercel, publishDir, secretsKey: 'k'.repeat(48),
    ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
  })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (owner: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}/v1${path}`, { method, headers: { 'x-owner': owner }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  if (options.tokens === true) {
    for (const name of ['NETLIFY_TOKEN', 'VERCEL_TOKEN']) {
      const saved = await call('alice', 'PUT', `/agents/vault/secrets/${name}`, { value: 'fake-token', agents: [] })
      expect(saved.status).toBe(200)
    }
  }
  return { call, calls, store, publishDir }
}

const publish = (t: Awaited<ReturnType<typeof start>>, session: string, body: Record<string, unknown>, owner = 'alice', app = 'app_a') =>
  t.call(owner, 'POST', `/agents/sessions/${session}/apps/${app}/publish`, body)

describe.each([['a local chat', 'local1'], ['a sandbox chat', 'sbx1']])('publishing from %s', (_label, session) => {
  it('puts the posted page on an Agentry link, records chat and app, and lists them', async () => {
    const t = await start({ publicUrl: 'https://agentry.example' })
    const html = '<h1>Loan &amp; Co</h1>'
    const done = await publish(t, session, { destination: 'agentry', name: 'Loan Deck', html })
    expect(done).toMatchObject({ status: 200, body: { name: 'loan-deck', destination: 'agentry', files: 1, size_bytes: Buffer.byteLength(html), skipped: [], republished: false } })
    expect(done.body.url).toMatch(/^https:\/\/agentry\.example\/p\/loan-deck-[0-9a-f]{6}\/$/u)
    const stored = (await t.store.published.list(ownerId('alice')))[0]!
    expect(stored).toMatchObject({ sessionId: session, appId: 'app_a', agentId: 'agent_1' })
    const rows = await t.call('alice', 'GET', '/agents/published')
    expect(rows.body.data).toEqual([expect.objectContaining({ id: done.body.id, session_id: session, app_id: 'app_a', agent_id: 'agent_1', bot_id: null })])
    // Same name: same address, "republished".
    const again = await publish(t, session, { destination: 'agentry', name: 'loan deck', html: '<h1>v2</h1>' })
    expect(again.body).toMatchObject({ id: done.body.id, url: done.body.url, republished: true })
    const slug = /\/p\/([^/]+)\/$/u.exec(done.body.url)![1]!
    const file = await readFile(join(t.publishDir, slug, 'index.html'), 'utf8')
    expect(file).toBe('<h1>v2</h1>')
  })

  it('deploys the posted page to Netlify and to Vercel as index.html', async () => {
    const t = await start({ tokens: true })
    const netlify = await publish(t, session, { destination: 'netlify', name: 'Deck', html: '<p>x</p>' })
    expect(netlify).toMatchObject({ status: 200, body: { destination: 'netlify', files: 1 } })
    const vercel = await publish(t, session, { destination: 'vercel', name: 'Deck', html: '<p>x</p>' })
    expect(vercel).toMatchObject({ status: 200, body: { destination: 'vercel', files: 1 } })
    expect(t.calls[0]).toMatch(/^netlify create deck-/u)
    expect(t.calls.some(call => /^vercel deploy deck-[0-9a-f]{6} index\.html$/u.test(call))).toBe(true)
    expect((await t.store.published.list(ownerId('alice'))).map(row => row.sessionId)).toEqual([session, session])
  })
})

describe('publish route errors', () => {
  it('falls back to the app title for an empty name and makes odd names safe', async () => {
    const t = await start({ publicUrl: 'https://a.example' })
    expect((await publish(t, 'local1', { destination: 'agentry', name: '  ', html: '<p/>' })).body.name).toBe('loan-deck')
    expect((await publish(t, 'local1', { destination: 'agentry', name: '../My/Site.v2 x', html: '<p/>' })).body.name).toBe('my-site-v2-x')
  })

  it('is 404 for another owner, an unknown app and session; 400 bad input; 409 no_host; 413 too large', async () => {
    const t = await start()
    expect((await publish(t, 'local1', { destination: 'agentry', html: '<p/>' }, 'bob')).status).toBe(404)
    expect(await publish(t, 'local1', { destination: 'agentry', html: '<p/>' }, 'alice', 'app_nope')).toMatchObject({ status: 404, body: { error: { code: 'app_not_found' } } })
    expect((await publish(t, 'nope', { destination: 'agentry', html: '<p/>' })).status).toBe(404)
    expect((await publish(t, 'local1', { destination: 'ftp', html: '<p/>' })).status).toBe(400)
    expect((await publish(t, 'local1', { destination: 'agentry', html: ' ' })).status).toBe(400)
    expect(await publish(t, 'local1', { destination: 'agentry', html: '<p/>' })).toMatchObject({ status: 409, body: { error: { code: 'no_host' } } })
    expect(await publish(t, 'local1', { destination: 'netlify', html: '<p/>' })).toMatchObject({ status: 409, body: { error: { code: 'no_host' } } })
    expect(await publish(t, 'local1', { html: '<p/>' })).toMatchObject({ status: 409, body: { error: { code: 'no_host' } } })
    expect(await publish(t, 'local1', { destination: 'agentry', html: 'a'.repeat(26 * 1024 * 1024) })).toMatchObject({ status: 413, body: { error: { code: 'app_too_large' } } })
    expect(await t.store.published.list(ownerId('alice'))).toEqual([])
  })
})

describe('GET /agents/published/destinations', () => {
  it('lists exactly what the publish route would accept', async () => {
    expect((await (await start()).call('alice', 'GET', '/agents/published/destinations')).body).toEqual({ object: 'list', data: [] })
    expect((await (await start({ publicUrl: 'https://a.example' })).call('alice', 'GET', '/agents/published/destinations')).body.data).toEqual([{ id: 'agentry', ready: true }])
    const t = await start({ tokens: true, publicUrl: 'https://a.example' })
    expect((await t.call('alice', 'GET', '/agents/published/destinations')).body.data.map((d: { id: string }) => d.id)).toEqual(['netlify', 'vercel', 'agentry'])
    expect((await t.call('bob', 'GET', '/agents/published/destinations')).body.data.map((d: { id: string }) => d.id)).toEqual(['agentry'])
  })
})
