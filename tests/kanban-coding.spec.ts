/**
 * Cards given straight to a coding tool: the words it is given, how a finished run moves the card, a busy or deleted
 * sandbox, sending a card back, and the routes that accept such a card.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { materializeAgent } from '../src/agent-records.ts'
import type { EnvironmentRecord } from '../src/environment-types.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { DirectError } from '../src/coding/direct.ts'
import { release, reserve, SandboxBusyError } from '../src/coding/run.ts'
import { kanbanCodingDeps } from '../src/gateway/kanban-coding.ts'
import { KanbanRoutes } from '../src/gateway/kanban.ts'
import { cardWire, type CardCoding, type KanbanCard } from '../src/kanban/card.ts'
import { codingTask, continuedRun, resultFromRun, type CodingCardDeps, type CodingCardResult } from '../src/kanban/coding.ts'
import { KanbanDispatcher } from '../src/kanban/dispatcher.ts'
import { moveCard } from '../src/kanban/machine.ts'
import { SelfContained } from '../src/self-contained.ts'
import { MemoryStore } from './support/memory-store.ts'

const ALICE = ownerId('alice')
const CODE: CardCoding = { tool: 'claude-code', environment_id: 'env_1' }

function card(id: string, over: Partial<KanbanCard> = {}): KanbanCard {
  return {
    id, title: `Add ${id}`, body: `details of ${id}`, priority: 0, status: 'ready', assignee: null, coding: CODE, waiting_for: null,
    parents: [], comments: [], runs: [], blocked_reason: null, scheduled_at: null, failures: 0, revision: 1, created_at: 1, updated_at: 1, ...over,
  }
}

const done = (over: Partial<CodingCardResult> = {}): CodingCardResult => ({ status: 'completed', answer: 'The login page is at /login.', changes: [{ path: 'login.tsx', added: 120, removed: 8 }], ...over })

/** A dispatcher with a fake coding runner: each `start` waits for the test to end its run. */
async function setup(cards: KanbanCard[], opts: { sandboxes?: Record<string, { busy: boolean; name: string } | undefined>; holdStart?: Promise<void> } = {}) {
  const store = new MemoryStore()
  await store.ensureOwner(ALICE)
  await store.agents.create(ALICE, { ...materializeAgent({ model: 'm' }), id: 'agent_a' })
  for (const c of cards) await store.kanbanCards.create(ALICE, c)
  const sandboxes: Record<string, { busy: boolean; name: string } | undefined> = opts.sandboxes ?? { env_1: { busy: false, name: 'Test sandbox' }, env_2: { busy: false, name: 'Other sandbox' } }
  const runs: Array<{ cardId: string; task: string; continueRunId: string | undefined; end: (result: CodingCardResult) => void; sessionId: string; runId: string }> = []
  let serial = 0
  const start = vi.fn(async (_owner: string, c: KanbanCard, task: string, continueRunId: string | undefined, _whole?: string) => {
    await opts.holdStart
    serial += 1
    let end!: (result: CodingCardResult) => void
    const result = new Promise<CodingCardResult>((resolve) => { end = resolve })
    const sessionId = continueRunId === undefined ? `sess_${String(serial)}` : (c.runs.find(r => r.external_run_id === continueRunId)?.session_id ?? 'sess_x')
    const run = { cardId: c.id, task, continueRunId, end, sessionId, runId: `run_${String(serial)}` }
    runs.push(run)
    // A tool that runs in the sandbox keeps it busy until it ends.
    const env = c.coding!.environment_id
    sandboxes[env] = { busy: true, name: sandboxes[env]?.name ?? 'sandbox' }
    void result.then(() => { sandboxes[env] = { busy: false, name: sandboxes[env]?.name ?? 'sandbox' } })
    return { sessionId, runId: run.runId, result }
  })
  const resultOf = vi.fn<CodingCardDeps['resultOf']>(async () => undefined)
  const stop = vi.fn<CodingCardDeps['stop']>(async () => undefined)
  const coding: CodingCardDeps = { busy: async (_owner, env) => sandboxes[env], start, stop, resultOf }
  const dispatcher = new KanbanDispatcher({ store, startCardSession: vi.fn(), isLive: () => false, coding, now: () => 100 })
  const get = async (id: string) => (await store.kanbanCards.get(ALICE, id))!
  return { store, dispatcher, start, runs, sandboxes, resultOf, stop, get }
}

