/** `GET /agents/features` and the routes that follow the feature registry. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { resolveFeatures, type Features } from '../src/features.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-features-spec'))
const servers: Server[] = []

const keyed: Authenticator = {
  authenticate: req => Promise.resolve(req.headers['authorization'] === 'Bearer k'
    ? { ok: true as const, principal: { owner: ownerId('alice'), roles: new Set(['agentry-user' as const]) } }
    : { ok: false as const, status: 401, code: 'unauthenticated', message: 'no key' }),
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
})

function gateway(features?: Features): AgentsGateway {
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }, agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } } as unknown as Context
  return new AgentsGateway(ctx, keyed, '/v1', new MemoryStore(), new SessionRegistry(), { ...testGatewayOptions(environments, new FakeSessionQuery()), ...(features === undefined ? {} : { features }) })
}

async function start(features?: Features) {
  const api = gateway(features)
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (method: string, path: string, auth = true) => {
    const res = await fetch(`${origin}/v1${path}`, { method, headers: auth ? { authorization: 'Bearer k' } : {} })
    return { status: res.status, body: await res.json().catch(() => undefined) as any }
  }
  return { call, api }
}

const noBots = () => resolveFeatures({ env: 'bots' })

describe('GET /agents/features', () => {
  it('answers the registry for an authenticated owner', async () => {
    const { call } = await start()
    expect(await call('GET', '/agents/features')).toEqual({ status: 200, body: { object: 'agentry.features', data: { bots: { enabled: true } } } })
    const off = await start(noBots())
    expect((await off.call('GET', '/agents/features')).body.data).toEqual({ bots: { enabled: false } })
  })

  it('answers 401 without a key', async () => {
    const { call } = await start()
    expect((await call('GET', '/agents/features', false)).status).toBe(401)
  })

  it('an agent id "features" is rejected as reserved', async () => {
    const patterns = gateway().routeTable().map(route => route.pattern)
    expect(patterns.indexOf('/agents/features')).toBeGreaterThanOrEqual(0)
    expect(patterns.indexOf('/agents/features')).toBeLessThan(patterns.indexOf('/agents/:agent_id'))
  })
})

describe('routes follow the bots feature', () => {
  const BOT_ROUTE = /^\/(bots|rooms|bot-departments|agents\/bots)(\/|$)/

  it('with bots off, bot, room, department and replay routes answer 404', async () => {
    const { call } = await start(noBots())
    for (const path of ['/bots', '/rooms', '/bot-departments', '/agents/bots/computers', '/agents/bots/x/replays']) {
      expect((await call('GET', path)).status, path).toBe(404)
    }
    expect((await call('POST', '/bots')).status).toBe(404)
    expect((await call('POST', '/rooms/r1/messages')).status).toBe(404)
  })

  it('with bots off, GET /agents and GET /agents/sessions still answer 200', async () => {
    const { call } = await start(noBots())
    expect((await call('GET', '/agents')).status).toBe(200)
    expect((await call('GET', '/agents/sessions')).status).toBe(200)
  })

  it('with bots on the bot routes answer', async () => {
    const { call } = await start()
    expect((await call('GET', '/bots')).status).toBe(200)
    expect((await call('GET', '/rooms')).status).toBe(200)
    expect((await call('GET', '/bot-departments')).status).toBe(200)
  })

  it('with bots on (default) routeTable() has every bot route, computers before :bot_id', () => {
    const table = gateway().routeTable()
    const patterns = table.map(route => route.pattern)
    expect(patterns.filter(pattern => BOT_ROUTE.test(pattern)).length).toBe(22)
    expect(patterns.indexOf('/agents/bots/computers')).toBeLessThan(patterns.indexOf('/bots/:bot_id'))
    expect(table.length).toBeGreaterThan(200)
    expect(gateway(noBots()).routeTable().length).toBe(table.length - 22)
  })

  it('routeTable() with bots off contains no pattern starting /bots, /rooms, /bot-departments', () => {
    const patterns = gateway(noBots()).routeTable().map(route => route.pattern)
    expect(patterns.filter(pattern => BOT_ROUTE.test(pattern))).toEqual([])
  })
})
