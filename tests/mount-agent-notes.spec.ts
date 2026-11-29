import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { materializeAgent } from '../src/agent-records.ts'
import type { OwnerId } from '../src/auth/authenticator.ts'
import { AGENT_NOTES_SECTION, mountAgentNotes } from '../src/mount-agent-notes.ts'
import type { AgentNoteRow } from '../src/store/store.ts'
import { MemoryStore } from './support/memory-store.ts'

const alice = 'alice' as OwnerId

function fakeCtx() {
  const sections: Array<{ name: string; order: number; text: string }> = []
  const ctx = {
    get: (name: string) => name === 'systemPrompt' ? {} : undefined,
    systemPrompt: { section: (section: { name: string; order: number; text: string }) => { sections.push(section) } },
  } as unknown as Context
  return { ctx, sections }
}

async function setup(learning: { enabled: boolean; memory: boolean; auto_approve: boolean } | undefined) {
  const store = new MemoryStore()
  await store.ensureOwner(alice)
  const agent = { ...materializeAgent({ model: 'm', ...(learning === undefined ? {} : { learning }) }), id: 'agent_1' }
  await store.agents.create(alice, agent)
  const note = (n: number, extra: Partial<AgentNoteRow>): AgentNoteRow => ({ id: `note_${String(n).padStart(32, '0')}`, owner: alice, agent_id: 'agent_1', kind: 'user', content: `fact ${String(n)}`, status: 'active', source_session_id: null, created_at: n, updated_at: n, ...extra })
  await store.agentNotes.insert(note(1, {}))
  await store.agentNotes.insert(note(2, { kind: 'work' }))
  await store.agentNotes.insert(note(3, { status: 'pending_review' }))
  return { store, agent }
}

describe('mountAgentNotes', () => {
  it('adds the agent\'s active notes, oldest first, one bullet each, never the pending ones', async () => {
    const { store, agent } = await setup({ enabled: true, memory: true, auto_approve: false })
    const { ctx, sections } = fakeCtx()
    await mountAgentNotes(ctx, store, alice, agent)
    expect(sections).toHaveLength(1)
    expect(sections[0]).toMatchObject({ name: AGENT_NOTES_SECTION })
    expect(sections[0]!.text).toContain('What you remember about the user and their work')
    expect(sections[0]!.text).toContain('- fact 1\n- fact 2')
    expect(sections[0]!.text).not.toContain('fact 3')
  })

  it('adds nothing when memory is off, the agent has no learning setting, or there are no active notes', async () => {
    for (const learning of [{ enabled: true, memory: false, auto_approve: false }, undefined]) {
      const { store, agent } = await setup(learning)
      const { ctx, sections } = fakeCtx()
      await mountAgentNotes(ctx, store, alice, agent)
      expect(sections).toEqual([])
    }
    const { store, agent } = await setup({ enabled: true, memory: true, auto_approve: false })
    await store.agentNotes.deleteAll(alice, 'agent_1')
    const { ctx, sections } = fakeCtx()
    await mountAgentNotes(ctx, store, alice, agent)
    expect(sections).toEqual([])
  })

  it('does not read another owner\'s notes', async () => {
    const { store, agent } = await setup({ enabled: true, memory: true, auto_approve: false })
    const { ctx, sections } = fakeCtx()
    await mountAgentNotes(ctx, store, 'bob' as OwnerId, agent)
    expect(sections).toEqual([])
  })

  it('freezes at mount time: a note added later is not in the block already registered', async () => {
    const { store, agent } = await setup({ enabled: true, memory: true, auto_approve: false })
    const { ctx, sections } = fakeCtx()
    await mountAgentNotes(ctx, store, alice, agent)
    await store.agentNotes.update(alice, 'agent_1', `note_${'3'.padStart(32, '0')}`, { status: 'active' })
    expect(sections[0]!.text).not.toContain('fact 3')
    const next = fakeCtx()
    await mountAgentNotes(next.ctx, store, alice, agent)
    expect(next.sections[0]!.text).toContain('fact 3')
  })
})
