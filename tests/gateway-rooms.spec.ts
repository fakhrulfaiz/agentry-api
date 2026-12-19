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
import { evolveAgentToBot } from '../src/bot-records.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'
import { botsEnabled } from './support/features.ts'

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
    replay: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    isRunning: vi.fn(() => true),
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

describe.skipIf(!botsEnabled)('/v1/rooms', () => {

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


  it('renames and deletes a chat for its owner only', async () => {
    const { call, bot } = await start()
    const ada = await bot('Ada', 'ada')
    const id = (await call('alice', 'POST', '/rooms', { member_bot_ids: [ada.id] })).body.id as string
    await call('alice', 'POST', `/rooms/${id}/messages`, { text: 'hello there' })
    expect((await call('alice', 'GET', `/rooms/${id}`)).body.name).toBe('hello there')

    expect((await call('bob', 'POST', `/rooms/${id}`, { name: 'x' })).status).toBe(404)
    expect((await call('bob', 'DELETE', `/rooms/${id}`)).status).toBe(404)
    expect((await call('alice', 'POST', `/rooms/${id}`, { name: 'Plans' })).body.name).toBe('Plans')
    expect((await call('alice', 'DELETE', `/rooms/${id}`)).status).toBe(200)
    expect((await call('alice', 'GET', `/rooms/${id}/messages`)).status).toBe(404)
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

  it('does not leave new lines queued forever when the busy flag is stale', async () => {
    const { call, store, bot, turns } = await start()
    const ada = await bot('Ada', 'ada')
    const created = await call('alice', 'POST', '/rooms', { kind: 'dm', member_bot_ids: [ada.id] })
    const id = created.body.id as string
    await call('alice', 'POST', `/rooms/${id}/messages`, { text: 'first' })

    // A restart leaves the persisted flag set with no in-memory turn behind it.
    const owner = ownerId('alice')
    const room = (await store.rooms.get(owner, id))!
    await store.rooms.update(owner, id, { ...room, busy: true })
    vi.mocked(turns.isRunning).mockReturnValue(false)
    vi.mocked(turns.run).mockClear()

    // The reads already say the room is idle, before a new line is sent.
    expect((await call('alice', 'GET', `/rooms/${id}`)).body.busy).toBe(false)
    expect((await call('alice', 'GET', '/rooms')).body.data.find((row: { id: string }) => row.id === id).busy).toBe(false)

    const res = await call('alice', 'POST', `/rooms/${id}/messages`, { text: 'after restart' })

    expect(res.body.queued).toBe(false)
    await vi.waitFor(() => expect(turns.run).toHaveBeenCalledWith(owner, id, ada.id, res.body.message.id))
    expect((await call('alice', 'GET', `/rooms/${id}`)).body.busy).toBe(false)
  })

  it('wakes the queue after accepting a line for a room that is still busy', async () => {
    const { call, store, bot, turns } = await start()
    const ada = await bot('Ada', 'ada')
    const created = await call('alice', 'POST', '/rooms', { kind: 'dm', member_bot_ids: [ada.id] })
    const id = created.body.id as string
    const owner = ownerId('alice')
    const room = (await store.rooms.get(owner, id))!
    await store.rooms.update(owner, id, { ...room, busy: true })
    vi.mocked(turns.replay).mockClear()

    const res = await call('alice', 'POST', `/rooms/${id}/messages`, { text: 'while busy' })

    expect(res.body.queued).toBe(true)
    await vi.waitFor(() => expect(turns.replay).toHaveBeenCalledWith(owner, id))
    expect(turns.run).not.toHaveBeenCalled()
  })
})

