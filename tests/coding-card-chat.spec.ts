/**
 * Two things the gateway does around coding runs: the chat of a coding card is created through the real session
 * creation (an inline agent, nothing calls a model), and storing a run as ended does not close its delegation (it stays
 * open until the result is delivered, so the room keeps following the turn that report wakes).
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { codingHost, setCodingHost } from '../src/coding/host.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { RoomFollowUps, type FollowedChat } from '../src/room-followups.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import type { KanbanCard } from '../src/kanban/card.ts'
import { fakeLlm, fakeModel } from './support/fake-model.ts'
import { testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'
import { openAuthenticator } from './open-auth.ts'

const OWNER = ownerId('test')

async function gateway() {
  const store = new MemoryStore()
  await store.ensureOwner(OWNER)
  const created: Array<{ sessionId: string }> = []
  const ctx = {
    agents: {
      create: async ({ sessionId, setup }: { sessionId: string; setup?: (c: unknown) => Promise<void> }) => {
        created.push({ sessionId })
        const systemPrompt = { section: () => undefined, getSectionOrder: () => 2500 }
        await setup?.({ get: (name: string) => name === 'systemPrompt' ? systemPrompt : undefined, systemPrompt, plugin: () => Promise.resolve(), tools: { register: () => () => undefined, restrict: () => () => undefined, guard: () => () => undefined } })
        return { agent: { followup: vi.fn(), steer: vi.fn(), cancel: vi.fn(), model: fakeModel() }, dispose: vi.fn(() => Promise.resolve()) }
      },
      get: () => undefined,
    },
    sessions: { get: () => undefined },
    tools: { schemas: () => [] },
    llm: fakeLlm(),
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const options = { ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-coding-card-chat-spec'))), coding: { tools: ['claude-code' as const], timeoutMs: 60_000, loginCli: 'claude' } }
  const api = new AgentsGateway(ctx, openAuthenticator, '/v1', store, new SessionRegistry(), options)
  return { api, store }
}

const card: KanbanCard = {
  id: 'kb_1', title: 'Add login', body: '', priority: 0, status: 'running', assignee: null, coding: { tool: 'claude-code', environment_id: 'env_1' }, waiting_for: null,
  parents: [], comments: [], runs: [], blocked_reason: null, scheduled_at: null, failures: 0, revision: 1, created_at: 1, updated_at: 1,
}

describe('the chat of a coding card', () => {
  it('is made by the real session creation with an inline agent named after the tool, in the card\'s sandbox, tagged with the card', async () => {
    const { api, store } = await gateway()
    await store.environments.create(OWNER, { id: 'env_1', object: 'environment', status: 'connected', provider: 'local', provider_metadata: { workspace_directory: join(tmpdir(), 'agentry-coding-card-chat-spec-ws') }, created_at: 1 })
    const session = await api.createCodingCardChat(OWNER, card)
    const row = (await store.sessions.get(session.id, OWNER))!
    expect(row.body?.metadata).toMatchObject({ kanban_card: 'kb_1', kind: 'kanban_card', title: 'Add login', kanban_coding: 'true' })
    expect(row.body?.agent).toMatchObject({ name: 'Claude Code', model: 'deepseek-flash' })
    expect(row.body?.environment).toMatchObject({ type: 'sandbox', environment_id: 'env_1' })
  })
})

describe('a coding run stored as ended', () => {
  it('keeps the chat followed until the result is delivered', async () => {
    const { api } = await gateway()
    const host = codingHost()!
    const open = api.openDelegations
    const finished = vi.fn()
    const follows = new RoomFollowUps({ subscribe: () => () => undefined, open, locked: () => false, capture: async () => undefined, approval: async () => undefined, needsYou: () => undefined, finished, settling: () => false })
    const chat: FollowedChat = { owner: OWNER, roomId: 'room_1', botId: 'bot_1', sessionId: 'sess_1', replyTo: 'm1' }
    const run: ExternalRun = { id: 'run_1', object: 'external_run', session_id: 'sess_1', name: 'Claude Code', provider: 'claude-code', prompt: 'p', created_at: 1, status: 'running' }
    try {
      // What `codingTargets` does when a bot's turn hands the work over.
      open.opened('sess_1', 'run_1')
      await host.record(OWNER, run)
      follows.follow(chat)
      await host.record(OWNER, { ...run, status: 'completed', closed_at: 2 })
      // The run is stored as ended, but the parent has not been woken yet: still open, still followed.
      expect(open.isOpen('sess_1')).toBe(true)
      expect(follows.isFollowing('sess_1')).toBe(true)
      expect(finished).not.toHaveBeenCalled()
      // The result is delivered (after the wake): now it closes.
      open.closed('sess_1', 'run_1')
      expect(finished).toHaveBeenCalledOnce()
    } finally {
      setCodingHost(undefined)
    }
  })

  it('a direct run opens nothing (it wakes nobody)', async () => {
    const { api } = await gateway()
    const run: ExternalRun = { id: 'run_2', object: 'external_run', session_id: 'sess_9', name: 'Claude Code', provider: 'claude-code', prompt: 'p', created_at: 1, status: 'running' }
    try {
      await codingHost()!.record(OWNER, run)
      expect(api.openDelegations.isOpen('sess_9')).toBe(false)
    } finally {
      setCodingHost(undefined)
    }
  })
})
