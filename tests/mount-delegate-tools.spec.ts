import { describe, expect, it, vi } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { DELEGATE_TOOL_NAMES, delegateActivation, liveDelegationDepth, mountDelegateTools, type DelegateTarget } from '../src/mount-delegate-tools.ts'

const reviewer: DelegateTarget = {
  id: 'agent_1', name: 'Reviewer', label: 'Reviewer (Yours)', description: 'Reviews code', model: 'm1', builtIn: false,
}
const mailer: DelegateTarget = {
  id: 'agent_2', name: 'Mailer', label: 'Mailer (Yours)', description: 'Sends mail', model: 'm2', builtIn: false,
}

interface Registered extends ToolDefinition {
  execute(args: unknown, exec?: unknown): Promise<unknown>
}

function harness(targets: DelegateTarget[], depth = 0, depthOf: (agent: unknown) => number = () => depth) {
  const registered = new Map<string, Registered>()
  const ctx = { tools: { register(definition: Registered) { registered.set(definition.name, definition) } } }
  const start = vi.fn(async () => ({ childId: 'session_child' }))
  mountDelegateTools(ctx as never, {
    targets,
    start,
    depthOf,
  })
  const call = async (name: string, args: unknown, exec: unknown = { agent: { id: 'parent' }, signal: new AbortController().signal }) =>
    JSON.parse(String(await registered.get(name)!.execute(args, exec))) as Record<string, unknown>
  return { registered, call, start }
}

describe('delegate tools', () => {
  it('registers no tools without allowed targets', () => {
    expect(harness([]).registered.size).toBe(0)
  })

  it('registers one delegation tool whose description lists qualified names', async () => {
    const { registered, call } = harness([reviewer, mailer])
    expect([...registered.keys()]).toEqual(['delegate_to_agent'])
    expect(registered.get('delegate_to_agent')?.description).toContain('Reviewer (Yours) — Reviews code')
    expect(registered.get('delegate_to_agent')?.description).toContain('Mailer (Yours) — Sends mail')
    expect(await call('delegate_to_agent', { agent: 'Reviewer (Yours)', task: 'Check the patch' })).toEqual({ started: true, subagent_id: 'session_child' })
  })

  it('accepts a plain name or id that matches one agent, refuses unknown names and lists the allowed labels', async () => {
    const plain = harness([reviewer, mailer])
    expect(await plain.call('delegate_to_agent', { agent: 'reviewer', task: 'Check the patch' })).toMatchObject({ started: true })
    expect(await plain.call('delegate_to_agent', { agent: mailer.id, task: 'Check the patch' })).toMatchObject({ started: true })
    const { call, start } = harness([reviewer, mailer])
    for (const agent of ['Unknown (Yours)', '']) {
      const result = await call('delegate_to_agent', { agent, task: 'Check the patch' })
      expect(result.error).toMatch(/qualified name/)
      expect(String(result.error)).toContain('Reviewer (Yours)')
      expect(String(result.error)).toContain('Mailer (Yours)')
    }
    expect(start).not.toHaveBeenCalled()
  })

  it('refuses a second level of delegation without starting a child', async () => {
    const { call, start } = harness([reviewer], 1)
    expect(await call('delegate_to_agent', { agent: reviewer.label, task: 'Check the patch' })).toMatchObject({ error: /depth/ })
    expect(start).not.toHaveBeenCalled()
  })

  it('reads the live depth from the session header and runtime options', async () => {
    expect(liveDelegationDepth(undefined)).toBe(0)
    expect(liveDelegationDepth({ options: { subagentDepth: 1 } })).toBe(1)
    expect(liveDelegationDepth({ session: { header: { delegationDepth: 1 } } })).toBe(1)
    // A resumed child arrives with fresh options; the persisted header still wins.
    expect(liveDelegationDepth({ session: { header: { delegationDepth: 1 } }, options: { subagentDepth: 0 } })).toBe(1)
    expect(liveDelegationDepth({ session: { header: { delegationDepth: 2 } }, options: { subagentDepth: 1 } })).toBe(2)
    const { call, start } = harness([reviewer], 0, liveDelegationDepth)
    expect(await call('delegate_to_agent', { agent: reviewer.label, task: 'x' }, {
      agent: { session: { header: { delegationDepth: 1 } } }, signal: new AbortController().signal,
    })).toMatchObject({ error: /depth/ })
    expect(start).not.toHaveBeenCalled()
  })

  it('adds find_agent past twenty targets and searches with it', async () => {
    const many = Array.from({ length: 21 }, (_, i) => ({
      ...reviewer, id: `agent_${i}`, name: `Agent ${String(i)}`, label: `Agent ${String(i)} (Yours)`, description: `Does job ${String(i)}`,
    }))
    const { registered, call } = harness(many)
    expect([...registered.keys()]).toEqual(['delegate_to_agent', 'find_agent'])
    expect(registered.get('delegate_to_agent')?.description).toContain('find_agent')
    expect(await call('find_agent', { query: 'job 20' })).toEqual({ agents: [{ label: 'Agent 20 (Yours)', description: 'Does job 20' }] })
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

  it('exposes stable tool names for host masks', () => {
    expect(DELEGATE_TOOL_NAMES).toEqual(['delegate_to_agent', 'find_agent'])
  })
})
