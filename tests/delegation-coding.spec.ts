/**
 * Coding tools as delegation targets: who is listed, what a helper under a chat gets, what waits for a delegation
 * (a kanban card here; a bot turn in room-turns.spec.ts), and the chat's own `delegate` over the preset's.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { childCodingTargets, childDelegate } from '../src/coding/child.ts'
import { codingHost, setCodingHost } from '../src/coding/host.ts'
import { codingTargets, allowedCoding } from '../src/coding/targets.ts'
import { release, reservationOf } from '../src/coding/run.ts'
import { DelegationLedger } from '../src/delegation/ledger.ts'
import { OpenDelegations } from '../src/delegation/open.ts'
import { watchCardTurn } from '../src/kanban/watch.ts'
import { hostWith } from './support/coding-host.ts'

const owner = ownerId('alice')

/** A `ctx` whose `subagents` service records what is started and answers with a finished run. */
function fakeCtx(answer = 'All done') {
  const started: Array<{ provider: string; delivery: string; request: Record<string, unknown> }> = []
  const subagents = {
    startActivation: vi.fn(async (spec: { provider: string; delivery: string; request: Record<string, unknown> }) => {
      started.push(spec)
      return { childId: 'run_1', result: Promise.resolve({ output: [{ type: 'text', text: answer }], stopReason: 'completed' }) }
    }),
    sendMessage: vi.fn(),
    interrupt: vi.fn(),
  }
  const ctx = { get: (name: string) => name === 'subagents' ? subagents : undefined } as unknown as Context
  return { ctx, started, subagents }
}

const input = (over: Partial<Parameters<typeof codingTargets>[0]> = {}): Parameters<typeof codingTargets>[0] => ({
  owner,
  sandboxId: 'sbx_1',
  delegation: undefined,
  signedIn: ['claude-code'],
  wait: false,
  agentCtx: fakeCtx().ctx,
  ledger: new DelegationLedger(),
  ...over,
})

const labels = (over: Partial<Parameters<typeof codingTargets>[0]> = {}): string[] => codingTargets(input(over)).map(target => target.label)

afterEach(() => {
  setCodingHost(undefined)
  release('sbx_1')
})

describe('which coding tools are listed', () => {
  it('lists only signed-in tools the agent may use, and none without a sandbox', () => {
    setCodingHost(hostWith({}))
    expect(labels()).toEqual(['claude-code'])
    expect(labels({ signedIn: [] })).toEqual([])
    // Only a tool that has an adapter can be listed.
    expect(labels({ signedIn: ['opencode'] })).toEqual([])
    expect(labels({ delegation: { mode: 'choose', agent_ids: ['claude-code'] } })).toEqual(['claude-code'])
    expect(labels({ delegation: { mode: 'choose', agent_ids: ['agent_x'] } })).toEqual([])
    expect(labels({ delegation: { mode: 'off', agent_ids: [] } })).toEqual([])
    expect(labels({ sandboxId: undefined })).toEqual([])
  })

  it('lists Codex next to Claude Code once it is signed in, and an agent can be limited to either', () => {
    setCodingHost(hostWith({ tools: ['claude-code', 'codex'] }))
    expect(labels({ signedIn: ['claude-code', 'codex'] })).toEqual(['claude-code', 'codex'])
    expect(labels({ signedIn: ['codex'] })).toEqual(['codex'])
    expect(labels({ signedIn: ['claude-code', 'codex'], delegation: { mode: 'choose', agent_ids: ['codex'] } })).toEqual(['codex'])
  })

  it('applies the delegation mode to any set of tools', () => {
    expect(allowedCoding(undefined, ['codex', 'claude-code'])).toEqual(['codex', 'claude-code'])
    expect(allowedCoding({ mode: 'choose', agent_ids: ['claude-code', 'agent_x'] }, ['codex', 'claude-code'])).toEqual(['claude-code'])
    expect(allowedCoding({ mode: 'off', agent_ids: [] }, ['codex'])).toEqual([])
  })

  it('lists nothing before the coding host is installed', () => {
    expect(labels()).toEqual([])
  })
})

