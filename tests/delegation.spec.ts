import { describe, expect, it, vi } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { allowedKinds, OLD_DELEGATION_TOOLS, withoutDelegationNames } from '../src/delegation/compat.ts'
import { DelegationLedger } from '../src/delegation/ledger.ts'
import { DelegationRefusal, describeTargets, findTargets, resolveTarget, type Target } from '../src/delegation/targets.ts'
import { mountDelegation } from '../src/delegation/tool.ts'
import { botTargets } from '../src/mount-bot-relay.ts'

const target = (over: Partial<Target> & Pick<Target, 'kind' | 'id' | 'label'>): Target => ({
  aliases: [], description: `Does ${over.label}`, acceptsModel: false, start: async () => ({ id: 'child' }), ...over,
})
const reviewer = target({ kind: 'agent', id: 'agent_1', label: 'Reviewer (Yours)', aliases: ['Reviewer', 'agent_1'] })
const wren = target({ kind: 'bot', id: 'bot_wren', label: '@wren', aliases: ['wren', 'bot_wren', 'Wren Bot'] })
const codex = target({ kind: 'coding', id: 'codex', label: 'codex', aliases: ['Codex'], acceptsModel: true })
const codexBot = target({ kind: 'bot', id: 'bot_codex', label: '@codex', aliases: ['codex', 'bot_codex', 'Codex'] })
const all = [reviewer, wren, codex]

const user = { builtIn: false, hiddenGroups: new Set<string>() }
const builtIn = { builtIn: true, hiddenGroups: new Set<string>() }

describe('resolving a target name', () => {
  it('resolves label, plain name, id and @handle, case-insensitively', () => {
    expect(resolveTarget(all, 'Reviewer')).toBe(reviewer)
    expect(resolveTarget(all, 'reviewer (yours)')).toBe(reviewer)
    expect(resolveTarget(all, 'agent_1')).toBe(reviewer)
    expect(resolveTarget(all, '@Wren')).toBe(wren)
    expect(resolveTarget(all, 'wren')).toBe(wren)
    expect(resolveTarget(all, 'CODEX')).toBe(codex)
  })

  it('refuses an ambiguous or unknown name and lists the valid labels', () => {
    const a = target({ kind: 'agent', id: 'agent_ab12cd34', label: 'Reviewer (Yours ab12cd34)', aliases: ['Reviewer'] })
    const b = target({ kind: 'agent', id: 'agent_56ef7890', label: 'Reviewer (Yours 56ef7890)', aliases: ['Reviewer'] })
    expect(resolveTarget([a, b], 'Reviewer')).toEqual({ error: expect.stringContaining('Reviewer (Yours') })
    expect(resolveTarget([a, b], 'Reviewer (Yours ab12cd34)')).toBe(a)
    const unknown = resolveTarget(all, 'nobody') as { error: string }
    expect(unknown.error).toContain('Reviewer (Yours)')
    expect(unknown.error).toContain('@wren')
    expect(unknown.error).toContain('codex')
    expect(resolveTarget(all, '')).toEqual({ error: expect.stringContaining('codex') })
  })

  it('says why a tool the chat cannot use is missing, and does not offer another', () => {
    const missing = [{ label: 'claude-code', aliases: ['Claude Code'], reason: 'Claude Code needs a chat that runs in a sandbox; this chat has none.' }]
    expect(describeTargets(all, undefined, missing)).toContain('Not available in this chat: claude-code. Claude Code needs a chat that runs in a sandbox')
    expect(resolveTarget(all, 'Claude Code', missing)).toEqual({ error: expect.stringContaining('needs a chat that runs in a sandbox') })
    expect((resolveTarget(all, 'claude-code', missing) as { error: string }).error).not.toContain('Reviewer')
  })

  it('a bot called codex is reached by @codex, the coding tool by codex', () => {
    expect(resolveTarget([codexBot, codex], '@codex')).toBe(codexBot)
    expect(resolveTarget([codexBot, codex], 'codex')).toBe(codex)
    expect(resolveTarget([codex], '@codex')).toEqual({ error: expect.stringContaining('Unknown') })
  })
})

