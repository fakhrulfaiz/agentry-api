/**
 * `/v1/bots`: profile CRUD, owner isolation, and bots hidden from `/agents`.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { evolveAgentToBot, getBot } from '../src/bot-records.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'
import { botsEnabled } from './support/features.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-bots-spec'))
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
    server.close(() => resolve())
  })))
})

async function start() {
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }, agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } } as unknown as Context
  const store = new MemoryStore()
  const api = new AgentsGateway(ctx, ownerHeader, '/v1', store, new SessionRegistry(), testGatewayOptions(environments, new FakeSessionQuery()))
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (owner: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}/v1${path}`, {
      method,
      headers: { 'x-owner': owner, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: res.status, body: await res.json() as any }
  }
  return { call, store }
}

describe.skipIf(!botsEnabled)('a bot\'s brain in /bots', () => {
  it('is sent with the list and the single bot, null on Agentry\'s own loop', async () => {
    const { call, store } = await start()
    const bot = (await call('alice', 'POST', '/bots', {})).body
    expect((await call('alice', 'GET', `/bots/${bot.id}`)).body.brain).toBeNull()
    const agent = (await store.agents.get(ownerId('alice'), bot.id))!
    await store.agents.update(ownerId('alice'), bot.id, { ...agent, brain: { tool: 'claude-code', model: null } })
    expect((await call('alice', 'GET', `/bots/${bot.id}`)).body.brain).toEqual({ tool: 'claude-code', model: null })
    const listed = (await call('alice', 'GET', '/bots')).body.data.find((row: { id: string }) => row.id === bot.id)
    expect(listed.brain).toEqual({ tool: 'claude-code', model: null })
  })
})

describe.skipIf(!botsEnabled)('/agents listing with bots', () => {
  it('omits bot-kind rows from the agent list', async () => {
    const { call, store } = await start()
    const alice = ownerId('alice')
    await store.ensureOwner(alice)
    const source = await createSavedAgent(store, alice, { model: 'deepseek-chat', name: 'Ada', description: 'Helper' })
    await evolveAgentToBot(store, alice, { source_agent_id: source.id })

    const list = await call('alice', 'GET', '/agents')
    expect(list.body.data.filter((agent: { built_in?: boolean }) => !agent.built_in).map((agent: { id: string }) => agent.id)).toEqual([source.id])
  })


  it('rejects malformed bot updates with a 400', async () => {
    const { call, store } = await start()
    const alice = ownerId('alice')
    await store.ensureOwner(alice)
    const source = await createSavedAgent(store, alice, { model: 'deepseek-chat', name: 'Ada', description: 'Helper' })
    const bot = await evolveAgentToBot(store, alice, { source_agent_id: source.id })

    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { name: 42 })).status).toBe(400)
    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { greeting: 42 })).status).toBe(400)
    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { greeting: 'x'.repeat(600) })).status).toBe(400)
    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { social_prompt: 'x'.repeat(2_001) })).status).toBe(400)
    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { presence: 'bogus' })).status).toBe(400)
    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { contact_scope: 'bot_bob' })).status).toBe(400)
    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { contact_scope: ['bot_missing'] })).status).toBe(400)
    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { icon: 'not-an-icon' })).status).toBe(400)
    expect((await getBot(store, alice, bot.id))?.name).toBe('Ada')
  })

  it('reads and edits a bot as an agent, keeping it a bot, and deletes it only through /bots', async () => {
    const { call, store } = await start()
    const alice = ownerId('alice')
    await store.ensureOwner(alice)
    const source = await createSavedAgent(store, alice, { model: 'deepseek-chat', name: 'Ada', description: 'Helper' })
    const bot = await evolveAgentToBot(store, alice, { source_agent_id: source.id })

    expect((await call('alice', 'GET', `/agents/${bot.id}`)).status).toBe(200)
    expect((await call('alice', 'POST', `/agents/${bot.id}`, { name: 'Renamed', metadata: {} })).status).toBe(200)
    expect((await call('alice', 'GET', `/bots/${bot.id}`)).body.name).toBe('Renamed')
    expect(((await call('alice', 'GET', '/agents')).body.data as Array<{ id: string }>).map(row => row.id)).not.toContain(bot.id)
    expect((await call('alice', 'DELETE', `/agents/${bot.id}`)).status).toBe(404)
    expect((await call('alice', 'GET', `/bots/${bot.id}`)).status).toBe(200)
    expect((await call('alice', 'GET', `/agents/${source.id}`)).status).toBe(200)
  })
})

describe.skipIf(!botsEnabled)('/v1/bots', () => {
  it('updates "hand over all coding" on a bot and returns it, and refuses a non-boolean', async () => {
    const { call, store } = await start()
    const alice = ownerId('alice')
    await store.ensureOwner(alice)
    const source = await createSavedAgent(store, alice, { model: 'deepseek-chat', name: 'Ada', description: 'Helper' })
    const bot = await evolveAgentToBot(store, alice, { source_agent_id: source.id })
    expect((await call('alice', 'GET', `/bots/${bot.id}`)).body.hand_over_coding).toBe(false)
    const on = await call('alice', 'POST', `/bots/${bot.id}/update`, { hand_over_coding: true })
    expect(on.status).toBe(200)
    expect(on.body.hand_over_coding).toBe(true)
    expect((await call('alice', 'GET', `/bots/${bot.id}`)).body.hand_over_coding).toBe(true)
    expect((await store.agents.get(alice, bot.id))?.hand_over_coding).toBe(true)
    expect((await call('alice', 'POST', `/bots/${bot.id}/update`, { hand_over_coding: 'yes' })).status).toBe(400)
  })

  it('creates a new bot from nothing, ready to set itself up', async () => {
    const { call, store } = await start()
    await store.ensureOwner(ownerId('alice'))
    const first = await call('alice', 'POST', '/bots', {})
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ name: 'Wren', source_agent_id: null, greeting: "Hi, I'm Wren. What would you like me to do?" })
    expect((await call('alice', 'POST', '/bots', {})).body.name).toBe('Ember')
    const agent = (await call('alice', 'GET', `/agents/${first.body.id as string}`)).body
    expect(agent.instructions).toMatch(/set yourself up/)
  })

  it('lists and reads the owner\'s bots, edits a profile and refuses a foreign owner with 404', async () => {
    const { call, store } = await start()
    const alice = ownerId('alice')
    const bob = ownerId('bob')
    await store.ensureOwner(alice)
    await store.ensureOwner(bob)
    const source = await createSavedAgent(store, alice, { model: 'deepseek-chat', name: 'Ada', description: 'Helper' })
    const bot = await evolveAgentToBot(store, alice, { source_agent_id: source.id })

    const list = await call('alice', 'GET', '/bots')
    expect(list.status).toBe(200)
    expect(list.body.data.map((row: { id: string }) => row.id)).toEqual(['agentry_bot', bot.id])
    const get = await call('alice', 'GET', `/bots/${bot.id}`)
    expect(get.status).toBe(200)
    expect(get.body.bot_id).toBe(bot.id)

    const update = await call('alice', 'POST', `/bots/${bot.id}/update`, { greeting: 'Hi there', social_prompt: 'Be warm', icon: 'mail', color: 'teal' })
    expect(update.status).toBe(200)
    expect(update.body.greeting).toBe('Hi there')
    expect(update.body.social_prompt).toBe('Be warm')
    expect(update.body.icon).toBe('mail')
    expect(update.body.color).toBe('teal')

    const invalid = await call('alice', 'POST', `/bots/${bot.id}/update`, { icon: 'nope' })
    expect(invalid.status).toBe(400)

    expect((await call('bob', 'GET', `/bots/${bot.id}`)).status).toBe(404)
    expect((await call('bob', 'POST', `/bots/${bot.id}/update`, { greeting: 'stolen' })).status).toBe(404)
    expect((await call('bob', 'DELETE', `/bots/${bot.id}`)).status).toBe(404)
    expect((await call('alice', 'GET', `/bots/${bot.id}`)).body.greeting).toBe('Hi there')

    expect((await call('alice', 'DELETE', `/bots/${bot.id}`)).status).toBe(200)
    expect((await call('alice', 'GET', `/bots/${bot.id}`)).status).toBe(404)
  })

})