describe('what the tool is given', () => {
  it('the whole card first, and only the owner\'s new comments once it is sent back', () => {
    const parent = card('schema', { status: 'done', runs: [{ id: 'r', session_id: '', started_at: 1, ended_at: 2, outcome: 'completed', summary: 'users table' }] })
    const first = card('login', { parents: ['schema'], comments: [{ id: 'c1', author: 'user', text: 'use the design tokens', created_at: 5 }, { id: 'c2', author: 'agent', text: 'internal note', created_at: 6 }] })
    const text = codingTask(first, [parent], false)
    expect(text).toContain('Add login')
    expect(text).toContain('details of login')
    expect(text).toContain('Add schema: users table')
    expect(text).toContain('use the design tokens')
    expect(text).not.toContain('internal note')
    expect(text).not.toMatch(/kanban_/u)

    const again = card('login', {
      coding: CODE,
      comments: [...first.comments, { id: 'c3', author: 'user', text: 'also add a logout button', created_at: 50 }],
      runs: [{ id: 'r1', session_id: 'sess_1', started_at: 10, ended_at: 40, outcome: 'review', summary: 'done', external_run_id: 'run_1', coding: CODE }, { id: 'r2', session_id: '', started_at: 60, ended_at: null, outcome: 'running', summary: null }],
    })
    expect(continuedRun(again)?.external_run_id).toBe('run_1')
    const next = codingTask(again, [], true)
    expect(next).toContain('also add a logout button')
    expect(next).not.toContain('use the design tokens')
    expect(next).not.toContain('details of login')
  })

  it('a changed tool or sandbox starts a new session', () => {
    const ran = card('a', { runs: [{ id: 'r1', session_id: 'sess_1', started_at: 1, ended_at: 2, outcome: 'review', summary: null, external_run_id: 'run_1', coding: CODE }] })
    expect(continuedRun(ran)?.external_run_id).toBe('run_1')
    expect(continuedRun({ ...ran, coding: { ...CODE, tool: 'codex' } })).toBeUndefined()
    expect(continuedRun({ ...ran, coding: { ...CODE, environment_id: 'env_2' } })).toBeUndefined()
    expect(continuedRun({ ...ran, coding: null })).toBeUndefined()
  })

  it('a record written before coding cards reads as no coding and nothing waited for', () => {
    const old = { ...card('old'), coding: undefined, waiting_for: undefined } as unknown as KanbanCard
    expect(cardWire(old)).toMatchObject({ coding: null, waiting_for: null })
    expect(continuedRun(old)).toBeUndefined()
  })
})

