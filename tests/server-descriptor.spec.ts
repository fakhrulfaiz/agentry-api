/** `GET /agents/server` (public) and the server id file. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { resolveFeatures } from '../src/features.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { loadOrCreateServerId, resolveServerIdentity } from '../src/server-identity.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-server-descriptor-spec'))
const servers: Server[] = []
const ID = '3f2b7a1e-5c4d-4e8f-9a6b-0d1e2f3a4b5c'

const keyed: Authenticator = {
  authenticate: req => Promise.resolve(req.headers['authorization'] === 'Bearer k'
    ? { ok: true as const, principal: { owner: ownerId('alice'), roles: new Set(['agentry-user' as const]) } }
    : { ok: false as const, status: 401, code: 'unauthenticated', message: 'no key' }),
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })))
})

async function start(withIdentity: boolean) {
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }, agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } } as unknown as Context
  const api = new AgentsGateway(ctx, keyed, '/v1', new MemoryStore(), new SessionRegistry(), {
    ...testGatewayOptions(environments, new FakeSessionQuery()),
    features: resolveFeatures({ env: 'bots' }),
    ...(withIdentity ? { server: { id: ID, label: 'Office', version: '1.2.3' } } : {}),
  })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  return async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${origin}/v1${path}`, init)
    return { status: res.status, body: await res.json().catch(() => undefined) as any }
  }
}

describe('GET /agents/server', () => {
  it('answers without a key with the id, label, version and capabilities', async () => {
    const call = await start(true)
    expect(await call('/agents/server')).toEqual({
      status: 200,
      body: { object: 'agentry.server', data: { id: ID, label: 'Office', version: '1.2.3', capabilities: { descriptor: 1, auth: { apiKey: true }, features: { bots: false } } } },
    })
  })

  it('answers 404 when the gateway has no identity, and other routes still need a key', async () => {
    const call = await start(false)
    expect((await call('/agents/server')).status).toBe(404)
    expect((await call('/agents/features')).status).toBe(401)
  })

  it('does not answer other methods without a key', async () => {
    const call = await start(true)
    expect((await call('/agents/server', { method: 'POST' })).status).toBe(401)
  })
})

describe('server id', () => {
  it('is made once, kept in a 0600 file and read back unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentry-server-id-'))
    const file = join(dir, 'nested', 'server-id')
    const first = loadOrCreateServerId(file)
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(loadOrCreateServerId(file)).toBe(first)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    writeFileSync(file, 'junk\n')
    expect(loadOrCreateServerId(file)).not.toBe(first)
  })

  it('AGENTRY_SERVER_ID wins and must be a UUID; the label defaults to the host name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentry-server-id-'))
    expect(resolveServerIdentity({ env: { id: ID.toUpperCase(), label: ' Lab ' }, dir, version: '1' })).toEqual({ id: ID, label: 'Lab', version: '1' })
    expect(() => resolveServerIdentity({ env: { id: 'nope' }, dir, version: '1' })).toThrow(/UUID/)
    const made = resolveServerIdentity({ dir, version: '1' })
    expect(made.label.length).toBeGreaterThan(0)
    expect(readFileSync(join(dir, 'server-id'), 'utf8').trim()).toBe(made.id)
  })
})
