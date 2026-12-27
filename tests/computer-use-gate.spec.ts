/**
 * DSH's computer use under Agentry's rules: refused with the switch off or after Stop; one question per chat (the
 * approval bridge's level and "Always allow" decide who answers); the activity the tray reads; the host-wide switch.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ExternalApproval } from '../src/approvals/approval-bridge.ts'
import { decideRequest, describeRequest } from '../src/approvals/levels.ts'
import { forgetScreenAnswers, installComputerUseGate, ScreenActivity, SCREEN_OFF_REASON, SCREEN_REFUSED_REASON, SCREEN_STOPPED_REASON, USE_SCREEN } from '../src/screen/computer-use.ts'
import { anyScreenOn, HostComputerUse, watchAgents } from '../src/screen/host-switch.ts'

type Hook = (exec: { name: string; arguments?: unknown; agent?: unknown }, ...rest: unknown[]) => Promise<unknown>

afterEach(() => { forgetScreenAnswers() })

function gateOf(screen: boolean, answers: Array<'allowed-once' | 'rejected'> = ['allowed-once'], activity = new ScreenActivity()) {
  const hooks = new Map<string, Hook>()
  const asked: ExternalApproval[] = []
  installComputerUseGate({ on: (event: string, fn: Hook) => { hooks.set(event, fn) } } as unknown as Context, {
    screen, sessionId: 'sess_1', activity,
    approve: async (_session, request) => { asked.push(request); return answers.shift() ?? 'rejected' },
  })
  const call = (name: string, args: unknown = {}, agent: unknown = {}) => hooks.get('tools/pre-execute')!({ name, arguments: args, agent }, async () => 'ran')
  return { call, activity, asked }
}

describe('the computer-use gate', () => {
  it('refuses with the switch off, after Stop, and lets other tools through', async () => {
    const off = gateOf(false)
    expect(await off.call('cua_run_code')).toEqual({ kind: 'deny', reason: SCREEN_OFF_REASON })
    expect(off.asked).toEqual([])
    const stopped = gateOf(true)
    await stopped.activity.setStopped(true)
    expect(await stopped.call('cua_run_code')).toEqual({ kind: 'deny', reason: SCREEN_STOPPED_REASON })
    expect(await off.call('bash')).toBe('ran')
  })

  it('covers the cua-driver adapter\'s tools (Linux) with the same rules', async () => {
    const off = gateOf(false)
    expect(await off.call('mcp__cua-driver-mcp__click')).toEqual({ kind: 'deny', reason: SCREEN_OFF_REASON })
    const on = gateOf(true)
    expect(await on.call('mcp__cua-driver-mcp__list_windows')).toBe('ran')
    expect(await on.call('mcp__cua-driver-mcp__click')).toBe('ran')
    expect(on.asked.map(a => a.toolName)).toEqual([USE_SCREEN])
    expect(on.activity.busy()).toBe(true)
    await on.activity.setStopped(true)
    expect(await on.call('mcp__cua-driver-mcp__click')).toEqual({ kind: 'deny', reason: SCREEN_STOPPED_REASON })
  })

  it('asks once per chat, then runs every program unasked', async () => {
    const { call, asked } = gateOf(true)
    expect(await call('cua_run_code')).toBe('ran')
    expect(await call('cua_run_code')).toBe('ran')
    expect(asked.map(a => a.toolName)).toEqual([USE_SCREEN])
  })

  it('a no refuses the call and asks again next time', async () => {
    const { call, asked } = gateOf(true, ['rejected', 'allowed-once'])
    expect(await call('cua_run_code')).toEqual({ kind: 'deny', reason: SCREEN_REFUSED_REASON })
    expect(await call('cua_run_code')).toBe('ran')
    expect(asked).toHaveLength(2)
  })

  it('Full access and an always-allow entry skip the question; Ask and Auto-accept edits do not', () => {
    const info = describeRequest({ toolName: USE_SCREEN }, { name: USE_SCREEN, arguments: {} }, 'mcp__composio__')
    expect(decideRequest({ level: 'full', alwaysAllow: [], info })).toBe('level')
    expect(decideRequest({ level: 'ask', alwaysAllow: [], info })).toBeUndefined()
    expect(decideRequest({ level: 'edits', alwaysAllow: [], info })).toBeUndefined()
    expect(decideRequest({ level: 'ask', alwaysAllow: ['tool:use_screen'], info })).toBe('always_allow')
  })

  it('Stop ends running programs and clears busy', async () => {
    const activity = new ScreenActivity()
    const released: unknown[] = []
    activity.watch({ on: () => undefined, get: (name: string) => name === 'cuaPrograms' ? { release: async (agent: unknown) => { released.push(agent) } } : undefined } as unknown as Context)
    const agent = { id: 1 }
    await gateOf(true, ['allowed-once'], activity).call('cua_run_code', {}, agent)
    activity.touch('sess_1')
    expect(activity.busy()).toBe(true)
    expect(activity.sessionId()).toBe('sess_1')
    await activity.setStopped(true)
    expect(released).toEqual([agent])
    expect(activity.busy()).toBe(false)
  })

  it('is busy for a few seconds after an operation', () => {
    const activity = new ScreenActivity()
    activity.touch('s', 1000)
    expect(activity.busy(5000)).toBe(true)
    expect(activity.busy(7000)).toBe(false)
  })
})

describe('the host-wide switch', () => {
  const agents = (list: Array<{ id: string; screen?: boolean }>) => ({
    list: async () => ({ object: 'list', data: list, first_id: null, last_id: null, has_more: false }),
  }) as never

  it('finds an agent or bot with the screen on', async () => {
    expect(await anyScreenOn({ agents: agents([{ id: 'a' }, { id: 'b', screen: true }]) }, ['local' as never])).toBe(true)
    expect(await anyScreenOn({ agents: agents([{ id: 'a' }]) }, ['local' as never])).toBe(false)
  })

  it('turns DSH\'s computer use on or off when the answer changes, and only then', async () => {
    const updates: unknown[] = []
    // Like Cordis: `ctx.settings` itself throws; only `get` answers.
    const settings = { update: async (ns: string, patch: object) => { updates.push([ns, patch]) } }
    const saved: { options: { id: string; config: Record<string, unknown> } } = { options: { id: 'ui-cua', config: { enabled: true } } }
    const services: Record<string, unknown> = { settings, configEditor: { entries: () => [saved] } }
    const ctx = { get: (name: string) => services[name], get settings(): never { throw new Error('no settings service') }, logger: { debug: () => undefined } } as unknown as Context
    let list: Array<{ id: string; screen?: boolean }> = []
    const host = new HostComputerUse()
    host.attach(ctx, { agents: agents(list) as never } as never, ['local' as never])
    await host.settled()
    // The person allowed the real mouse and keyboard: that stays.
    saved.options.config = { enabled: false, blockSystemInput: false }
    list = [{ id: 'a', screen: true }]
    const store = { agents: { list: async () => ({ data: list, last_id: null, has_more: false }) } }
    host.attach(ctx, store as never, ['local' as never])
    await host.settled()
    host.changed(); await host.settled()
    // Nobody chose yet (a line saved by an older version): the real mouse and keyboard are off, not DSH's default.
    expect(updates).toEqual([['ui-cua', { enabled: false, blockSystemInput: true }], ['ui-cua', { enabled: true }]])
  })

  it('tells the switch after an agent is created, updated or deleted', async () => {
    let changes = 0
    const base = { create: async (_o: unknown, v: unknown) => v, update: async (_o: unknown, _i: unknown, v: unknown) => v, delete: async () => true } as never
    const watched = watchAgents(base, () => { changes++ })
    await watched.create('o' as never, { id: 'a' } as never)
    await watched.update('o' as never, 'a', { id: 'a' } as never)
    await watched.delete('o' as never, 'a')
    expect(changes).toBe(3)
  })
})