describe('coding cards in the dispatcher', () => {
  it('starts the tool with the whole card, and again with only the new comments when sent back', async () => {
    const w = await setup([card('a')])
    expect(await w.dispatcher.tick(ALICE)).toEqual(['a'])
    expect(w.runs[0]).toMatchObject({ cardId: 'a', continueRunId: undefined })
    expect(w.runs[0]!.task).toContain('details of a')
    expect(await w.get('a')).toMatchObject({ status: 'running', waiting_for: null, runs: [{ session_id: 'sess_1', external_run_id: 'run_1', coding: CODE, outcome: 'running' }] })
    w.runs[0]!.end(done())
    await w.dispatcher.whenIdle()

    // The owner sends it back: a comment, Ready, and the next run continues the same session.
    const reviewed = await w.get('a')
    const sentBack = { ...reviewed, comments: [{ id: 'c', author: 'user' as const, text: 'make the button blue', created_at: 150 }], status: 'ready' as const }
    await w.store.kanbanCards.update(ALICE, 'a', sentBack)
    await w.dispatcher.tick(ALICE)
    expect(w.runs[1]).toMatchObject({ continueRunId: 'run_1', sessionId: 'sess_1' })
    expect(w.runs[1]!.task).toContain('make the button blue')
    expect(w.runs[1]!.task).not.toContain('details of a')
  })

  it('an answer moves the card to review with its summary and files, never to done', async () => {
    const w = await setup([card('a')])
    await w.dispatcher.tick(ALICE)
    w.runs[0]!.end(done())
    await w.dispatcher.whenIdle()
    const after = await w.get('a')
    expect(after.status).toBe('review')
    expect(after.runs[0]).toMatchObject({ outcome: 'review', summary: 'The login page is at /login.', changes: [{ path: 'login.tsx', added: 120, removed: 8 }] })
  })

  it.each([
    ['limit', 'blocked'],
    ['signed_out', 'blocked'],
    ['other', 'ready'],
    ['timeout', 'ready'],
  ])('a %s failure moves the card to %s', async (failure, status) => {
    const w = await setup([card('a')])
    await w.dispatcher.tick(ALICE)
    w.runs[0]!.end({ status: 'failed', answer: '', failure, reason: 'Claude Code reached its 5-hour limit; it resets at 14:00.', changes: [] })
    await w.dispatcher.whenIdle()
    const after = await w.get('a')
    expect(after.status).toBe(status)
    expect(after.runs[0]).toMatchObject({ outcome: status === 'blocked' ? 'blocked' : 'failed', failure })
    if (status === 'blocked') expect(after).toMatchObject({ blocked_reason: 'Claude Code reached its 5-hour limit; it resets at 14:00.', failures: 0 })
    else expect(after.failures).toBe(1)
  })

  it('three ordinary failures in a row block the card', async () => {
    const w = await setup([card('a')])
    for (let i = 0; i < 3; i += 1) {
      await w.dispatcher.tick(ALICE)
      w.runs[i]!.end({ status: 'failed', answer: '', failure: 'timeout', reason: 'timed out', changes: [] })
      await w.dispatcher.whenIdle()
    }
    expect(await w.get('a')).toMatchObject({ status: 'blocked', failures: 3, blocked_reason: 'failed 3 times: timed out' })
  })

  it('stopped by the owner blocks the card with "Stopped"; a restart puts it back to ready and counts one failure', async () => {
    const w = await setup([card('a'), card('b', { coding: { ...CODE, environment_id: 'env_2' } })])
    await w.dispatcher.tick(ALICE)
    w.runs[0]!.end({ status: 'cancelled', answer: '', changes: [] })
    await vi.waitFor(async () => { expect((await w.get('a')).status).toBe('blocked') })
    w.runs[1]!.end({ status: 'interrupted', answer: '', changes: [] })
    await vi.waitFor(async () => { expect((await w.get('b')).status).toBe('ready') })
    await w.dispatcher.whenIdle()
    expect(await w.get('a')).toMatchObject({ status: 'blocked', blocked_reason: 'Stopped' })
    expect(await w.get('b')).toMatchObject({ status: 'ready', failures: 1 })
  })

  it('a card whose run keeps being cut off (it takes the API down) is blocked after three interruptions in a row', async () => {
    const w = await setup([card('a')])
    for (let i = 0; i < 3; i += 1) {
      await w.dispatcher.tick(ALICE)
      w.runs[i]!.end({ status: 'interrupted', answer: '', changes: [] })
      await w.dispatcher.whenIdle()
    }
    expect(await w.get('a')).toMatchObject({ status: 'blocked', failures: 3, blocked_reason: expect.stringContaining('failed 3 times') })
  })

  it('a busy sandbox keeps the card ready, says which, and counts no failure', async () => {
    const w = await setup([card('a')], { sandboxes: { env_1: { busy: true, name: 'Test sandbox' } } })
    expect(await w.dispatcher.tick(ALICE)).toEqual([])
    expect(await w.get('a')).toMatchObject({ status: 'ready', waiting_for: 'Test sandbox', failures: 0, runs: [] })
    const revision = (await w.get('a')).revision
    await w.dispatcher.tick(ALICE)
    expect((await w.get('a')).revision).toBe(revision)

    // Taken between the check and the start: the same, and nothing is counted.
    w.sandboxes.env_1 = { busy: false, name: 'Test sandbox' }
    w.start.mockRejectedValueOnce(new SandboxBusyError('claude-code'))
    expect(await w.dispatcher.tick(ALICE)).toEqual([])
    expect(await w.get('a')).toMatchObject({ status: 'ready', waiting_for: 'Test sandbox', failures: 0 })
    w.start.mockRejectedValueOnce(new DirectError(409, 'sandbox_busy', 'busy'))
    await w.dispatcher.tick(ALICE)
    expect(await w.get('a')).toMatchObject({ status: 'ready', failures: 0 })

    // Free again: it starts, and the note is gone.
    expect(await w.dispatcher.tick(ALICE)).toEqual(['a'])
    expect(await w.get('a')).toMatchObject({ status: 'running', waiting_for: null })
  })

  it('two cards on one sandbox run one after the other without waiting for the tick', async () => {
    const w = await setup([card('a', { priority: 1 }), card('b')])
    expect(await w.dispatcher.tick(ALICE)).toEqual(['a'])
    expect(await w.get('b')).toMatchObject({ status: 'ready', waiting_for: 'Test sandbox' })
    expect(w.runs).toHaveLength(1)
    w.runs[0]!.end(done())
    // No tick in between: the end of the first run starts the second.
    await vi.waitFor(() => { expect(w.runs.map(run => run.cardId)).toEqual(['a', 'b']) })
    expect(await w.get('a')).toMatchObject({ status: 'review' })
    expect(await w.get('b')).toMatchObject({ status: 'running', waiting_for: null })
    w.runs[1]!.end(done())
    await w.dispatcher.whenIdle()
    expect(await w.get('b')).toMatchObject({ status: 'review' })
  })

  it('a card the owner moved, edited or deleted meanwhile is not changed by the late result', async () => {
    const w = await setup([card('moved'), card('deleted', { coding: { ...CODE, environment_id: 'env_2' } })])
    await w.dispatcher.tick(ALICE)
    // The owner moves one card to Blocked and deletes the other (it is archived first).
    const all = (await w.store.kanbanCards.list(ALICE, { limit: 10, order: 'asc' })).data
    const blocked = moveCard(all, all.find(c => c.id === 'moved')!, 'blocked', { reason: 'wait for design', now: 120 })
    await w.store.kanbanCards.update(ALICE, 'moved', blocked[0]!)
    await w.store.kanbanCards.delete(ALICE, 'deleted')
    w.runs[0]!.end(done())
    w.runs[1]!.end(done())
    await w.dispatcher.whenIdle()
    expect(await w.get('moved')).toMatchObject({ status: 'blocked', blocked_reason: 'wait for design' })
    expect(await w.store.kanbanCards.get(ALICE, 'deleted')).toBeUndefined()
  })

  it('a deleted sandbox blocks the card with that reason and is not retried', async () => {
    const w = await setup([card('a')], { sandboxes: { env_1: undefined } })
    expect(await w.dispatcher.tick(ALICE)).toEqual([])
    const after = await w.get('a')
    expect(after).toMatchObject({ status: 'blocked', failures: 0 })
    expect(after.blocked_reason).toMatch(/sandbox of this card was deleted/u)
    await w.dispatcher.tick(ALICE)
    expect(w.start).not.toHaveBeenCalled()
  })

  it('a tool that is not signed in blocks the card at once', async () => {
    const w = await setup([card('a')])
    w.start.mockRejectedValueOnce(new DirectError(409, 'not_signed_in', 'Claude Code is not signed in.'))
    await w.dispatcher.tick(ALICE)
    expect(await w.get('a')).toMatchObject({ status: 'blocked', blocked_reason: 'Claude Code is not signed in.', failures: 0 })
  })

  it('after a restart the card continues its session, or is settled when the run had finished', async () => {
    const running = (id: string, env: string, runId: string): KanbanCard => card(id, {
      status: 'running',
      coding: { ...CODE, environment_id: env },
      runs: [{ id: `kr_${id}`, session_id: `sess_${id}`, started_at: 5, ended_at: null, outcome: 'running', summary: null, external_run_id: runId, coding: { ...CODE, environment_id: env } }],
    })
    const w = await setup([running('cut', 'env_1', 'run_cut'), running('finished', 'env_2', 'run_fin')])
    w.resultOf.mockImplementation(async (_owner, _session, runId) => (runId === 'run_fin' ? done() : { status: 'interrupted', answer: '', changes: [] }))
    await w.dispatcher.reclaim()
    expect(await w.get('finished')).toMatchObject({ status: 'review', runs: [{ summary: 'The login page is at /login.' }] })
    expect(await w.get('cut')).toMatchObject({ status: 'ready', failures: 1 })
    // The next run resumes the tool's own session in the same chat.
    await w.dispatcher.tick(ALICE)
    expect(w.runs.at(-1)).toMatchObject({ cardId: 'cut', continueRunId: 'run_cut', sessionId: 'sess_cut' })
  })

  it('a continuation also carries the whole card, for the case the tool\'s own session is gone', async () => {
    const earlier = card('a', { body: 'details of a', runs: [{ id: 'r1', session_id: 'sess_1', started_at: 1, ended_at: 2, outcome: 'review', summary: 'x', external_run_id: 'run_1', coding: CODE }], comments: [{ id: 'c', author: 'user', text: 'use blue', created_at: 50 }] })
    const w = await setup([earlier])
    await w.dispatcher.tick(ALICE)
    const [, , task, continueRunId, whole] = w.start.mock.calls[0]!
    expect([continueRunId, task.includes('asks for more'), whole?.includes('details of a')]).toEqual(['run_1', true, true])
  })

  it('starts over with the whole card when the earlier chat is gone', async () => {
    const earlier = card('a', { runs: [{ id: 'r1', session_id: 'sess_gone', started_at: 1, ended_at: 2, outcome: 'review', summary: 'x', external_run_id: 'run_gone', coding: CODE }], comments: [{ id: 'c', author: 'user', text: 'more please', created_at: 50 }] })
    const w = await setup([earlier])
    w.start.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'continue_lost' }))
    await w.dispatcher.tick(ALICE)
    expect(w.start.mock.calls.map(call => [call[3], call[2].includes('details of a')])).toEqual([['run_gone', false], [undefined, true]])
  })

  it('maps a stored run to a result', () => {
    const base = { id: 'r', object: 'external_run' as const, session_id: 's', name: 'Claude Code', provider: 'claude-code' as const, prompt: 'p', created_at: 1 }
    expect(resultFromRun({ ...base, status: 'completed', answer: 'ok', changes: [{ path: 'a', added: 1, removed: 0 }] })).toEqual({ status: 'completed', answer: 'ok', changes: [{ path: 'a', added: 1, removed: 0 }] })
    expect(resultFromRun({ ...base, status: 'failed', failure: 'limit', error: 'limit reached' })).toEqual({ status: 'failed', answer: '', failure: 'limit', reason: 'limit reached', changes: [] })
    expect(resultFromRun({ ...base, status: 'running' }).status).toBe('interrupted')
  })
})

