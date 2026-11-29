/**
 * `session_search` in both hosts: the same modes and caps over Postgres-shaped storage
 * (the Agentry source, on the in-memory store) and over DSH's own session query (a fake
 * of the service). Owner and agent scope are the point: no query reaches another's chats.
 */

import { describe, expect, it } from 'vitest'
import type { OwnerId } from '../src/auth/authenticator.ts'
import { createAgentryRecallSource, mountSessionSearchTool } from '../src/self-learning-recall.ts'
import { createDshSessionSource } from '../src/self-learning/recall-dsh.ts'
import { RECALL_LIMITS, runSessionSearch, type RecallScope } from '../src/self-learning/recall.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = 'owner_a' as OwnerId
const B = 'owner_b' as OwnerId
const scopeFor = (owner: OwnerId, agentId: string, excludeSessionId?: string): RecallScope => ({
  principal: { kind: 'owner', id: owner },
  agent: { agentId, memory: false, autoApprove: false },
  excludeSessionId,
})

async function seeded() {
  const store = new MemoryStore()
  await store.ensureOwner(A)
  await store.ensureOwner(B)
  const idx = (owner: OwnerId, agent: string, session: string, lines: string[]) =>
    store.learningData.indexMessages(owner, agent, session, lines.map((text, i) => ({ role: i % 2 === 0 ? 'user' as const : 'assistant' as const, text })))
  await idx(A, 'agent_1', 'sess_1', ['How do I deploy the staging server?', 'Run docker compose up on the staging host.', 'Thanks', 'Anything else?'])
  await idx(A, 'agent_1', 'sess_2', ['Deploy staging again, the docker build failed', 'Clear the build cache first.'])
  await idx(A, 'agent_2', 'sess_3', ['Another agent also deployed staging'])
  await idx(B, 'agent_1', 'sess_4', ['Someone else deployed staging'])
  const source = createAgentryRecallSource(() => store, scope => (scope.principal.kind === 'owner' ? scope.principal.id as OwnerId : undefined))
  return { store, source }
}

describe('session_search over the Agentry store', () => {
  it('discovers at most one hit per chat, the top hit with neighbours, and skips the running chat', async () => {
    const { source } = await seeded()
    const found = await runSessionSearch(source, scopeFor(A, 'agent_1'), { query: 'deploy staging' }) as { results: Array<{ session_id: string; messages: unknown[] }> }
    expect(found.results.map(hit => hit.session_id).sort()).toEqual(['sess_1', 'sess_2'])
    expect(found.results[0]!.messages.length).toBeGreaterThan(1)
    expect(found.results[1]!.messages).toHaveLength(1)
    const without = await runSessionSearch(source, scopeFor(A, 'agent_1', 'sess_1'), { query: 'deploy staging' }) as { results: Array<{ session_id: string }> }
    expect(without.results.map(hit => hit.session_id)).toEqual(['sess_2'])
  })

  it('searches inside one chat, scrolls around a match and reads its head and tail with a cap', async () => {
    const { source } = await seeded()
    const scope = scopeFor(A, 'agent_1')
    const within = await runSessionSearch(source, scope, { query: 'docker', session_id: 'sess_1' }) as { matches: Array<{ ref: number }> }
    expect(within.matches).toHaveLength(1)
    const scroll = await runSessionSearch(source, scope, { session_id: 'sess_1', around: within.matches[0]!.ref }) as { messages: unknown[] }
    expect(scroll.messages).toHaveLength(4)
    const tail = await runSessionSearch(source, scope, { session_id: 'sess_1', read: 'tail' }) as { messages: Array<{ text: string }>; total_messages: number }
    expect(tail.total_messages).toBe(4)
    expect(tail.messages.at(-1)!.text).toBe('Anything else?')
    expect(RECALL_LIMITS.readMessages).toBeLessThanOrEqual(12)
  })

  it('never reaches another owner\'s or another agent\'s chats, in any mode', async () => {
    const { source } = await seeded()
    for (const [owner, agent] of [[B, 'agent_1'], [A, 'agent_2']] as const) {
      const scope = scopeFor(owner, agent)
      const discover = await runSessionSearch(source, scope, { query: 'deploy staging' }) as { results: Array<{ session_id: string }> }
      expect(discover.results.every(hit => hit.session_id !== 'sess_1' && hit.session_id !== 'sess_2')).toBe(true)
      for (const args of [{ query: 'docker', session_id: 'sess_1' }, { session_id: 'sess_1', around: 1 }, { session_id: 'sess_1', read: 'head' }]) {
        expect(await runSessionSearch(source, scope, args)).toMatchObject({ ok: false })
      }
    }
  })

  it('caps the limit at 5 and refuses an empty request', async () => {
    const { store, source } = await seeded()
    for (let i = 0; i < 8; i += 1) await store.learningData.indexMessages(A, 'agent_1', `many_${String(i)}`, [{ role: 'user', text: 'deploy staging please' }])
    const found = await runSessionSearch(source, scopeFor(A, 'agent_1'), { query: 'deploy', limit: 50 }) as { results: unknown[] }
    expect(found.results).toHaveLength(5)
    expect(await runSessionSearch(source, scopeFor(A, 'agent_1'), {})).toMatchObject({ ok: false })
  })

  it('mounts as a tool bound to its owner and agent', async () => {
    const { store } = await seeded()
    const tools: Array<{ name: string; execute(args: unknown): Promise<string> }> = []
    mountSessionSearchTool({ tools: { register: (tool: never) => { tools.push(tool) } } } as never, { store, owner: A, agentId: 'agent_1', sessionId: 'sess_2' })
    expect(tools.map(tool => tool.name)).toEqual(['session_search'])
    const answer = JSON.parse(await tools[0]!.execute({ query: 'docker staging' })) as { results: Array<{ session_id: string }> }
    expect(answer.results.map(hit => hit.session_id)).toEqual(['sess_1'])
  })
})

