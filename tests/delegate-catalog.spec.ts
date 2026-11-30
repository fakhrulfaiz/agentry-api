import { describe, expect, it } from 'vitest'
import { DELEGATE_SEARCH_THRESHOLD, delegateToolDescription, findDelegateTargets, resolveDelegateTargets } from '../src/delegate-catalog.ts'
import type { OwnerId } from '../src/auth/authenticator.ts'
import type { AgentDelegation, OAIAgent } from '../src/types.ts'

const owner = 'alice' as OwnerId
const agent = (id: string, name: string, description: string, model = 'm1'): OAIAgent => ({
  id, object: 'agent', created_at: 1, updated_at: 1, name, description, model, instructions: `${description}\nMore.`, metadata: {}, tools: [],
})

function fakeStore(rows: OAIAgent[]) {
  return {
    agents: {
      async list() { return { data: rows, has_more: false } },
      async get(_owner: OwnerId, id: string) { return rows.find(row => row.id === id) },
    },
  }
}

const any: AgentDelegation = { mode: 'any', agent_ids: [] }

describe('delegate target catalog', () => {
  it('lists saved agents except self, plus built-in Agentry, with qualified labels', async () => {
    const store = fakeStore([
      agent('agent_ab12cd34', 'Reviewer', 'Reviews code'),
      agent('agent_2', 'Writer', 'Writes docs', 'm2'),
      agent('agent_56ef7890', 'Reviewer', 'Reviews security'),
    ])
    const targets = await resolveDelegateTargets({ owner, selfId: 'agent_2', store: store as never, defaultModel: 'm1', delegation: any, multiAgentEnabled: true })
    expect(targets).toEqual([
      { id: 'agent_ab12cd34', name: 'Reviewer', label: 'Reviewer (Yours ab12cd34)', description: 'Reviews code', model: 'm1', builtIn: false },
      { id: 'agent_56ef7890', name: 'Reviewer', label: 'Reviewer (Yours 56ef7890)', description: 'Reviews security', model: 'm1', builtIn: false },
      { id: 'agentry', name: 'Agentry', label: 'Agentry (Built in)', description: 'Sets up projects, environments, agents and schedules for you.', model: 'm1', builtIn: true },
    ])
  })

  it('keeps only chosen ids and always keeps built-in Agentry', async () => {
    const store = fakeStore([agent('agent_1', 'Reviewer', 'Reviews code'), agent('agent_2', 'Writer', 'Writes docs')])
    const targets = await resolveDelegateTargets({
      owner, selfId: 'agent_1', store: store as never, defaultModel: 'm1',
      delegation: { mode: 'choose', agent_ids: ['agent_1', 'agent_2', 'agent_missing'] }, multiAgentEnabled: true,
    })
    expect(targets.map(t => [t.id, t.label])).toEqual([
      ['agent_2', 'Writer (Yours)'],
      ['agentry', 'Agentry (Built in)'],
    ])
  })

  it('never offers a bot as a delegate target', async () => {
    const bot: OAIAgent = { ...agent('bot_1', 'Ada', 'Chats in rooms'), metadata: { kind: 'bot' } }
    const store = fakeStore([agent('agent_1', 'Reviewer', 'Reviews code'), bot])
    const anyTargets = await resolveDelegateTargets({ owner, selfId: 'x', store: store as never, defaultModel: 'm1', delegation: any, multiAgentEnabled: true })
    expect(anyTargets.map(t => t.id)).toEqual(['agent_1', 'agentry'])
    const chosenTargets = await resolveDelegateTargets({
      owner, selfId: 'x', store: store as never, defaultModel: 'm1',
      delegation: { mode: 'choose', agent_ids: ['bot_1'] }, multiAgentEnabled: true,
    })
    expect(chosenTargets.map(t => t.id)).toEqual(['agentry'])
  })

  it('returns no targets when delegation is off or the subagent switch is off', async () => {
    const store = fakeStore([agent('agent_1', 'Reviewer', 'Reviews code')])
    const args = { owner, selfId: 'x', store: store as never, defaultModel: 'm1', delegation: any }
    expect(await resolveDelegateTargets({ ...args, multiAgentEnabled: true, delegation: { mode: 'off', agent_ids: [] } })).toEqual([])
    expect(await resolveDelegateTargets({ ...args, multiAgentEnabled: false })).toEqual([])
  })

  it('falls back to legacy metadata and the first instruction line', async () => {
    const { description: _legacyDescription, ...legacyBase } = agent('agent_1', 'Old', '')
    const legacy: OAIAgent = { ...legacyBase, metadata: { description: 'Legacy summary' } }
    const { description: _bareDescription, ...bareBase } = agent('agent_2', 'Bare', '')
    const bare: OAIAgent = { ...bareBase, instructions: 'First line\nSecond line' }
    const targets = await resolveDelegateTargets({ owner, selfId: 'x', store: fakeStore([legacy, bare]) as never, defaultModel: 'm1', delegation: any, multiAgentEnabled: true })
    expect(targets.map(t => t.description)).toEqual(['Legacy summary', 'First line', 'Sets up projects, environments, agents and schedules for you.'])
  })

  it('describes all targets below the search threshold and asks for find_agent above it', () => {
    const few = Array.from({ length: DELEGATE_SEARCH_THRESHOLD }, (_, i) => ({ label: `A${i} (Yours)`, description: `Does ${i}` }))
    const many = [...few, { label: 'Next (Yours)', description: 'Does more' }]
    expect(delegateToolDescription(few)).toContain('A0 (Yours) — Does 0')
    expect(delegateToolDescription(few)).not.toContain('find_agent')
    expect(delegateToolDescription(many)).toContain('find_agent')
    expect(delegateToolDescription(many)).not.toContain('A0 (Yours) — Does 0')
  })

  it('finds targets by name or description, case-insensitively', () => {
    const targets = [
      { label: 'Code reviewer (Yours)', description: 'Reviews pull requests' },
      { label: 'Mailer (Yours)', description: 'Sends email' },
    ]
    expect(findDelegateTargets(targets, 'REVIEW')).toEqual([targets[0]])
    expect(findDelegateTargets(targets, 'email')).toEqual([targets[1]])
    expect(findDelegateTargets(targets, 'nothing')).toEqual([])
  })
})
