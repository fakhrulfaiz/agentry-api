import { describe, expect, it } from 'vitest'
import { materializeAgent, updatedAgent } from '../src/agent-records.ts'
import { validateBrainField } from '../src/coding/hand-over.ts'

describe('an agent or bot brain', () => {
  const agent = materializeAgent({ model: 'm', brain: { tool: 'codex', model: null } })
  it('is kept, set to Agentry on purpose with null, and removed with "default" so the owner default applies again', () => {
    expect(agent.brain).toEqual({ tool: 'codex', model: null })
    expect(updatedAgent(agent, { name: 'x' }).brain).toEqual({ tool: 'codex', model: null })
    expect(updatedAgent(agent, { brain: null }).brain).toBeNull()
    expect('brain' in updatedAgent(agent, { brain: 'default' })).toBe(false)
  })
  it('refuses a malformed brain', () => {
    expect(validateBrainField('default')).toBeUndefined()
    expect(validateBrainField({ tool: '' })).toBeDefined()
    expect(validateBrainField({ tool: 'codex', model: 'a b' })).toBeDefined()
  })
})