describe('what an old tool list allowed', () => {
  it('keeps what an old tool list allowed', () => {
    expect([...allowedKinds({ allow: ['read', 'subagent'] }, user)].sort()).toEqual(['agent', 'bot', 'coding', 'helper'])
    expect([...allowedKinds({ allow: ['read', 'delegate_to_agent'] }, builtIn)]).toEqual(['agent'])
    expect(allowedKinds({ deny: ['subagent_claude_code'] }, user).has('coding')).toBe(false)
    expect(allowedKinds({ deny: ['delegate'] }, user).size).toBe(0)
    // A built-in agent is documented as having no shell and no file writes: no plain helper or fork either (they would inherit neither mask).
    expect([...allowedKinds({ allow: ['read', 'delegate'] }, builtIn)].sort()).toEqual(['agent', 'bot', 'coding'])
    expect([...allowedKinds(null, builtIn)].sort()).toEqual(['agent', 'bot', 'coding'])
    // The crowned Agentry bot is the same.
    expect([...allowedKinds(null, { builtIn: false, withoutHelpers: true, hiddenGroups: new Set() })].sort()).toEqual(['agent', 'bot', 'coding'])
    expect(allowedKinds(null, user).size).toBe(5)
  })

  it('the tool groups helpers and bots remove their kinds', () => {
    expect([...allowedKinds(undefined, { builtIn: false, hiddenGroups: new Set(['helpers']) })]).toEqual(['bot'])
    expect(allowedKinds(undefined, { builtIn: false, hiddenGroups: new Set(['bots']) }).has('bot')).toBe(false)
  })

  it('removes every delegation name before DSH sees the mask', () => {
    expect(withoutDelegationNames({ allow: ['read', 'subagent_fork', 'delegate'], deny: ['delegate_to_bot'] })).toEqual({ allow: ['read'], deny: [] })
    expect(withoutDelegationNames({ allow: ['send_message', 'write'] })).toEqual({ allow: ['write'] })
    for (const name of OLD_DELEGATION_TOOLS) expect(withoutDelegationNames({ deny: [name, 'bash'] })).toEqual({ deny: ['bash'] })
    expect(withoutDelegationNames(undefined)).toBeUndefined()
  })
})

interface Registered extends ToolDefinition { execute(args: unknown, exec?: unknown): Promise<unknown> }

function harness(targets: Target[], over: { preferredCoding?: string } = {}) {
  const registered = new Map<string, Registered>()
  const ctx = { tools: { register(definition: Registered) { registered.set(definition.name, definition) } } }
  const continueRun = vi.fn(async (id: string) => id === 'run_1' ? { id } : undefined)
  const stop = vi.fn(async (id: string) => id === 'run_1')
  mountDelegation(ctx as never, { targets, ...over, list: async () => [{ id: 'run_1', label: 'codex', state: 'running' as const }], continueRun, stop })
  const call = async (name: string, args: unknown) =>
    JSON.parse(String(await registered.get(name)!.execute(args, { agent: { id: 'parent' }, signal: new AbortController().signal }))) as Record<string, unknown>
  return { registered, call, continueRun, stop }
}

describe('the delegate tool', () => {
  it('registers nothing without targets', () => {
    expect(harness([]).registered.size).toBe(0)
  })

  it('starts a target, and returns the answer only when the target waited', async () => {
    const waits = target({ kind: 'bot', id: 'b', label: '@b', start: async () => ({ id: 'run_9', answer: 'done', stopReason: 'error' }) })
    const quick = target({ kind: 'helper', id: 'helper', label: 'helper', start: async () => ({ id: 'run_8' }) })
    const { call } = harness([waits, quick])
    expect(await call('delegate', { to: '@b', task: 'x' })).toEqual({ id: 'run_9', answer: 'done', stop_reason: 'error' })
    expect(await call('delegate', { to: 'helper', task: 'x' })).toEqual({ started: true, id: 'run_8' })
    expect(await call('delegate', { to: 'helper', task: '  ' })).toEqual({ error: 'task must not be empty' })
  })

  it('continues by id without a target, and reports an unknown id', async () => {
    const { call, continueRun } = harness(all)
    expect(await call('delegate', { continue: 'run_1', task: 'now fix the test' })).toMatchObject({ started: true, id: 'run_1' })
    expect(continueRun).toHaveBeenCalledWith('run_1', expect.objectContaining({ task: 'now fix the test', continueId: 'run_1' }))
    expect(await call('delegate', { continue: 'nope', task: 'x' })).toMatchObject({ error: expect.stringContaining('delegations') })
  })

  it('a fork keeps the chat model; a target that takes none refuses one; a helper accepts one', async () => {
    const fork = target({ kind: 'fork', id: 'fork', label: 'fork' })
    const start = vi.fn(async () => ({ id: 'run_2' }))
    const helper = target({ kind: 'helper', id: 'helper', label: 'helper', acceptsModel: true, start })
    const { call } = harness([fork, helper, reviewer])
    expect(await call('delegate', { to: 'fork', task: 'x', model: 'm' })).toEqual({ error: "A fork keeps this chat's model." })
    expect(await call('delegate', { to: 'Reviewer', task: 'x', model: 'm' })).toMatchObject({ error: expect.stringContaining('does not take a model') })
    await call('delegate', { to: 'helper', task: 'x', model: 'm' })
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ task: 'x', model: 'm' }))
  })

  it('a refusal from a target becomes an error answer, anything else still fails the call', async () => {
    const busy = target({ kind: 'coding', id: 'codex', label: 'codex', start: async () => { throw new DelegationRefusal('Codex is still running here.') } })
    const broken = target({ kind: 'helper', id: 'helper', label: 'helper', start: async () => { throw new Error('boom') } })
    const { call } = harness([busy, broken])
    expect(await call('delegate', { to: 'codex', task: 'x' })).toEqual({ error: 'Codex is still running here.' })
    await expect(call('delegate', { to: 'helper', task: 'x' })).rejects.toThrow('boom')
  })

  it('lists delegations, stops one and searches the targets', async () => {
    const { call, stop } = harness(all)
    expect(await call('delegations', {})).toEqual({ delegations: [{ id: 'run_1', label: 'codex', state: 'running' }] })
    expect(await call('delegations', { stop: 'run_1' })).toEqual({ stopped: true, id: 'run_1' })
    expect(stop).toHaveBeenCalledWith('run_1')
    expect(await call('delegations', { stop: 'nope' })).toMatchObject({ error: expect.stringContaining('nope') })
    expect(await call('delegations', { find: 'wren' })).toEqual({ targets: [{ label: '@wren', description: 'Does @wren' }] })
  })
})

