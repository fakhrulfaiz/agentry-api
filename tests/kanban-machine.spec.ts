/**
 * Kanban state machine: dependency promotion and demotion, move rules, parent validation.
 */

import { describe, expect, it } from 'vitest'
import { assertParents } from '../src/kanban/graph.ts'
import { KanbanError, parseCardInput, type KanbanCard } from '../src/kanban/card.ts'
import { moveCard } from '../src/kanban/machine.ts'

function card(id: string, over: Partial<KanbanCard> = {}): KanbanCard {
  return {
    id,
    title: id,
    body: '',
    priority: 0,
    status: 'todo',
    assignee: 'agent_a',
    coding: null,
    waiting_for: null,
    parents: [],
    comments: [],
    runs: [],
    blocked_reason: null,
    scheduled_at: null,
    failures: 0,
    revision: 1,
    created_at: 1,
    updated_at: 1,
    ...over,
  }
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return (error as KanbanError).code
  }
  return undefined
}

describe('moveCard', () => {
  it('completing the last parent promotes an assigned child to ready', () => {
    const parent = card('p', { status: 'running' })
    const child = card('c', { parents: ['p'] })
    const changed = moveCard([parent, child], parent, 'done', { summary: 'ok', now: 5 })
    expect(changed.find(c => c.id === 'p')).toMatchObject({ status: 'done', revision: 2 })
    expect(changed.find(c => c.id === 'c')).toMatchObject({ status: 'ready', revision: 2 })
  })

  it('an unassigned child stays todo', () => {
    const parent = card('p', { status: 'running' })
    const child = card('c', { parents: ['p'], assignee: null })
    const changed = moveCard([parent, child], parent, 'done', { summary: 'ok', now: 5 })
    expect(changed.map(c => c.id)).toEqual(['p'])
  })

  it('a child with another open parent is not promoted', () => {
    const p1 = card('p1', { status: 'running' })
    const p2 = card('p2')
    const child = card('c', { parents: ['p1', 'p2'] })
    const changed = moveCard([p1, p2, child], p1, 'done', { summary: 'ok', now: 5 })
    expect(changed.map(c => c.id)).toEqual(['p1'])
  })

  it('archived parent counts as done for promotion', () => {
    const parent = card('p', { status: 'ready' })
    const child = card('c', { parents: ['p'] })
    expect(moveCard([parent, child], parent, 'archived', { now: 5 }).find(c => c.id === 'c')?.status).toBe('ready')
  })

  it('ready is refused while a parent is not done and names it', () => {
    const parent = card('p', { status: 'running' })
    const child = card('c', { parents: ['p'] })
    try {
      moveCard([parent, child], child, 'ready', { now: 5 })
      expect.unreachable()
    } catch (error) {
      expect((error as KanbanError).code).toBe('parent_not_done')
      expect((error as KanbanError).message).toContain('"p"')
      expect((error as KanbanError).http).toBe(409)
    }
  })

  it('reopening a done parent demotes a ready child', () => {
    const parent = card('p', { status: 'done' })
    const child = card('c', { parents: ['p'], status: 'ready' })
    const changed = moveCard([parent, child], parent, 'todo', { now: 5 })
    expect(changed.find(c => c.id === 'c')).toMatchObject({ status: 'todo', revision: 2 })
  })

  it('running cannot be set by a move', () => {
    const c = card('c', { status: 'ready' })
    expect(codeOf(() => moveCard([c], c, 'running', { now: 5 }))).toBe('running_by_dispatcher')
  })

  it('blocked needs a reason and records it; unblocking clears it', () => {
    const c = card('c', { status: 'ready' })
    expect(codeOf(() => moveCard([c], c, 'blocked', { now: 5 }))).toBe('reason_required')
    const [blocked] = moveCard([c], c, 'blocked', { reason: 'need key', now: 5 })
    expect(blocked).toMatchObject({ status: 'blocked', blocked_reason: 'need key' })
    const [back] = moveCard([blocked!], blocked!, 'ready', { now: 6 })
    expect(back).toMatchObject({ status: 'ready', blocked_reason: null })
  })

  it('scheduled needs a time', () => {
    const c = card('c')
    expect(codeOf(() => moveCard([c], c, 'scheduled', { now: 5 }))).toBe('time_required')
    const [s] = moveCard([c], c, 'scheduled', { now: 5, at: 99 })
    expect(s).toMatchObject({ status: 'scheduled', scheduled_at: 99 })
  })

  it('done records the summary on the latest run', () => {
    const c = card('c', {
      status: 'running',
      runs: [{ id: 'r1', session_id: 's', started_at: 1, ended_at: null, outcome: 'running', summary: null }],
    })
    const [done] = moveCard([c], c, 'done', { summary: 'shipped', now: 9 })
    expect(done!.runs[0]).toMatchObject({ outcome: 'completed', summary: 'shipped', ended_at: 9 })
  })
})

describe('assertParents', () => {
  it('a cycle, a missing parent and a duplicate parent are rejected', () => {
    const a = card('a', { parents: ['b'] })
    const b = card('b')
    expect(codeOf(() => assertParents([a, b], 'b', ['a']))).toBe('parent_cycle')
    expect(codeOf(() => assertParents([a, b], 'a', ['nope']))).toBe('parent_missing')
    expect(codeOf(() => assertParents([a, b], 'a', ['b', 'b']))).toBe('parent_duplicate')
    expect(codeOf(() => assertParents([a, b], 'a', ['a']))).toBe('parent_cycle')
    expect(codeOf(() => assertParents([a, b], 'a', ['b']))).toBeUndefined()
  })
})

describe('parseCardInput', () => {
  it('create needs a title; update does not', () => {
    expect(parseCardInput({}, false)).toEqual({ error: 'Field "title" must be a non-empty string' })
    expect(parseCardInput({ priority: 2 }, true)).toEqual({ value: { priority: 2 } })
    expect(parseCardInput({ title: ' x ', assignee: 'agent_a', parents: ['p'] }, false)).toEqual({
      value: { title: 'x', assignee: 'agent_a', parents: ['p'] },
    })
  })
})

describe('moveCard runs and failures', () => {
  const running = () => card('a', { status: 'running', failures: 2, runs: [{ id: 'r', session_id: 's', started_at: 1, ended_at: null, outcome: 'running', summary: null }] })

  it.each(['todo', 'triage', 'archived'] as const)('moving a running card to %s closes its run', to => {
    const a = running()
    expect(moveCard([a], a, to, { now: 9 })[0]!.runs[0]).toMatchObject({ outcome: 'reclaimed', ended_at: 9 })
  })

  it('a finished attempt and unblocking reset the failure count', () => {
    const a = running()
    expect(moveCard([a], a, 'review', { now: 9 })[0]!.failures).toBe(0)
    expect(moveCard([a], a, 'done', { now: 9 })[0]!.failures).toBe(0)
    const blocked = card('b', { status: 'blocked', failures: 3 })
    expect(moveCard([blocked], blocked, 'ready', { now: 9 })[0]!.failures).toBe(0)
    expect(moveCard([a], a, 'ready', { now: 9 })[0]!.failures).toBe(2)
  })
})
