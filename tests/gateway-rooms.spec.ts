/**
 * `/v1/rooms`: creation, ordered routing, handoff scope checks, Stop that keeps
 * queued lines, and 404s for another owner's room.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { evolveAgentToBot, updateBotProfile } from '../src/bot-records.ts'
import { handoffRoom as storeHandoff } from '../src/room-routing.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { drainRoomQueue } from '../src/room-queue.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-room-spec'))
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
  await store.ensureOwner(ownerId('alice'))
  const options = testGatewayOptions(environments, new FakeSessionQuery())
  options.roomTurns = {
    run: vi.fn(async () => {}),
    handoff: async (_owner, roomId, _from, target, note) => {
      const room = await storeHandoff(store, ownerId('alice'), roomId, target, note)
      if (room === undefined) throw new Error(`room ${roomId} not found`)
      return room
    },
    replay: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  }
  const api = new AgentsGateway(ctx, ownerHeader, '/v1', store, new SessionRegistry(), options)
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
  const bot = async (name: string, handle: string) => {
    const source = await createSavedAgent(store, ownerId('alice'), { model: 'deepseek-chat', name: `${name} source`, description: 'Helper' })
    return evolveAgentToBot(store, ownerId('alice'), { source_agent_id: source.id, name, handle })
  }
  return { call, store, bot, turns: options.roomTurns! }
}

describe('/v1/rooms', () => {
  it('creates a room, routes mentions, hands off within scope and keeps queued lines on Stop', async () => {
    const { call, store, bot, turns } = await start()
    const ada = await bot('Ada', 'ada')
    const bob = await bot('Bob', 'bob')
    const eve = await bot('Eve', 'eve')

    const created = await call('alice', 'POST', '/rooms', {
      kind: 'group',
      name: 'Ops',
      responder_mode: 'mentions',
      member_bot_ids: [ada.id, bob.id, eve.id],
      lead_bot_id: ada.id,
    })
    expect(created.status).toBe(200)
    const roomId = created.body.id as string
    expect(created.body.active_bot_id).toBeNull()

    const mentioned = await call('alice', 'POST', `/rooms/${roomId}/messages`, { text: '@Ada status please' })
    expect(mentioned.body.responders).toEqual([ada.id])
    expect(mentioned.body.queued).toBe(false)
    expect(turns.run).toHaveBeenCalledWith(ownerId('alice'), roomId, ada.id, mentioned.body.message.id)
    const quiet = await call('alice', 'POST', `/rooms/${roomId}/messages`, { text: 'just thinking out loud' })
    expect(quiet.body.responders).toEqual([])

    const stored = await store.rooms.get(ownerId('alice'), roomId)
    expect(stored).toBeDefined()
    await store.rooms.update(ownerId('alice'), roomId, { ...stored!, busy: true })
    const queued = await call('alice', 'POST', `/rooms/${roomId}/messages`, { text: 'after the turn' })
    expect(queued.body).toMatchObject({ responders: [], queued: true })
    expect((await call('alice', 'GET', `/rooms/${roomId}/messages`)).body.data.map((m: { text: string }) => m.text))
      .toContain('after the turn')

    await updateBotProfile(store, ownerId('alice'), ada.id, { contact_scope: [bob.id] })
    const refused = await call('alice', 'POST', `/rooms/${roomId}/handoff`, { target_bot_id: eve.id, note: 'outside scope' })
    expect(refused.status).toBe(400)
    const handoff = await call('alice', 'POST', `/rooms/${roomId}/handoff`, { target_bot_id: bob.id, note: 'your turn' })
    expect(handoff.status).toBe(200)
    expect(handoff.body.active_bot_id).toBe(bob.id)
    expect((await call('alice', 'GET', `/rooms/${roomId}/messages`)).body.data).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: 'activity', text: expect.stringContaining('Bob') })]),
    )

    const stopped = await call('alice', 'POST', `/rooms/${roomId}/stop`)
    expect(stopped.status).toBe(200)
    expect(stopped.body.queued).toBeGreaterThan(0)
    expect((await stopRoomBusy(store, roomId)).busy).toBe(false)
    expect((await drainRoomQueue(store, ownerId('alice'), roomId)).map(message => message.text)).toEqual(['after the turn'])
  })

  it('keeps room sessions out of the plain session list but finds them by room or bot', async () => {
    const { call, store } = await start()
    const owner = ownerId('alice')
    const add = (id: string, minute: number, metadata: Record<string, string>) => store.sessions.insert({
      id, ownerId: owner, agentId: 'agent', status: 'idle', createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)), lastError: null, environmentId: null, dshSessionId: id, model: 'deepseek-chat',
      body: { metadata, vault_ids: [], environment: { type: 'none' }, agent: { id: 'agent', tools: [], metadata: {} } }, projectId: null,
    } as unknown as Parameters<typeof store.sessions.insert>[0])
    await add('sess_chat', 1, {})
    await add('sess_room', 2, { room_id: 'room_1', bot_id: 'bot_1' })

    const ids = async (query: string) => ((await call('alice', 'GET', `/agents/sessions${query}`)).body.data as Array<{ id: string }>).map(row => row.id)
    expect(await ids('')).toEqual(['sess_chat'])
    expect(await ids('?limit=1')).toEqual(['sess_chat'])
    expect(await ids('?metadata[room_id]=room_1')).toEqual(['sess_room'])
    expect(await ids('?metadata[bot_id]=bot_1')).toEqual(['sess_room'])
  })

  it('never exposes the internal owner id on room responses', async () => {
    const { call, bot } = await start()
    const ada = await bot('Ada', 'ada')
    const bob = await bot('Bob', 'bob')

    const created = await call('alice', 'POST', '/rooms', {
      kind: 'group',
      name: 'Ops',
      responder_mode: 'mentions',
      member_bot_ids: [ada.id, bob.id],
      lead_bot_id: ada.id,
    })
    expect(created.status).toBe(200)
    expect(created.body).not.toHaveProperty('owner_id')
    const id = created.body.id as string

    expect((await call('alice', 'GET', `/rooms/${id}`)).body).not.toHaveProperty('owner_id')
    const listed = await call('alice', 'GET', '/rooms')
    expect(listed.body.data).toHaveLength(1)
    expect(listed.body.data[0]).not.toHaveProperty('owner_id')
    const handed = await call('alice', 'POST', `/rooms/${id}/handoff`, { target_bot_id: bob.id, note: 'your turn' })
    expect(handed.status).toBe(200)
    expect(handed.body).not.toHaveProperty('owner_id')
    const stopped = await call('alice', 'POST', `/rooms/${id}/stop`)
    expect(stopped.status).toBe(200)
    expect(stopped.body).not.toHaveProperty('owner_id')
    expect(stopped.body.room).not.toHaveProperty('owner_id')
  })

  it('answers 404 for every item route of another owner', async () => {
    const { call, bot } = await start()
    const ada = await bot('Ada', 'ada')
    const created = await call('alice', 'POST', '/rooms', {
      kind: 'dm',
      member_bot_ids: [ada.id],
    })
    const id = created.body.id as string

    expect((await call('bob', 'GET', `/rooms/${id}`)).status).toBe(404)
    expect((await call('bob', 'GET', `/rooms/${id}/messages`)).status).toBe(404)
    expect((await call('bob', 'POST', `/rooms/${id}/messages`, { text: 'hello' })).status).toBe(404)
    expect((await call('bob', 'POST', `/rooms/${id}/handoff`, { target_bot_id: ada.id })).status).toBe(404)
    expect((await call('bob', 'POST', `/rooms/${id}/stop`)).status).toBe(404)
    expect((await call('bob', 'GET', '/rooms')).body.data).toEqual([])
  })
})

async function stopRoomBusy(store: MemoryStore, id: string) {
  const room = await store.rooms.get(ownerId('alice'), id)
  if (room === undefined) throw new Error(`room ${id} not found`)
  return room
}
