import { describe, expect, it, vi } from 'vitest'
import { delegateActivation, liveDelegationDepth, startChild, type DelegateTarget } from '../src/mount-delegate-tools.ts'

const reviewer: DelegateTarget = {
  id: 'agent_1', name: 'Reviewer', label: 'Reviewer (Yours)', description: 'Reviews code', model: 'm1', builtIn: false,
}

describe('delegated children', () => {
  it('reads the live depth from the session header and runtime options', () => {
    expect(liveDelegationDepth(undefined)).toBe(0)
    expect(liveDelegationDepth({ options: { subagentDepth: 1 } })).toBe(1)
    expect(liveDelegationDepth({ session: { header: { delegationDepth: 1 } } })).toBe(1)
    // A resumed child arrives with fresh options; the persisted header still wins.
    expect(liveDelegationDepth({ session: { header: { delegationDepth: 1 } }, options: { subagentDepth: 0 } })).toBe(1)
    expect(liveDelegationDepth({ session: { header: { delegationDepth: 2 } }, options: { subagentDepth: 1 } })).toBe(2)
  })

  it('starts a depth-one child preset with the target model on the parent session', async () => {
    const parent = { id: 'parent' }
    const signal = new AbortController().signal
    const subagents = { startActivation: vi.fn(async () => ({ childId: 'session_child' })) }
    const result = await delegateActivation({ subagents } as never, reviewer, 'Check the patch', { agent: parent, signal }, 'agentry-del-agent_1-abc')
    expect(result).toMatchObject({ childId: 'session_child' })
    expect(subagents.startActivation).toHaveBeenCalledWith({
      provider: 'spawn',
      label: 'Reviewer',
      request: {
        parent,
        prompt: [{ type: 'text', text: 'Check the patch' }],
        agentPreset: 'agentry-del-agent_1-abc',
        agentOptions: { model: 'm1' },
        maxDepth: 1,
      },
      signal,
      delivery: 'parent',
    })
  })

  it('refuses to activate without a live parent agent', async () => {
    const subagents = { startActivation: vi.fn() }
    await expect(delegateActivation({ subagents } as never, reviewer, 'x', {} as never, 'preset')).rejects.toThrow(/parent/)
    expect(subagents.startActivation).not.toHaveBeenCalled()
  })

  it('starts a helper on the parent composition: no preset, the requested model, one level deep', async () => {
    const parent = { id: 'parent' }
    const signal = new AbortController().signal
    const subagents = { startActivation: vi.fn(async () => ({ childId: 'session_child' })) }
    await startChild({ subagents } as never, { provider: 'fork', label: 'Look at it', delivery: 'parent' }, 'Look', { agent: parent, signal })
    expect(subagents.startActivation).toHaveBeenCalledWith({
      provider: 'fork', label: 'Look at it', request: { parent, prompt: [{ type: 'text', text: 'Look' }], maxDepth: 1 }, signal, delivery: 'parent',
    })
  })
})
