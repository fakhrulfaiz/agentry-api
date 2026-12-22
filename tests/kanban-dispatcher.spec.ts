/**
 * Kanban dispatcher: claim, settle, failure limit, missing agent, reclaim, one card per agent.
 */

import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { materializeAgent } from '../src/agent-records.ts'
import { createBlankBot, updateBotProfile } from '../src/bot-records.ts'
import type { KanbanCard } from '../src/kanban/card.ts'
import { KanbanDispatcher, buildCardPrompt, type CardSession } from '../src/kanban/dispatcher.ts'
import { MemoryStore } from './support/memory-store.ts'

const ALICE = ownerId('alice')

function card(id: string, over: Partial<KanbanCard> = {}): KanbanCard {
  return {
    id, title: id, body: `do ${id}`, priority: 0, status: 'ready', assignee: 'agent_a', parents: [], comments: [], runs: [],
    coding: null, waiting_for: null, blocked_reason: null, scheduled_at: null, failures: 0, revision: 1, created_at: 1, updated_at: 1, ...over,
  }
}

async function setup(cards: KanbanCard[], opts: { agent?: boolean } = {}) {
  const store = new MemoryStore()
  await store.ensureOwner(ALICE)
  if (opts.agent !== false) await store.agents.create(ALICE, { ...materializeAgent({ model: 'm' }), id: 'agent_a' })
  for (const c of cards) await store.kanbanCards.create(ALICE, c)
  const sessions: { card: string; resolve: (v: 'idle' | 'failed') => void }[] = []
  const beganWith: (string | undefined)[] = []
  const start = vi.fn(async (_owner: string, c: KanbanCard): Promise<CardSession> => {
    let resolve!: (v: 'idle' | 'failed') => void
    const settled = new Promise<'idle' | 'failed'>(r => { resolve = r })
    sessions.push({ card: c.id, resolve })
    // The chat's id is on the run before the model gets its prompt (the card tools match on it).
    return { sessionId: `sess_${c.id}`, settled, begin: async () => { beganWith.push((await store.kanbanCards.get(ALICE, c.id))?.runs.at(-1)?.session_id) } }
  })
  const live = new Set<string>()
  const watched = new Map<string, Promise<'idle' | 'failed'>>()
  const discarded: string[] = []
  const dispatcher = new KanbanDispatcher({ store, startCardSession: start, discardCardSession: async (_owner, id) => { discarded.push(id) }, isLive: id => live.has(id), watchSession: id => watched.get(id) ?? new Promise(() => undefined), now: () => 100 })
  const get = async (id: string) => (await store.kanbanCards.get(ALICE, id))!
  return { store, start, sessions, dispatcher, get, live, watched, beganWith, discarded }
}