describe('a start that can never work', () => {
  it('blocks the card at once with its message, not after three runs', async () => {
    const w = await setup([card('a')])
    w.start.mockRejectedValueOnce(Object.assign(new Error('Field "agent" or "agent_id" is required'), { status: 400, code: 'bad_request' }))
    await w.dispatcher.tick(ALICE)
    expect(await w.get('a')).toMatchObject({ status: 'blocked', blocked_reason: 'Field "agent" or "agent_id" is required', failures: 0 })
  })

  it('still counts a server-side start failure, and a busy sandbox just waits', async () => {
    const w = await setup([card('a')])
    w.start.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 502, code: 'coding_start_failed' }))
    await w.dispatcher.tick(ALICE)
    expect(await w.get('a')).toMatchObject({ status: 'ready', failures: 1 })
  })
})

describe('a run nobody wants', () => {
  it('is stopped when the owner moved the card while the run was being started', async () => {
    let release!: () => void
    const w = await setup([card('a')], { holdStart: new Promise<void>((resolve) => { release = resolve }) })
    const ticking = w.dispatcher.tick(ALICE)
    // The card is claimed (In progress) and the tool is starting; the owner moves it away.
    await vi.waitFor(async () => { expect((await w.get('a')).status).toBe('running') })
    const current = await w.get('a')
    await w.store.kanbanCards.update(ALICE, 'a', { ...moveCard([current], current, 'blocked', { reason: 'not now', now: 100 })[0]! })
    release()
    await ticking
    expect(w.stop).toHaveBeenCalledExactlyOnceWith(ALICE, 'sess_1', 'run_1')
    expect(await w.get('a')).toMatchObject({ status: 'blocked', blocked_reason: 'not now' })
    w.runs[0]!.end({ status: 'cancelled', answer: '', reason: 'Stopped', changes: [] })
    await w.dispatcher.whenIdle()
    expect(await w.get('a')).toMatchObject({ status: 'blocked', blocked_reason: 'not now' })
  })

  it('is stopped when the card was deleted while it started, and kept when nothing changed', async () => {
    let release!: () => void
    const w = await setup([card('a')], { holdStart: new Promise<void>((resolve) => { release = resolve }) })
    const ticking = w.dispatcher.tick(ALICE)
    await vi.waitFor(async () => { expect((await w.get('a')).status).toBe('running') })
    await w.store.kanbanCards.delete(ALICE, 'a')
    release()
    await ticking
    expect(w.stop).toHaveBeenCalledOnce()

    const fine = await setup([card('b')])
    await fine.dispatcher.tick(ALICE)
    expect(fine.stop).not.toHaveBeenCalled()
  })
})