describe('describing the targets', () => {
  const many = (n: number): Target[] => [
    target({ kind: 'helper', id: 'helper', label: 'helper' }),
    target({ kind: 'coding', id: 'codex', label: 'codex' }),
    ...Array.from({ length: n }, (_, i) => target({ kind: 'agent', id: `a${String(i)}`, label: `Agent ${String(i)} (Yours)`, description: `Does job ${String(i)}` })),
  ]

  it('lists 20 targets, and above that asks for a search', () => {
    const twenty = describeTargets(many(18))
    expect(twenty).toContain('Agent 0 (Yours): Does job 0')
    expect(twenty).not.toContain('delegations with find')
    const over = describeTargets(many(19))
    expect(over).toContain('delegations')
    expect(over).not.toContain('Agent 0 (Yours)')
    expect(over).toContain('helper')
    expect(over).toContain('codex')
  })

  it('tells the model where coding work goes when one tool is preferred', () => {
    expect(describeTargets(all, 'codex')).toMatch(/Coding work goes to codex/u)
    expect(describeTargets(all)).not.toMatch(/Coding work goes to/u)
  })

  it('finds targets by words, at most ten', () => {
    expect(findTargets(many(30), 'job 2')).toHaveLength(10)
    expect(findTargets(all, 'REVIEWER').map(t => t.label)).toEqual(['Reviewer (Yours)'])
    expect(findTargets(all, '  ')).toEqual([])
  })
})

describe('bots as targets', () => {
  const contact = { id: 'bot_wren', name: 'Wren', handle: 'wren', department: 'Ops', departmentId: 'd', description: 'Watches the logs', model: 'm', crowned: false }

  const answer = Promise.resolve({ output: [{ type: 'output_text', text: 'All quiet' }], stopReason: 'completed' })
  const exec = (depth = 0) => ({ signal: new AbortController().signal, agent: { options: { subagentDepth: depth } } })

  it('in a bot chat the bot goes on: parent delivery, only the id comes back', async () => {
    const ledger = new DelegationLedger()
    const deliveries: string[] = []
    const [bot] = botTargets({
      contacts: [contact],
      ledger,
      background: true,
      pausedName: async () => undefined,
      start: async (_target, _task, _exec, delivery) => { deliveries.push(delivery); return { childId: 'child_1', result: answer } },
    })
    expect(bot).toMatchObject({ kind: 'bot', label: '@wren' })
    expect(await bot!.start({ task: 'check', exec: exec() })).toEqual({ id: 'child_1' })
    expect(deliveries).toEqual(['parent'])
    await vi.waitFor(() => { expect(ledger.get('child_1')?.state).toBe('done') })
  })

  it('a bot asked by a bot, and a card or schedule chat, wait for the answer', async () => {
    for (const [background, depth] of [[true, 1], [false, 0]] as const) {
      const deliveries: string[] = []
      const [bot] = botTargets({
        contacts: [contact],
        ledger: new DelegationLedger(),
        background,
        pausedName: async () => undefined,
        start: async (_target, _task, _exec, delivery) => { deliveries.push(delivery); return { childId: 'child_1', result: answer } },
      })
      expect(await bot!.start({ task: 'check', exec: exec(depth) })).toEqual({ id: 'child_1', answer: 'All quiet', stopReason: 'completed' })
      expect(deliveries).toEqual(['caller'])
    }
  })

  it('a paused bot is not asked: the caller is told why', async () => {
    const start = vi.fn()
    const [bot] = botTargets({ contacts: [contact], ledger: new DelegationLedger(), background: true, pausedName: async () => 'Wren', start })
    await expect(bot!.start({ task: 'check', exec: exec() })).rejects.toThrow('Wren is paused')
    expect(start).not.toHaveBeenCalled()
  })
})