describe('KanbanDispatcher', () => {
  it('a ready assigned card is claimed and runs once per tick', async () => {
    const { dispatcher, start, get } = await setup([card('a')])
    expect(await dispatcher.tick(ALICE)).toEqual(['a'])
    expect(await get('a')).toMatchObject({ status: 'running', runs: [{ session_id: 'sess_a', outcome: 'running', started_at: 100 }] })
    expect(await dispatcher.tick(ALICE)).toEqual([])
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('settling idle without a report moves the card to review', async () => {
    const { dispatcher, sessions, get } = await setup([card('a')])
    await dispatcher.tick(ALICE)
    sessions[0]!.resolve('idle')
    await dispatcher.whenIdle()
    expect(await get('a')).toMatchObject({ status: 'review', runs: [{ outcome: 'review' }] })
  })

  it('a card the agent already finished is left alone when the chat settles', async () => {
    const { dispatcher, sessions, get, store } = await setup([card('a'), card('b', { status: 'todo', parents: ['a'] })])
    await dispatcher.tick(ALICE)
    const { moveCard } = await import('../src/kanban/machine.ts')
    const all = (await store.kanbanCards.list(ALICE, { limit: 50, order: 'asc' })).data
    const changed = moveCard(all, all.find(c => c.id === 'a')!, 'done', { summary: 'ok', now: 101 })
    for (const c of changed) await store.kanbanCards.update(ALICE, c.id, c)
    sessions[0]!.resolve('idle')
    await dispatcher.whenIdle()
    expect((await get('a')).status).toBe('done')
    expect((await get('b')).status).toBe('ready')
  })

  it('three failed starts block the card', async () => {
    const { dispatcher, start, get } = await setup([card('a')])
    start.mockRejectedValue(new Error('no sandbox'))
    await dispatcher.tick(ALICE)
    expect(await get('a')).toMatchObject({ status: 'ready', failures: 1 })
    await dispatcher.tick(ALICE)
    await dispatcher.tick(ALICE)
    expect(await get('a')).toMatchObject({ status: 'blocked', failures: 3 })
    expect((await get('a')).blocked_reason).toContain('no sandbox')
  })

  it('a chat that fails counts as a failure', async () => {
    const { dispatcher, sessions, get } = await setup([card('a')])
    await dispatcher.tick(ALICE)
    sessions[0]!.resolve('failed')
    await dispatcher.whenIdle()
    expect(await get('a')).toMatchObject({ status: 'ready', failures: 1, runs: [{ outcome: 'failed' }] })
  })

  it('a missing agent blocks with agent_missing and never starts a chat', async () => {
    const { dispatcher, start, get } = await setup([card('a')], { agent: false })
    expect(await dispatcher.tick(ALICE)).toEqual([])
    expect(await get('a')).toMatchObject({ status: 'blocked', blocked_reason: 'agent_missing' })
    expect(start).not.toHaveBeenCalled()
  })

  it('a paused bot\'s card waits in ready, saying why, and starts once the bot is resumed', async () => {
    const { dispatcher, start, get, store } = await setup([])
    const bot = await createBlankBot(store, ALICE, { model: 'm', name: 'Ada' })
    await updateBotProfile(store, ALICE, bot.id, { presence: 'paused' })
    await store.kanbanCards.create(ALICE, card('a', { assignee: bot.id }))
    expect(await dispatcher.tick(ALICE)).toEqual([])
    expect(await get('a')).toMatchObject({ status: 'ready', waiting_for: 'Ada (paused)', failures: 0 })
    expect(start).not.toHaveBeenCalled()
    await updateBotProfile(store, ALICE, bot.id, { presence: 'available' })
    expect(await dispatcher.tick(ALICE)).toEqual(['a'])
    expect(await get('a')).toMatchObject({ status: 'running', waiting_for: null })
  })

  it('reclaim returns a running card with no live session to ready, without a failure', async () => {
    const running = card('a', { status: 'running', runs: [{ id: 'r', session_id: 'sess_a', started_at: 1, ended_at: null, outcome: 'running', summary: null }] })
    const { dispatcher, get, live } = await setup([running, card('b', { status: 'running', runs: [{ id: 'r2', session_id: 'sess_b', started_at: 1, ended_at: null, outcome: 'running', summary: null }] })])
    live.add('sess_b')
    await dispatcher.reclaim()
    expect(await get('a')).toMatchObject({ status: 'ready', failures: 0, runs: [{ outcome: 'reclaimed' }] })
    expect((await get('b')).status).toBe('running')
  })

  it('reclaim returns a card to ready when its chat came back with nothing going on', async () => {
    const run = (session_id: string) => [{ id: `r_${session_id}`, session_id, started_at: 1, ended_at: null, outcome: 'running' as const, summary: null }]
    const { store, get } = await setup([card('a', { status: 'running', runs: run('sess_a') }), card('b', { status: 'running', runs: run('sess_b') })])
    const dispatcher = new KanbanDispatcher({ store, startCardSession: vi.fn(), isLive: () => true, isQuiet: id => id === 'sess_a', watchSession: () => new Promise(() => undefined), now: () => 100 })
    await dispatcher.reclaim()
    expect(await get('a')).toMatchObject({ status: 'ready', failures: 0, runs: [{ outcome: 'reclaimed' }] })
    expect((await get('b')).status).toBe('running')
  })

  it('an unassigned ready card is skipped, and one agent runs one card at a time', async () => {
    const { dispatcher, start, get } = await setup([card('a', { assignee: null }), card('b'), card('c')])
    expect(await dispatcher.tick(ALICE)).toEqual(['b'])
    expect((await get('c')).status).toBe('ready')
    expect((await get('a')).status).toBe('ready')
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('higher priority starts first', async () => {
    const { dispatcher } = await setup([card('a', { priority: 0 }), card('b', { priority: 5 })])
    expect(await dispatcher.tick(ALICE)).toEqual(['b'])
  })
})

describe('KanbanDispatcher restart and ordering', () => {
  it('the chat id is on the run before the prompt is sent', async () => {
    const { dispatcher, beganWith } = await setup([card('a')])
    await dispatcher.tick(ALICE)
    expect(beganWith).toEqual(['sess_a'])
  })

  it('reclaim re-watches a chat that is still live and sends the card to review when it ends', async () => {
    const running = card('a', { status: 'running', runs: [{ id: 'r', session_id: 'sess_a', started_at: 1, ended_at: null, outcome: 'running', summary: null }] })
    const { dispatcher, get, live, watched } = await setup([running])
    live.add('sess_a')
    watched.set('sess_a', Promise.resolve('idle'))
    await dispatcher.reclaim()
    await dispatcher.whenIdle()
    expect(await get('a')).toMatchObject({ status: 'review', runs: [{ outcome: 'review' }] })
  })

  it('reclaim moves a card whose parent was reopened to todo instead of leaving it running', async () => {
    const running = card('a', { status: 'running', parents: ['p'], runs: [{ id: 'r', session_id: 'sess_a', started_at: 1, ended_at: null, outcome: 'running', summary: null }] })
    const { dispatcher, get } = await setup([card('p', { status: 'todo' }), running])
    await dispatcher.reclaim()
    expect(await get('a')).toMatchObject({ status: 'todo', runs: [{ outcome: 'reclaimed' }] })
  })
})

describe('KanbanDispatcher scheduled, failed and orphaned', () => {
  it('a scheduled card whose time has come starts; a later one waits', async () => {
    const { dispatcher, get } = await setup([card('a', { status: 'scheduled', scheduled_at: 100 }), card('b', { status: 'scheduled', scheduled_at: 101 })])
    await dispatcher.tickAll()
    expect(await get('a')).toMatchObject({ status: 'running', scheduled_at: null })
    expect((await get('b')).status).toBe('scheduled')
  })

  it('a due scheduled card with an open parent goes to todo', async () => {
    const { dispatcher, get } = await setup([card('p', { status: 'todo' }), card('a', { status: 'scheduled', scheduled_at: 50, parents: ['p'] })])
    await dispatcher.tick(ALICE)
    expect(await get('a')).toMatchObject({ status: 'todo', scheduled_at: null })
  })

  it('a failed chat whose parent was reopened waits in todo', async () => {
    const { dispatcher, sessions, get, store } = await setup([card('p', { status: 'done' }), card('a', { parents: ['p'] })])
    await dispatcher.tick(ALICE)
    await store.kanbanCards.update(ALICE, 'p', { ...(await get('p')), status: 'todo' })
    sessions[0]!.resolve('failed')
    await dispatcher.whenIdle()
    expect(await get('a')).toMatchObject({ status: 'todo', failures: 1 })
  })

  it('a chat whose prompt cannot be sent is discarded and unlinked', async () => {
    const { dispatcher, start, get, discarded } = await setup([card('a')])
    start.mockResolvedValue({ sessionId: 'sess_a', settled: new Promise(() => undefined), begin: async () => { throw new Error('limit') } })
    await dispatcher.tick(ALICE)
    expect(discarded).toEqual(['sess_a'])
    expect(await get('a')).toMatchObject({ status: 'ready', failures: 1, runs: [{ session_id: '', outcome: 'failed' }] })
  })
})

describe('buildCardPrompt', () => {
  it('includes the title, body, parent summaries and user comments', () => {
    const parent = card('p', { status: 'done', title: 'Schema', runs: [{ id: 'r', session_id: 's', started_at: 1, ended_at: 2, outcome: 'completed', summary: 'users table' }] })
    const child = card('c', { title: 'API', body: 'build it', parents: ['p'], comments: [{ id: 'k', author: 'user', text: 'use REST', created_at: 1 }] })
    const text = buildCardPrompt(child, [parent])
    expect(text).toContain('API')
    expect(text).toContain('build it')
    expect(text).toContain('Schema')
    expect(text).toContain('users table')
    expect(text).toContain('use REST')
    expect(text).toContain('kanban_complete')
  })
})