describe('coding card routes', () => {
  const servers: Server[] = []
  afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) }))) })

  async function boot() {
    const store = new MemoryStore()
    for (const name of ['alice', 'bob']) await store.ensureOwner(ownerId(name))
    await store.agents.create(ALICE, { ...materializeAgent({ model: 'm' }), id: 'agent_a' })
    const sandbox = (id: string): EnvironmentRecord => ({ id, object: 'environment', status: 'connected', provider: 'sandbox', provider_metadata: { sandbox_id: `sb_${id}`, name: `Sandbox ${id}` }, created_at: 1 })
    await store.environments.create(ALICE, sandbox('env_1'))
    await store.environments.create(ownerId('bob'), sandbox('env_bob'))
    const stop = vi.fn(async () => undefined)
    const routes = new KanbanRoutes({ store, outside: new SelfContained([], () => undefined) } as never, () => Promise.resolve([]), { tools: () => ['claude-code', 'codex'], stop }).routes()
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://x')
      for (const route of routes) {
        const names = [...route.pattern.matchAll(/:(\w+)/gu)].map(match => match[1]!)
        const match = new RegExp(`^${route.pattern.replaceAll(/:\w+/gu, '([^/]+)')}$`, 'u').exec(url.pathname.replace(/^\/v1/u, ''))
        if (route.method === req.method && match !== null) {
          const params = Object.fromEntries(names.map((name, index) => [name, match[index + 1]!]))
          void route.handler(req, res, url, params, { owner: ownerId(String(req.headers['x-owner'])) } as never)
          return
        }
      }
      res.statusCode = 404
      res.end('{}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const call = async (method: string, path: string, body?: unknown, owner = 'alice') => {
      const res = await fetch(`${origin}/v1${path}`, { method, headers: { 'x-owner': owner, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: res.status, body: await res.json() as any }
    }
    return { call, store, stop }
  }

  /** A coding card the dispatcher is running: its chat and the tool's run are on the card. */
  async function running(store: MemoryStore, id: string, coding: CardCoding = CODE): Promise<void> {
    await store.kanbanCards.create(ALICE, card(id, { status: 'running', coding, runs: [{ id: 'kr_1', session_id: 'sess_1', started_at: 1, ended_at: null, outcome: 'running', summary: null, external_run_id: 'run_1', coding }] }))
  }

  it('stops the run when the owner moves the card out of In progress; the card keeps the move', async () => {
    const { call, store, stop } = await boot()
    await running(store, 'a')
    const moved = await call('POST', '/agents/kanban/cards/a/move', { status: 'blocked', reason: 'not now', revision: 1 })
    expect(moved).toMatchObject({ status: 200, body: { card: { status: 'blocked' } } })
    expect(stop).toHaveBeenCalledExactlyOnceWith(ALICE, 'sess_1', 'run_1')
  })

  it('stops the run when the owner changes the tool or the sandbox, but not for other edits', async () => {
    const { call, store, stop } = await boot()
    await running(store, 'a')
    expect((await call('POST', '/agents/kanban/cards/a', { title: 'Renamed', revision: 1 })).status).toBe(200)
    expect((await call('POST', '/agents/kanban/cards/a', { coding: CODE, revision: 2 })).status).toBe(200)
    expect(stop).not.toHaveBeenCalled()
    const changed = await call('POST', '/agents/kanban/cards/a', { coding: { tool: 'codex', environment_id: 'env_1' }, revision: 3 })
    expect(changed).toMatchObject({ status: 200, body: { coding: { tool: 'codex', environment_id: 'env_1' } } })
    expect(stop).toHaveBeenCalledExactlyOnceWith(ALICE, 'sess_1', 'run_1')
  })

  it('leaves a card that is not running, or an agent card, alone', async () => {
    const { call, store, stop } = await boot()
    await store.kanbanCards.create(ALICE, card('idle', { status: 'review', runs: [{ id: 'kr_1', session_id: 'sess_1', started_at: 1, ended_at: 2, outcome: 'review', summary: null, external_run_id: 'run_1', coding: CODE }] }))
    expect((await call('POST', '/agents/kanban/cards/idle/move', { status: 'ready', revision: 1 })).status).toBe(200)
    expect(stop).not.toHaveBeenCalled()
  })

  it('refuses coding and an agent together, an unknown tool, and another owner\'s sandbox', async () => {
    const { call } = await boot()
    const coding = { tool: 'claude-code', environment_id: 'env_1' }
    const both = await call('POST', '/agents/kanban/cards', { title: 'x', assignee: 'agent_a', coding })
    expect([both.status, both.body.error.code]).toEqual([400, 'coding_and_assignee'])
    const unknown = await call('POST', '/agents/kanban/cards', { title: 'x', coding: { tool: 'opencode', environment_id: 'env_1' } })
    expect([unknown.status, unknown.body.error.code]).toEqual([400, 'coding_tool_unknown'])
    const foreign = await call('POST', '/agents/kanban/cards', { title: 'x', coding: { tool: 'codex', environment_id: 'env_bob' } })
    expect([foreign.status, foreign.body.error.code]).toEqual([400, 'sandbox_not_found'])
    expect((await call('POST', '/agents/kanban/cards', { title: 'x', coding: { tool: 'codex' } })).status).toBe(400)

    const made = await call('POST', '/agents/kanban/cards', { title: 'Login', coding, status: 'ready' })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ status: 'ready', coding, assignee: null, waiting_for: null })
    // Giving a coding card an agent, or an agent card a coding tool, is refused on edit too, unless the other is cleared.
    expect((await call('POST', `/agents/kanban/cards/${made.body.id}`, { assignee: 'agent_a', revision: 1 })).body.error.code).toBe('coding_and_assignee')
    const swapped = await call('POST', `/agents/kanban/cards/${made.body.id}`, { assignee: 'agent_a', coding: null, revision: 1 })
    expect(swapped.body).toMatchObject({ assignee: 'agent_a', coding: null })
  })

  it('send back saves the comment and moves the card to ready once per revision, for agent cards too', async () => {
    const { call, store } = await boot()
    const coding = { tool: 'codex', environment_id: 'env_1' }
    const mine = (await call('POST', '/agents/kanban/cards', { title: 'Login', coding })).body
    const agent = (await call('POST', '/agents/kanban/cards', { title: 'Report', assignee: 'agent_a' })).body
    // A card that is not waiting for the owner cannot be sent back.
    const early = await call('POST', `/agents/kanban/cards/${mine.id}/send-back`, { text: 'again', revision: mine.revision })
    expect([early.status, early.body.error.code]).toEqual([409, 'not_waiting'])

    for (const [id, status] of [[mine.id, 'review'], [agent.id, 'blocked']] as const) {
      const current = (await store.kanbanCards.get(ALICE, id))!
      await store.kanbanCards.update(ALICE, id, { ...current, status, runs: [{ id: 'r1', session_id: 's', started_at: 1, ended_at: 2, outcome: status, summary: null }], revision: current.revision + 1 })
    }
    for (const id of [mine.id, agent.id]) {
      const current = (await call('GET', `/agents/kanban/cards/${id}`)).body
      const sent = await call('POST', `/agents/kanban/cards/${id}/send-back`, { text: '  make it blue  ', revision: current.revision })
      expect(sent.status).toBe(200)
      expect(sent.body.card).toMatchObject({ status: 'ready', comments: [{ author: 'user', text: 'make it blue' }], runs: [{ sent_back: true }], revision: current.revision + 1 })
      const again = await call('POST', `/agents/kanban/cards/${id}/send-back`, { text: 'again', revision: current.revision })
      expect([again.status, again.body.error.code]).toEqual([409, 'stale_revision'])
    }
    expect((await call('POST', `/agents/kanban/cards/${mine.id}/send-back`, { text: '', revision: 9 })).status).toBe(400)
    // A card from before coding cards is served with null for both new fields.
    const legacy = { ...(await store.kanbanCards.get(ALICE, agent.id))!, coding: undefined, waiting_for: undefined } as unknown as KanbanCard
    await store.kanbanCards.update(ALICE, agent.id, legacy)
    expect((await call('GET', `/agents/kanban/cards/${agent.id}`)).body).toMatchObject({ coding: null, waiting_for: null })
  })
})

