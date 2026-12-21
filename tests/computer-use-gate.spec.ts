/**
 * DSH's computer use under Agentry's rules: refused with the switch off or after Stop, otherwise put to the approval
 * bridge (which the chat's level and "Always allow" then decide), and the activity the tray reads.
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { decideRequest, describeRequest } from '../src/approvals/levels.ts'
import { installComputerUseGate, programExcerpt, ScreenActivity, SCREEN_OFF_REASON, SCREEN_STOPPED_REASON } from '../src/screen/computer-use.ts'

type Hook = (exec: { name: string; arguments?: unknown; agent?: unknown }, ...rest: unknown[]) => Promise<unknown>

function gateOf(screen: boolean, activity = new ScreenActivity()) {
  const hooks = new Map<string, Hook>()
  installComputerUseGate({ on: (event: string, fn: Hook) => { hooks.set(event, fn) } } as unknown as Context, { screen, activity })
  const call = (name: string, args: unknown = {}, agent: unknown = {}) => hooks.get('tools/pre-execute')!({ name, arguments: args, agent }, async () => 'ran')
  return { call, activity, hooks }
}

describe('the computer-use gate', () => {
  it('refuses with the switch off, after Stop, and lets other tools through', async () => {
    expect(await gateOf(false).call('cua_run_code')).toEqual({ kind: 'deny', reason: SCREEN_OFF_REASON })
    const stopped = gateOf(true)
    await stopped.activity.setStopped(true)
    expect(await stopped.call('cua_run_code')).toEqual({ kind: 'deny', reason: SCREEN_STOPPED_REASON })
    expect(await gateOf(false).call('bash')).toBe('ran')
  })

  it('asks with the switch on, showing the program; the chat\'s level decides who answers', async () => {
    const { call } = gateOf(true)
    const decision = await call('cua_run_code', { code: 'await app.click(\n "Send")' }) as { kind: string; reason: string }
    expect(decision.kind).toBe('ask')
    expect(decision.reason).toContain('await app.click( "Send")')
    const info = describeRequest({ toolName: 'cua_run_code' }, undefined, 'mcp__composio__')
    expect(decideRequest({ level: 'full', alwaysAllow: [], info })).toBe('level')
    expect(decideRequest({ level: 'ask', alwaysAllow: [], info })).toBeUndefined()
    expect(decideRequest({ level: 'edits', alwaysAllow: [], info })).toBeUndefined()
    expect(decideRequest({ level: 'ask', alwaysAllow: ['tool:cua_run_code'], info })).toBe('always_allow')
  })

  it('Stop ends running programs and clears busy', async () => {
    const activity = new ScreenActivity()
    const released: unknown[] = []
    activity.watch({ on: () => undefined, get: (name: string) => name === 'cuaPrograms' ? { release: async (agent: unknown) => { released.push(agent) } } : undefined } as unknown as Context)
    const agent = { id: 1 }
    const { call } = gateOf(true, activity)
    await call('cua_run_code', {}, agent)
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
    expect(programExcerpt({ code: 'x'.repeat(500) }).length).toBe(240)
  })
})