describe('session_search over DSH session query (standalone)', () => {
  const surface = [
    { seq: 1, data: { message: { role: 'user', content: [{ type: 'text', text: 'Set up the release pipeline' }] } } },
    { seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Create a workflow file first.' }] } } },
    { seq: 3, data: { message: { role: 'user', content: [{ type: 'text', text: 'Then add the deploy job' }] } } },
  ]
  const ctx = {
    sessionQuery: {
      searchSessions: async () => ({ items: [
        { header: { id: 'old_1', title: 'Pipeline setup' }, bestMatch: { seq: 2, snippet: 'Create a workflow file first.', time: 1_700_000_000_000 } },
        { header: { id: 'current', title: 'This chat' }, bestMatch: { seq: 1, snippet: 'release', time: 1_700_000_000_000 } },
      ] }),
      searchEvents: async () => ({ items: [{ seq: 2, snippet: 'workflow file' }] }),
      readSurface: async () => ({ session: { title: 'Pipeline setup' }, events: surface }),
    },
  }

  it('discovers, searches within, scrolls and reads, leaving out the running chat', async () => {
    const source = createDshSessionSource(ctx)
    const scope: RecallScope = { principal: { kind: 'profile', id: 'local' }, agent: undefined, excludeSessionId: 'current' }
    const found = await runSessionSearch(source, scope, { query: 'workflow' }) as { results: Array<{ session_id: string; title: string; messages: Array<{ ref: number }> }> }
    expect(found.results.map(hit => hit.session_id)).toEqual(['old_1'])
    expect(found.results[0]!.messages).toHaveLength(3)
    expect(await runSessionSearch(source, scope, { query: 'workflow', session_id: 'old_1' })).toMatchObject({ mode: 'within' })
    const scroll = await runSessionSearch(source, scope, { session_id: 'old_1', around: 1 }) as { messages: unknown[] }
    expect(scroll.messages.length).toBeGreaterThan(1)
    expect(await runSessionSearch(source, scope, { session_id: 'old_1', read: 'head' })).toMatchObject({ total_messages: 3 })
    expect(await runSessionSearch(source, scope, { session_id: 'current', read: 'head' })).toMatchObject({ ok: false })
  })
})