describe('starting a run', () => {
  it('a chat starts it and goes on; the sandbox is reserved for the run', async () => {
    setCodingHost(hostWith({}))
    const fake = fakeCtx()
    const ledger = new DelegationLedger()
    const [target] = codingTargets(input({ agentCtx: fake.ctx, ledger }))
    const started = await target!.start({ task: 'fix it', exec: { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } })
    expect(started).toEqual({ id: 'run_1' })
    expect(fake.started[0]).toMatchObject({ provider: 'coding-sbx_1', delivery: 'parent' })
    expect(fake.started[0]!.request['maxDepth']).toBeUndefined()
    expect(ledger.get('run_1')).toMatchObject({ label: 'Claude Code', kind: 'coding' })
  })

  it("uses the owner's default model when the call names none, and the call's model when it does", async () => {
    setCodingHost(hostWith({ defaultModel: async (_owner, tool) => tool === 'claude-code' ? 'opus' : undefined }))
    const fake = fakeCtx()
    // The fake service never takes the reservation, so it still holds what the call asked for.
    const done = (childId: string) => ({ childId, result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }) })
    const [target] = codingTargets(input({ agentCtx: fake.ctx }))
    const exec = { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal }
    fake.subagents.startActivation.mockImplementationOnce(async () => { expect(reservationOf('sbx_1')).toMatchObject({ tool: 'claude-code', model: 'opus' }); return done('run_1') })
    await target!.start({ task: 'one', exec })
    release('sbx_1')
    fake.subagents.startActivation.mockImplementationOnce(async () => { expect(reservationOf('sbx_1')).toMatchObject({ tool: 'claude-code', model: 'sonnet' }); return done('run_2') })
    await target!.start({ task: 'two', model: 'sonnet', exec })
    release('sbx_1')
    setCodingHost(hostWith({}))
    const [plain] = codingTargets(input({ agentCtx: fake.ctx }))
    fake.subagents.startActivation.mockImplementationOnce(async () => { expect(reservationOf('sbx_1')?.model).toBeUndefined(); return done('run_3') })
    await plain!.start({ task: 'three', exec })
  })

  it('refuses a second run in the sandbox while one is reserved', async () => {
    setCodingHost(hostWith({}))
    const fake = fakeCtx()
    // The first start never reaches a provider here, so its reservation is still held.
    const [target] = codingTargets(input({ agentCtx: fake.ctx }))
    await target!.start({ task: 'one', exec: { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } })
    await expect(target!.start({ task: 'two', exec: { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } })).rejects.toThrow(/still running/u)
  })

  it('gives the sandbox back when the start fails', async () => {
    setCodingHost(hostWith({}))
    const fake = fakeCtx()
    fake.subagents.startActivation.mockRejectedValueOnce(new Error('no slot'))
    const [target] = codingTargets(input({ agentCtx: fake.ctx }))
    const exec = { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal }
    await expect(target!.start({ task: 'one', exec })).rejects.toThrow('no slot')
    await expect(target!.start({ task: 'again', exec })).resolves.toEqual({ id: 'run_1' })
  })
})

describe('a helper under a chat', () => {
  const helper = { session: { id: 'helper_1', header: { delegationDepth: 1 } } }
  const chat = { session: { id: 'sess_a', header: {} } }

  it('gets coding tools only, and waits for the answer', async () => {
    setCodingHost(hostWith({ rootSession: id => id === 'helper_1' ? 'sess_a' : id }))
    const host = (await import('../src/coding/host.ts')).codingHost()!
    host.chats.set('sess_a', { owner: 'alice', delegation: undefined })
    const fake = fakeCtx('The tests pass')
    const targets = await childCodingTargets(fake.ctx, 'sbx_1', helper)
    expect(targets.map(target => target.kind)).toEqual(['coding'])
    const tool = childDelegate(fake.ctx, 'sbx_1')
    const result = JSON.parse(await tool.definition.execute({ to: 'claude-code', task: 'fix it' }, { agent: helper, signal: new AbortController().signal } as never) as string) as Record<string, unknown>
    expect(result).toMatchObject({ id: 'run_1', answer: 'The tests pass' })
    expect(result['started']).toBeUndefined()
    expect(fake.started[0]).toMatchObject({ delivery: 'caller' })
  })

  it('refuses a chat itself (setup hides the preset one from a chat, src/agent-setup.ts)', async () => {
    setCodingHost(hostWith({}))
    ;(await import('../src/coding/host.ts')).codingHost()!.chats.set('sess_a', { owner: 'alice', delegation: undefined })
    const answer = JSON.parse(await childDelegate(fakeCtx().ctx, 'sbx_1').definition.execute({ to: 'claude-code', task: 'x' }, { agent: chat, signal: new AbortController().signal } as never) as string) as { error?: string }
    expect(answer.error).toMatch(/No coding tool/u)
  })

  it('gets nothing when the chat has delegation off, and the delegate refuses', async () => {
    setCodingHost(hostWith({ rootSession: id => id === 'helper_1' ? 'sess_a' : id }))
    ;(await import('../src/coding/host.ts')).codingHost()!.chats.set('sess_a', { owner: 'alice', delegation: { mode: 'off', agent_ids: [] } })
    const fake = fakeCtx()
    expect(await childCodingTargets(fake.ctx, 'sbx_1', helper)).toEqual([])
    const tool = childDelegate(fake.ctx, 'sbx_1')
    const answer = JSON.parse(await tool.definition.execute({ to: 'claude-code', task: 'x' }, { agent: helper, signal: new AbortController().signal } as never) as string) as { error?: string }
    expect(answer.error).toMatch(/No coding tool/u)
    expect(fake.started).toEqual([])
  })

  it('gets nothing for a chat that is not known (a chat without a sandbox)', async () => {
    setCodingHost(hostWith({ rootSession: id => id === 'helper_1' ? 'sess_zzz' : id }))
    expect(await childCodingTargets(fakeCtx().ctx, 'sbx_1', helper)).toEqual([])
  })
})

