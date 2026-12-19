/**
 * The card chat's tools: kanban_complete, kanban_block and kanban_comment act on the card whose run is this chat.
 */

import { describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import type { KanbanCard } from '../src/kanban/card.ts'
import { OwnerLock } from '../src/kanban/lock.ts'
import { mountKanbanTools, runKanbanTool } from '../src/mount-kanban-tools.ts'
import { MemoryStore } from './support/memory-store.ts'

const ALICE = ownerId('alice')

function card(id: string, over: Partial<KanbanCard> = {}): KanbanCard {
  return {
    id, title: id, body: '', priority: 0, status: 'running', assignee: 'agent_a', parents: [], comments: [],
    runs: [{ id: 'r', session_id: 'sess_1', started_at: 1, ended_at: null, outcome: 'running', summary: null }],
    coding: null, waiting_for: null, blocked_reason: null, scheduled_at: null, failures: 0, revision: 1, created_at: 1, updated_at: 1, ...over,
  }
}

async function setup(cards: KanbanCard[]) {
  const store = new MemoryStore()
  await store.ensureOwner(ALICE)
  for (const c of cards) await store.kanbanCards.create(ALICE, c)
  const deps = { owner: ALICE, store, cardId: 'a', sessionId: 'sess_1', lock: new OwnerLock() }
  return { store, deps }
}

describe('kanban tools', () => {
  it('kanban_complete moves the card to done with the summary and promotes the child', async () => {
    const { store, deps } = await setup([card('a'), card('b', { status: 'todo', parents: ['a'], runs: [] })])
    const result = await runKanbanTool(deps, 'kanban_complete', { summary: 'shipped' })
    expect(result).toMatchObject({ ok: true })
    expect(await store.kanbanCards.get(ALICE, 'a')).toMatchObject({ status: 'done', runs: [{ outcome: 'completed', summary: 'shipped' }] })
    expect((await store.kanbanCards.get(ALICE, 'b'))?.status).toBe('ready')
  })

  it('kanban_block needs a reason and records it', async () => {
    const { store, deps } = await setup([card('a')])
    expect(await runKanbanTool(deps, 'kanban_block', {})).toMatchObject({ ok: false })
    expect(await runKanbanTool(deps, 'kanban_block', { reason: 'need an API key' })).toMatchObject({ ok: true })
    expect(await store.kanbanCards.get(ALICE, 'a')).toMatchObject({ status: 'blocked', blocked_reason: 'need an API key' })
  })

  it('kanban_comment appends a comment with author agent', async () => {
    const { store, deps } = await setup([card('a')])
    await runKanbanTool(deps, 'kanban_comment', { text: 'halfway' })
    expect((await store.kanbanCards.get(ALICE, 'a'))?.comments).toMatchObject([{ author: 'agent', text: 'halfway' }])
  })

  it('a card that is no longer running refuses to be completed by a stale chat', async () => {
    const { store, deps } = await setup([card('a', { status: 'ready' })])
    expect(await runKanbanTool(deps, 'kanban_complete', { summary: 'x' })).toMatchObject({ ok: false })
    expect((await store.kanbanCards.get(ALICE, 'a'))?.status).toBe('ready')
  })

  it('kanban_comment from an earlier chat of the card is refused', async () => {
    const { store, deps } = await setup([card('a')])
    expect(await runKanbanTool({ ...deps, sessionId: 'sess_old' }, 'kanban_comment', { text: 'late' })).toMatchObject({ ok: false })
    expect((await store.kanbanCards.get(ALICE, 'a'))?.comments).toEqual([])
  })
})

describe('the chat of a coding card', () => {
  const CODE = { tool: 'claude-code' as const, environment_id: 'env_1' }

  it('cannot finish or block the card: only the run does, and the run is still going', async () => {
    const { store, deps } = await setup([card('a', { assignee: null, coding: CODE }), card('b', { assignee: 'agent_a', status: 'todo', parents: ['a'], runs: [] })])
    expect(await runKanbanTool(deps, 'kanban_complete', { summary: 'how is it going?' })).toMatchObject({ ok: false })
    expect(await runKanbanTool(deps, 'kanban_block', { reason: 'stuck' })).toMatchObject({ ok: false })
    expect(await store.kanbanCards.get(ALICE, 'a')).toMatchObject({ status: 'running' })
    // Its dependent card was not promoted into a run of its own.
    expect((await store.kanbanCards.get(ALICE, 'b'))?.status).toBe('todo')
    // A note is still fine.
    expect(await runKanbanTool(deps, 'kanban_comment', { text: 'a question' })).toMatchObject({ ok: true })
  })

  it('does not get the finishing tools at all', () => {
    const registered: string[] = []
    mountKanbanTools({ tools: { register: (tool: { name: string }) => { registered.push(tool.name) } } } as never, { ...{ owner: ALICE, store: new MemoryStore(), cardId: 'a', sessionId: 'sess_1', lock: new OwnerLock() }, coding: true })
    expect(registered).toEqual(['kanban_comment'])
  })
})
