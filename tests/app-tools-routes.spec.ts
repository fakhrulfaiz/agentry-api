/**
 * `/v1/agents/app-tools`: list shape, delete, and owner isolation.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import type { AppToolRecord } from '../src/app-tools.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-app-tools-spec'))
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
    server.close(() => {
      resolve()
    })
  })))
})

function record(id: string, name: string, created: number): AppToolRecord {
  return {
    id,
    object: 'app_tool',
    name,
    app: 'gmail',
    slug: 'GMAIL_LIST_LABELS',
    description: 'List labels',
    write: false,
    spec: { inputs: { query: { type: 'string' }, limit: { type: 'integer' } }, required: [], defaults: {}, fixed: {}, limits: {}, map: {} },
    created_at: created,
    updated_at: created,
  }
}

async function start() {
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const store = new MemoryStore()
  const api = new AgentsGateway(ctx, ownerHeader, '/v1', store, new SessionRegistry(), testGatewayOptions(environments, new FakeSessionQuery()))
  const server = createServer((req, res) => {
    void api.handle(req, res)
  })
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (owner: string, method: string, path: string) => {
    const res = await fetch(`${origin}/v1${path}`, { method, headers: { 'x-owner': owner } })
    return { status: res.status, body: await res.json() as any }
  }
  return { call, store }
}

describe('/agents/app-tools', () => {
  it('lists the owner\'s tools newest first, deletes one, and hides other owners\' tools', async () => {
    const { call, store } = await start()
    const alice = ownerId('alice')
    const bob = ownerId('bob')
    await store.ensureOwner(alice)
    await store.ensureOwner(bob)
    await store.appTools.create(alice, record('at_1', 'gmail_list_labels', 100))
    await store.appTools.create(alice, record('at_2', 'gmail_find_labels', 200))
    await store.appTools.create(bob, record('at_3', 'gmail_bobs', 300))

    const list = await call('alice', 'GET', '/agents/app-tools')
    expect(list.status).toBe(200)
    expect(list.body.object).toBe('list')
    expect(list.body.data.map((r: { id: string }) => r.id)).toEqual(['at_2', 'at_1'])
    expect(list.body.data[0]).toEqual({
      id: 'at_2', name: 'gmail_find_labels', app: 'gmail', slug: 'GMAIL_LIST_LABELS', description: 'List labels', inputs: ['query', 'limit'], write: false, created_at: 200,
    })

    expect((await call('alice', 'DELETE', '/agents/app-tools/at_3')).status).toBe(404)
    expect(await store.appTools.get(bob, 'at_3')).toBeDefined()

    const del = await call('alice', 'DELETE', '/agents/app-tools/at_1')
    expect(del).toEqual({ status: 200, body: { id: 'at_1', object: 'app_tool.deleted', deleted: true } })
    expect((await call('alice', 'DELETE', '/agents/app-tools/at_1')).status).toBe(404)
    expect((await call('alice', 'GET', '/agents/app-tools')).body.data).toHaveLength(1)
    expect((await call('bob', 'GET', '/agents/app-tools')).body.data).toHaveLength(1)
  })
})