describe('open delegations', () => {
  it('fires onIdle once, when the last one closes', () => {
    const open = new OpenDelegations()
    const done = vi.fn()
    open.opened('r', 'a')
    open.opened('r', 'b')
    open.onIdle('r', done)
    open.closed('r', 'a')
    expect(open.isOpen('r')).toBe(true)
    expect(done).not.toHaveBeenCalled()
    open.closed('r', 'b')
    expect(open.isOpen('r')).toBe(false)
    expect(done).toHaveBeenCalledTimes(1)
    open.closed('r', 'b')
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('a ledger entry with a result keeps its chat open until the result settles', async () => {
    const open = new OpenDelegations()
    const ledger = new DelegationLedger({ opened: id => { open.opened('r', id) }, closed: id => { open.closed('r', id) } })
    let finish!: (value: unknown) => void
    ledger.add({ id: 'run_1', label: 'Claude Code', kind: 'coding' }, new Promise(resolve => { finish = resolve }))
    expect(open.isOpen('r')).toBe(true)
    finish({ stopReason: 'completed' })
    await vi.waitFor(() => { expect(open.isOpen('r')).toBe(false) })
  })
})

describe('a kanban card', () => {
  it('moves to review only after the delegation ends', async () => {
    const open = new OpenDelegations()
    let emit!: (event: { type: string }) => void
    const watched = watchCardTurn({ subscribe: (_id, listener) => { emit = listener; return () => undefined }, open }, 'sess_a')
    let settled: string | undefined
    void watched.then((outcome) => { settled = outcome })
    open.opened('sess_a', 'run_1')
    emit({ type: 'agent.session.idle' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(settled).toBeUndefined()
    open.closed('sess_a', 'run_1')
    emit({ type: 'agent.session.idle' })
    expect(await watched).toBe('idle')
  })
})

describe('how many runs a model may start without a person writing', () => {
  const exec = { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal }

  it('refuses the eleventh run in a chat and tells the model to ask the user; a message of a person starts the count over', async () => {
    setCodingHost(hostWith({}))
    const fake = fakeCtx()
    const [target] = codingTargets(input({ agentCtx: fake.ctx }))
    for (let i = 0; i < 10; i += 1) {
      await target!.start({ task: `run ${String(i)}`, exec })
      release('sbx_1')
    }
    await expect(target!.start({ task: 'one more', exec })).rejects.toThrow(/ask whether to go on/u)
    expect(fake.started).toHaveLength(10)
    // Another chat is not affected, and neither is the same chat after a person wrote.
    const other = { agent: { session: { id: 'sess_b' } }, signal: exec.signal }
    await target!.start({ task: 'elsewhere', exec: other })
    release('sbx_1')
    codingHost()!.budget.reset('sess_a')
    await target!.start({ task: 'again', exec })
  })

  it('counts a follow-up the model sends to a run, but not a refused start', async () => {
    setCodingHost(hostWith({ findRun: async () => ({ id: 'run_1', object: 'external_run', session_id: 'sess_a', name: 'Claude Code', provider: 'claude-code', prompt: 'p', status: 'completed', created_at: 1 }) }))
    const fake = fakeCtx()
    const [target] = codingTargets(input({ agentCtx: fake.ctx }))
    for (let i = 0; i < 9; i += 1) {
      await target!.start({ task: `run ${String(i)}`, exec })
      release('sbx_1')
    }
    await target!.start({ task: 'tenth', exec, continueId: 'run_1' })
    release('sbx_1')
    await expect(target!.start({ task: 'eleventh', exec })).rejects.toThrow(/ask whether to go on/u)
  })
})
