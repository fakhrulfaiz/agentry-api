/** `/v1/agents/kanban`: owner scoping, revisions, moves with promotion, comments, delete gate. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { byUrgency, type KanbanCard } from '../src/kanban/card.ts'
import { KanbanDispatcher } from '../src/kanban/dispatcher.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-kanban-spec'))
const servers: Server[] = []
const auth: Authenticator = {
  authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) } }),
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

async function listen(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

async function start() {
  const ctx = { llm: fakeLlm(), agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }, logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const store = new MemoryStore()
  const registry = new SessionRegistry()
  const api = new AgentsGateway(ctx, auth, '/v1', store, registry, { ...testGatewayOptions(environments, new FakeSessionQuery()), secretsKey: 'k'.repeat(48) })
  const origin = await listen(createServer((req, res) => { void api.handle(req, res) }))
  const call = async (method: string, path: string, body?: unknown, owner = 'alice') => {
    const res = await fetch(`${origin}/v1${path}`, { method, headers: { 'x-owner': owner, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  const agent = (await call('POST', '/agents', { model: 'm', name: 'Helper', description: 'Helps' })).body.id as string
  return { call, agent, store, registry }
}

describe('kanban routes', () => {
  it('starts a card as soon as it is made Ready, not at the next minute', async () => {
    const tick = vi.spyOn(KanbanDispatcher.prototype, 'tick').mockResolvedValue([])
    try {
      const { call, agent } = await start()
      const todo = (await call('POST', '/agents/kanban/cards', { title: 'A', assignee: agent })).body
      expect(tick).not.toHaveBeenCalled()
      await call('POST', `/agents/kanban/cards/${todo.id}/move`, { status: 'ready', revision: 1 })
      expect(tick).toHaveBeenCalledTimes(1)
      await call('POST', '/agents/kanban/cards', { title: 'B', assignee: agent, status: 'ready' })
      expect(tick).toHaveBeenCalledTimes(2)
    } finally {
      tick.mockRestore()
    }
  })

  it('a running card says needs_you while its chat waits for the owner', async () => {
    const { call, agent, store, registry } = await start()
    const made = (await call('POST', '/agents/kanban/cards', { title: 'Ask me', assignee: agent })).body
    expect(made.needs_you).toBe(false)
    const card = (await store.kanbanCards.get(ownerId('alice'), made.id))!
    await store.kanbanCards.update(ownerId('alice'), card.id, { ...card, status: 'running', runs: [{ id: 'kr_1', session_id: 'sess_q', started_at: 1, ended_at: null, outcome: 'running', summary: null }] })
    let status = 'requires_action'
    vi.spyOn(registry, 'get').mockImplementation(id => (id === 'sess_q' ? { projector: { status } } : undefined) as never)
    expect((await call('GET', '/agents/kanban/cards')).body.data[0].needs_you).toBe(true)
    expect((await call('GET', `/agents/kanban/cards/${made.id}`)).body.needs_you).toBe(true)
    status = 'in_progress'
    expect((await call('GET', '/agents/kanban/cards')).body.data[0].needs_you).toBe(false)
  })

  it('create then list returns the card, and another owner gets 404', async () => {
    const { call, agent } = await start()
    const made = await call('POST', '/agents/kanban/cards', { title: 'Write tests', assignee: agent })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ title: 'Write tests', status: 'todo', assignee: agent, revision: 1, parents: [] })
    const listed = await call('GET', '/agents/kanban/cards')
    expect(listed.body.data.map((c: any) => c.id)).toEqual([made.body.id])
    expect((await call('GET', `/agents/kanban/cards/${made.body.id}`, undefined, 'bob')).status).toBe(404)
    expect((await call('GET', '/agents/kanban/cards', undefined, 'bob')).body.data).toEqual([])
    expect((await call('POST', '/agents/kanban/cards', { title: 'x', assignee: 'agent_nope' })).status).toBe(400)
  })

  it('a stale revision answers 409 stale_revision and leaves the card', async () => {
    const { call } = await start()
    const card = (await call('POST', '/agents/kanban/cards', { title: 'A' })).body
    const first = await call('POST', `/agents/kanban/cards/${card.id}`, { title: 'B', revision: 1 })
    expect(first.body).toMatchObject({ title: 'B', revision: 2 })
    const stale = await call('POST', `/agents/kanban/cards/${card.id}`, { title: 'C', revision: 1 })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('stale_revision')
    expect((await call('GET', `/agents/kanban/cards/${card.id}`)).body.title).toBe('B')
  })

  it('move to done promotes the child in the same response; running is refused', async () => {
    const { call, agent } = await start()
    const parent = (await call('POST', '/agents/kanban/cards', { title: 'P', assignee: agent })).body
    const child = (await call('POST', '/agents/kanban/cards', { title: 'C', assignee: agent, parents: [parent.id] })).body
    expect((await call('POST', `/agents/kanban/cards/${child.id}/move`, { status: 'ready', revision: 1 })).status).toBe(409)
    expect((await call('POST', `/agents/kanban/cards/${parent.id}/move`, { status: 'running', revision: 1 })).status).toBe(400)
    const done = await call('POST', `/agents/kanban/cards/${parent.id}/move`, { status: 'done', summary: 'ok', revision: 1 })
    expect(done.status).toBe(200)
    expect(done.body.card).toMatchObject({ status: 'done', revision: 2 })
    expect(done.body.changed.map((c: any) => [c.id, c.status])).toEqual([[parent.id, 'done'], [child.id, 'ready']])
    expect((await call('GET', `/agents/kanban/cards/${child.id}`)).body.status).toBe('ready')
  })

  it('a parent cycle answers 400 parent_cycle', async () => {
    const { call } = await start()
    const a = (await call('POST', '/agents/kanban/cards', { title: 'A' })).body
    const b = (await call('POST', '/agents/kanban/cards', { title: 'B', parents: [a.id] })).body
    const cycle = await call('POST', `/agents/kanban/cards/${a.id}`, { parents: [b.id], revision: 1 })
    expect(cycle.status).toBe(400)
    expect(cycle.body.error.code).toBe('parent_cycle')
  })

  it('giving a ready card an open parent sends it back to todo', async () => {
    // Stays Ready for the edit: a real pass would start it at once.
    vi.spyOn(KanbanDispatcher.prototype, 'tick').mockResolvedValue([])
    const { call, agent } = await start()
    const parent = (await call('POST', '/agents/kanban/cards', { title: 'P', assignee: agent })).body
    const ready = (await call('POST', '/agents/kanban/cards', { title: 'R', assignee: agent, status: 'ready' })).body
    const res = await call('POST', `/agents/kanban/cards/${ready.id}`, { parents: [parent.id], revision: 1 })
    expect(res.body).toMatchObject({ status: 'todo', parents: [parent.id] })
  })

  it('a comment appends with author user and bumps the revision', async () => {
    const { call } = await start()
    const card = (await call('POST', '/agents/kanban/cards', { title: 'A' })).body
    const res = await call('POST', `/agents/kanban/cards/${card.id}/comments`, { text: 'hello' })
    expect(res.body.comments).toMatchObject([{ author: 'user', text: 'hello' }])
    expect(res.body.revision).toBe(2)
  })

  it('delete refuses a ready card but removes a triage one and detaches it from children', async () => {
    const { call, agent } = await start()
    const triage = (await call('POST', '/agents/kanban/cards', { title: 'T', status: 'triage' })).body
    expect(triage.status).toBe('triage')
    const child = (await call('POST', '/agents/kanban/cards', { title: 'C', parents: [triage.id] })).body
    const ready = (await call('POST', '/agents/kanban/cards', { title: 'R', assignee: agent, status: 'ready' })).body
    expect((await call('DELETE', `/agents/kanban/cards/${ready.id}`)).status).toBe(409)
    expect((await call('DELETE', `/agents/kanban/cards/${triage.id}`)).status).toBe(200)
    expect((await call('GET', `/agents/kanban/cards/${child.id}`)).body.parents).toEqual([])
  })

  it('the board hides archived cards unless asked', async () => {
    const { call } = await start()
    const card = (await call('POST', '/agents/kanban/cards', { title: 'A' })).body
    await call('POST', `/agents/kanban/cards/${card.id}/move`, { status: 'archived', revision: 1 })
    expect((await call('GET', '/agents/kanban/cards')).body.data).toEqual([])
    expect((await call('GET', '/agents/kanban/cards?include_archived=true')).body.data).toHaveLength(1)
  })

  it('keeps labels and a due day, and finds cards by them', async () => {
    const { call } = await start()
    const made = (await call('POST', '/agents/kanban/cards', { title: 'Fix login', body: 'The cookie expires', labels: [' Bug ', 'bug', 'web  app'], due_on: '2027-01-31' })).body
    expect(made).toMatchObject({ labels: ['Bug', 'web app'], due_on: '2027-01-31' })
    expect((await call('POST', '/agents/kanban/cards', { title: 'Plain' })).body).toMatchObject({ labels: [], due_on: null })
    const titles = async (query: string) => (await call('GET', `/agents/kanban/cards?${query}`)).body.data.map((c: { title: string }) => c.title)
    expect(await titles('label=bug')).toEqual(['Fix login'])
    expect(await titles('q=COOKIE+login')).toEqual(['Fix login'])
    expect(await titles('q=cookie+plain')).toEqual([])
    for (const bad of [{ labels: 'bug' }, { labels: [''] }, { labels: ['x'.repeat(31)] }, { due_on: '2027-02-30' }, { due_on: 'soon' }]) {
      expect((await call('POST', '/agents/kanban/cards', { title: 'X', ...bad })).status).toBe(400)
    }
    const cleared = (await call('POST', `/agents/kanban/cards/${made.id}`, { labels: [], due_on: null, revision: 1 })).body
    expect(cleared).toMatchObject({ labels: [], due_on: null, title: 'Fix login' })
  })
})

describe('byUrgency', () => {
  it('goes by priority, then the due day, then age', () => {
    const one = (id: string, priority: number, due_on: string | null | undefined, created_at: number) => ({ id, priority, due_on, created_at }) as KanbanCard
    const cards = [one('old', 0, undefined, 1), one('later', 0, '2027-03-01', 2), one('soon', 0, '2027-01-01', 3), one('first', 5, null, 4)]
    expect(cards.sort(byUrgency).map(c => c.id)).toEqual(['first', 'soon', 'later', 'old'])
  })
})
