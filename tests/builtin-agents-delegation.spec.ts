import { describe, expect, it } from 'vitest'
import { AGENTRY_AGENT_TOOLS, builtinAgent } from '../src/builtin-agents.ts'

describe('built-in Agentry agent', () => {
  it('has a description, delegation turned on and the delegation tools in its allow mask', () => {
    const agent = builtinAgent('agentry', 'deepseek-flash')
    expect(agent).toMatchObject({
      description: 'Sets up projects, environments, agents and schedules for you.',
      delegation: { mode: 'any', agent_ids: [] },
      multi_agent: { enabled: true },
    })
    for (const tool of ['delegate_to_agent', 'find_agent']) expect(AGENTRY_AGENT_TOOLS).toContain(tool)
    expect(agent?.host_tools?.allow).toEqual(expect.arrayContaining(['delegate_to_agent', 'find_agent']))
  })
})
