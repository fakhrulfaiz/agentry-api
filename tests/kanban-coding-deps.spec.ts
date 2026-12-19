/**
 * What the Kanban dispatcher's coding deps do with a card that continues an earlier run: a run that kept no session (the
 * tool failed before it began one) cannot be continued, and a continuation carries the whole card for the case the tool's
 * own session is gone. The deps are the real `kanbanCodingDeps` and `startDirect` over a store and a fake subagent service.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { release, reservationOf } from '../src/coding/run.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import type { DirectDeps } from '../src/coding/direct.ts'
import { kanbanCodingDeps } from '../src/gateway/kanban-coding.ts'
import type { KanbanCard } from '../src/kanban/card.ts'
import { hostWith } from './support/coding-host.ts'
import { MemoryStore } from './support/memory-store.ts'

const owner = ownerId('alice')
const CODE = { tool: 'claude-code' as const, environment_id: 'env_1' }

const card = (over: Partial<KanbanCard> = {}): KanbanCard => ({
  id: 'kb_1', title: 'Add login', body: 'details', priority: 0, status: 'running', assignee: null, coding: CODE, waiting_for: null, parents: [], comments: [],
  runs: [{ id: 'kr_1', session_id: 'sess_1', started_at: 1, ended_at: 2, outcome: 'review', summary: null, external_run_id: 'run_1', coding: CODE }],
  blocked_reason: null, scheduled_at: null, failures: 0, revision: 1, created_at: 1, updated_at: 1, ...over,
})

async function world(earlier: Partial<ExternalRun>, keepsNoSession = false) {
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  await store.sessions.insert({ id: 'sess_1', ownerId: owner, agentId: null, environmentId: null, projectId: null, dshSessionId: 'sess_1', status: 'idle', lastError: null, model: 'm', reasoningEffort: null, body: null, createdAt: new Date(), updatedAt: new Date() } as never)
  const run: ExternalRun = { id: 'run_1', object: 'external_run', session_id: 'sess_1', name: 'Claude Code', provider: 'claude-code', prompt: 'p', status: 'failed', created_at: 1, ...earlier }
  if (keepsNoSession) delete run.transcript_id
  await store.externalRuns.put(owner, run)
  setCodingHost(hostWith({ rootSession: id => id, findRun: async () => undefined }))
  const reserved: Array<ReturnType<typeof reservationOf>> = []
  const subagents = { startActivation: vi.fn(async () => { reserved.push(reservationOf('sbx_1')); return { childId: 'run_2', result: new Promise(() => undefined) } }) }
  const direct: DirectDeps = {
    ctx: { get: (name: string) => name === 'subagents' ? subagents : undefined } as unknown as Context,
    store: () => store,
    ensureLive: async () => undefined,
    liveAgent: () => ({}),
    sandboxIdOf: async () => 'sbx_1',
  }
  const deps = kanbanCodingDeps({ store: () => store, direct, createChat: async () => 'sess_new', discardChat: async () => undefined })
  return { deps, reserved, store }
}

afterEach(() => { setCodingHost(undefined); release('sbx_1') })

describe('a coding card continuing an earlier run', () => {
  it('cannot continue a run that kept no session: the dispatcher starts over with the whole card', async () => {
    const w = await world({}, true)
    await expect(w.deps.start(owner, card(), 'Carry on', 'run_1', 'the whole card')).rejects.toMatchObject({ code: 'continue_lost' })
    expect(w.reserved).toEqual([])
  })

  it('hands the whole card to the runner for the case the tool\'s session is gone', async () => {
    const w = await world({ transcript_id: 'thread-1', status: 'completed' })
    // The fake service answers a start with a run that never ends and never records itself, so reading it back fails; the reservation is what counts.
    await w.deps.start(owner, card(), 'Short follow-up', 'run_1', 'the whole card').catch(() => undefined)
    expect(w.reserved[0]).toMatchObject({ tool: 'claude-code', freshTask: 'the whole card', continueRun: { id: 'run_1' } })
  })
})