describe('the gateway side of coding cards', () => {
  const env = (id: string, over: Partial<EnvironmentRecord> = {}): EnvironmentRecord => ({ id, object: 'environment', status: 'connected', provider: 'sandbox', provider_metadata: { sandbox_id: `sb_${id}`, name: 'Test sandbox' }, created_at: 1, ...over })

  it('tells a busy, a free, a still-starting and a gone sandbox apart', async () => {
    const store = new MemoryStore()
    await store.ensureOwner(ALICE)
    await store.environments.create(ALICE, env('busy'))
    await store.environments.create(ALICE, env('pending', { status: 'pending', provider_metadata: { name: 'New one' } }))
    await store.environments.create(ALICE, env('failed', { status: 'failed', provider_metadata: {} }))
    await store.environments.create(ALICE, env('local', { provider: 'local' }))
    const deps = kanbanCodingDeps({ store: () => store, direct: {} as never, createChat: vi.fn(), discardChat: vi.fn() })
    expect(await deps.busy(ALICE, 'busy')).toEqual({ busy: false, name: 'Test sandbox' })
    reserve('sb_busy', { tool: 'claude-code' })
    try {
      expect(await deps.busy(ALICE, 'busy')).toEqual({ busy: true, name: 'Test sandbox' })
    } finally {
      release('sb_busy')
    }
    expect(await deps.busy(ALICE, 'pending')).toEqual({ busy: true, name: 'New one' })
    for (const gone of ['failed', 'local', 'missing']) expect(await deps.busy(ALICE, gone)).toBeUndefined()
  })

  it('a card whose earlier chat is gone cannot be continued there', async () => {
    const store = new MemoryStore()
    await store.ensureOwner(ALICE)
    const createChat = vi.fn()
    const deps = kanbanCodingDeps({ store: () => store, direct: {} as never, createChat, discardChat: vi.fn() })
    const earlier = card('a', { runs: [{ id: 'r1', session_id: 'sess_gone', started_at: 1, ended_at: 2, outcome: 'review', summary: null, external_run_id: 'run_1', coding: CODE }] })
    await expect(deps.start(ALICE, earlier, 'more', 'run_1')).rejects.toMatchObject({ code: 'continue_lost' })
    expect(createChat).not.toHaveBeenCalled()
  })
})
