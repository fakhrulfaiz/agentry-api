import { describe, expect, it, vi } from 'vitest'
import type { ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { CallTracker, addAlwaysAllow, lowerMode } from '../src/approvals/levels.ts'
import type { ApprovalBridgeDeps } from '../src/approvals/approval-bridge.ts'
import type { ApprovalMode } from '../src/types.ts'
import { bridgeHarness } from './support/bridge-harness.ts'

/** A bridge whose chat `sess_1` has this level and remembered list; a helper `child_1` is capped by `helper`. */
function levelled(level: ApprovalMode, alwaysAllow: string[] = [], helper?: ApprovalMode) {
  const calls = new CallTracker()
  const state = { level, alwaysAllow }
  const remember = vi.fn(async (_session: string, keys: readonly string[]) => { state.alwaysAllow = addAlwaysAllow(state.alwaysAllow, keys) })
  const onAuto = vi.fn()
  const deps: Partial<ApprovalBridgeDeps> = {
    callOf: id => calls.get(id),
    policy: async (claim) => ({ level: claim.subagentId === undefined || helper === undefined ? state.level : lowerMode(state.level, helper), alwaysAllow: state.alwaysAllow }),
    remember,
    onAuto,
  }
  return { h: bridgeHarness(['sess_1'], deps), calls, remember, onAuto, state }
}

const request = (h: ReturnType<typeof bridgeHarness>, toolName: string, extra: Record<string, unknown> = {}, agent = 'sess_1'): ApprovalRequestEvent =>
  ({ agent: h.agent(agent), toolName, callId: `call_${toolName}`, reason: `ask ${toolName}`, ...extra }) as ApprovalRequestEvent

describe('approval levels', () => {
  it('full approves a command but still asks for publish_site and secret requests', async () => {
    const { h, calls, onAuto } = levelled('full')
    calls.record('call_bash', 'bash', { command: 'rm -rf build' })
    await expect(h.approve(request(h, 'bash', { reason: 'escalate sandbox to danger-full-access: clean' }))).resolves.toBe('allowed-once')
    expect(onAuto).toHaveBeenCalledWith('sess_1', expect.objectContaining({ toolName: 'bash', decidedBy: 'level' }))
    void h.approve(request(h, 'publish_site'))
    void h.approve(request(h, 'secret_request'))
    void h.approve(request(h, 'request_sign_in'))
    await h.flush()
    const pending = h.bridge.pending('sess_1')
    expect(pending.map(a => a.type === 'approval' && a.tool_name)).toEqual(['publish_site', 'secret_request', 'request_sign_in'])
    expect(pending.every(a => a.type === 'approval' && a.can_remember === false && a.remember_key === undefined)).toBe(true)
  })

  it('edits approves a file write in the workspace and asks for a command', async () => {
    const { h, calls } = levelled('edits')
    calls.record('call_write', 'write', { path: 'a.txt' })
    await expect(h.approve(request(h, 'write', { reason: 'escalate sandbox to workspace-write: save' }))).resolves.toBe('allowed-once')
    // Leaving the workspace is not an edit.
    void h.approve(request(h, 'write', { callId: 'call_w2', reason: 'escalate sandbox to danger-full-access: elsewhere' }))
    calls.record('call_bash', 'bash', { command: 'ls' })
    void h.approve(request(h, 'bash'))
    await h.flush()
    expect(h.bridge.pending('sess_1').map(a => a.type === 'approval' && a.tool_name)).toEqual(['write', 'bash'])
  })

  it('a command remembered inside the fence of an agent\'s program still asks when it wants to leave it', async () => {
    const { h, calls, state } = levelled('ask', ['cmd:npm test'])
    calls.record('call_bash', 'bash', { command: 'npm test' })
    await expect(h.approve(request(h, 'bash'))).resolves.toBe('allowed-once')
    calls.record('call_out', 'command_outside_folder', { command: 'npm test' })
    const asked = h.approve(request(h, 'command_outside_folder', { callId: 'call_out' }))
    await h.flush()
    const [pending] = h.bridge.pending('sess_1')
    expect(pending).toMatchObject({ tool_name: 'command_outside_folder', remember_key: 'cmd-outside:npm test' })
    expect(state.alwaysAllow).toEqual(['cmd:npm test'])
    void asked
  })

  it('on Windows remembers one PowerShell command, never every later one', async () => {
    const { h, calls, state } = levelled('ask', ['tool:pwsh@danger-full-access'])
    const outside = { reason: 'escalate sandbox to danger-full-access: outside the folder' }
    calls.record('call_pwsh', 'pwsh', { command: 'Get-Date' })
    h.log('sess_1', 'approval/asked', { id: 'x', toolName: 'pwsh', callId: 'call_pwsh' })
    // An entry saved before for the whole tool does not count any more.
    const first = h.approve(request(h, 'pwsh', outside))
    await h.flush()
    h.bridge.answer('sess_1', 'x', 'approve', undefined, { remember: true })
    await expect(first).resolves.toBe('allowed-once')
    await h.flush()
    expect(state.alwaysAllow).toContain('cmd:Get-Date')
    await expect(h.approve(request(h, 'pwsh', outside))).resolves.toBe('allowed-once')
    calls.record('call_other', 'pwsh', { command: 'Remove-Item C:\\ -Recurse' })
    void h.approve(request(h, 'pwsh', { ...outside, callId: 'call_other' }))
    await h.flush()
    expect(h.bridge.pending('sess_1')).toHaveLength(1)
  })

  it('asks as before on ask', async () => {
    const { h } = levelled('ask')
    void h.approve(request(h, 'bash'))
    await h.flush()
    expect(h.bridge.pending('sess_1')).toHaveLength(1)
  })

  it('remembering adds the key and the next same call is approved without asking', async () => {
    const { h, calls, remember, onAuto, state } = levelled('ask')
    calls.record('call_bash', 'bash', { command: 'npm test' })
    h.log('sess_1', 'approval/asked', { id: 'x', toolName: 'bash', callId: 'call_bash' })
    const first = h.approve(request(h, 'bash'))
    await h.flush()
    expect(h.bridge.pending('sess_1')[0]).toMatchObject({ can_remember: true, remember_key: 'cmd:npm test' })
    h.bridge.answer('sess_1', 'x', 'approve', undefined, { remember: true })
    await expect(first).resolves.toBe('allowed-once')
    await h.flush()
    expect(remember).toHaveBeenCalledWith('sess_1', ['cmd:npm test'])
    expect(state.alwaysAllow).toEqual(['cmd:npm test'])
    await expect(h.approve(request(h, 'bash', { callId: 'call_bash' }))).resolves.toBe('allowed-once')
    expect(onAuto).toHaveBeenCalledWith('sess_1', expect.objectContaining({ decidedBy: 'always_allow' }))
    // A different command still asks.
    calls.record('call_other', 'bash', { command: 'rm -rf /' })
    void h.approve(request(h, 'bash', { callId: 'call_other' }))
    await h.flush()
    expect(h.bridge.pending('sess_1')).toHaveLength(1)
  })

  it('keys an app action by slug and ignores remember on an always-ask item', async () => {
    const { h, calls, remember } = levelled('ask')
    calls.record('call_c', 'mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] })
    h.log('sess_1', 'approval/asked', { id: 'c', toolName: 'mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL', callId: 'call_c' })
    void h.approve(request(h, 'mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL', { callId: 'call_c' }))
    h.log('sess_1', 'approval/asked', { id: 'p', toolName: 'publish_site', callId: 'call_publish_site' })
    void h.approve(request(h, 'publish_site'))
    await h.flush()
    expect(h.bridge.pending('sess_1').find(a => a.type === 'approval' && a.id === 'c')).toMatchObject({ remember_key: 'composio:GMAIL_SEND_EMAIL' })
    h.bridge.answer('sess_1', 'p', 'approve', undefined, { remember: true })
    expect(remember).not.toHaveBeenCalled()
  })

  it('a helper never gets a higher level than its chat', async () => {
    const chatAsk = levelled('ask', [], 'full')
    void chatAsk.h.approve({ agent: chatAsk.h.child('child_1', 'sess_1'), toolName: 'bash', callId: 'c' as never, reason: 'r' } as ApprovalRequestEvent)
    await chatAsk.h.flush()
    expect(chatAsk.h.bridge.pending('sess_1')).toHaveLength(1)
    const helperAsk = levelled('full', [], 'ask')
    void helperAsk.h.approve({ agent: helperAsk.h.child('child_1', 'sess_1'), toolName: 'bash', callId: 'c' as never, reason: 'r' } as ApprovalRequestEvent)
    await helperAsk.h.flush()
    expect(helperAsk.h.bridge.pending('sess_1')).toHaveLength(1)
    const both = levelled('full', [], 'full')
    await expect(both.h.approve({ agent: both.h.child('child_1', 'sess_1'), toolName: 'bash', callId: 'c' as never, reason: 'r' } as ApprovalRequestEvent)).resolves.toBe('allowed-once')
  })
})
