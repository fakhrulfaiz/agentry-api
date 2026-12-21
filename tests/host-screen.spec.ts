/**
 * This computer's screen: the first call in a chat asks whether the screen may be used at all, each action is put to the
 * chat's approvals while reading is not, a refusal never reaches the screen, and the agents get it without its token on
 * their command line.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ExternalApproval } from '../src/approvals/approval-bridge.ts'
import { describeRequest } from '../src/approvals/levels.ts'
import { openingLines, sdkArgs, sdkServers } from '../src/coding/claude-control.ts'
import { codexAdapter } from '../src/coding/codex.ts'
import { SCREEN_TOKEN_ENV } from '../src/coding/browser-relay.ts'
import { forgetScreenAnswers, gatedScreen, USE_SCREEN } from '../src/screen/host-screen.ts'

afterEach(() => { forgetScreenAnswers() })

function setUp(answers: Array<'allowed-once' | 'rejected'>) {
  const asked: ExternalApproval[] = []
  const sent: unknown[] = []
  const call = gatedScreen({
    target: { url: 'http://127.0.0.1:1/mcp', token: 't0k' },
    sessionId: 'sess_1',
    ask: async (_session, request) => { asked.push(request); return answers.shift() ?? 'rejected' },
    signal: new AbortController().signal,
    request: (async (_url: string, init: RequestInit) => {
      const message = JSON.parse(String(init.body)) as { id: number }
      sent.push(message)
      expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer t0k')
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } }))
    }) as typeof fetch,
  })
  return { call, asked, sent }
}

const tool = (id: number, name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })

describe('the gated screen', () => {
  it('asks once whether the screen may be used, then puts each action (not a read) to the approvals', async () => {
    const { call, asked, sent } = setUp(['allowed-once', 'allowed-once'])
    await call(tool(1, 'get_window_state', { pid: 4 }))
    expect(asked.map(a => a.toolName)).toEqual([USE_SCREEN])
    await call(tool(2, 'click', { pid: 4, element_label: 'Send' }))
    expect(asked.map(a => a.toolName)).toEqual([USE_SCREEN, 'screen_click'])
    expect(asked[1]!.prompt).toBe('Click "Send" on your screen')
    await call(tool(3, 'list_windows'))
    expect(asked).toHaveLength(2)
    expect(sent).toHaveLength(3)
  })

  it('a refusal never reaches the screen', async () => {
    const { call, sent } = setUp(['rejected'])
    const reply = await call(tool(1, 'click', { pid: 4 })) as { result: { isError: boolean } }
    expect(reply.result.isError).toBe(true)
    expect(sent).toEqual([])
  })

  it('the first question asks at every level, and an action is remembered by its tool', () => {
    expect(describeRequest({ toolName: USE_SCREEN }, undefined, 'mcp__composio__').alwaysAsk).toBe(true)
    expect(describeRequest({ toolName: 'screen_click' }, { name: 'screen_click', arguments: {} }, 'mcp__composio__').keys).toEqual(['tool:screen_click'])
  })
})

describe('the screen for agents', () => {
  it('Claude Code declares it on its control channel', () => {
    const host = { approve: async () => 'allowed' as const, screen: async () => undefined }
    expect(sdkServers(host)).toEqual(['screen'])
    expect(sdkArgs(sdkServers(host))).toEqual(['--mcp-config', JSON.stringify({ mcpServers: { screen: { type: 'sdk', name: 'screen' } } })])
    expect(openingLines('do it', ['screen'])).toContain('"sdkMcpServers":["screen"]')
  })

  it('Codex gets the address with the token left to the environment', () => {
    const args = codexAdapter().argv({ task: 'x', cwd: '/w', sessionId: 's', screenServer: { url: 'http://127.0.0.1:9/mcp', tokenEnv: SCREEN_TOKEN_ENV } })
    expect(args).toContain('mcp_servers.screen.url="http://127.0.0.1:9/mcp"')
    expect(args).toContain(`mcp_servers.screen.bearer_token_env_var="${SCREEN_TOKEN_ENV}"`)
    expect(args.join(' ')).not.toContain('t0k')
  })
})

describe('the person\'s address bar', () => {
  it('opens only web addresses, and back and forward run only the page\'s own history', async () => {
    const { parseInputEvent, toCdpCommand } = await import('../src/sandbox/browser-input.ts')
    expect(parseInputEvent({ type: 'navigate', url: 'https://example.com/a' })).toEqual({ type: 'navigate', url: 'https://example.com/a' })
    expect(parseInputEvent({ type: 'navigate', url: 'file:///etc/passwd' })).toBeUndefined()
    expect(parseInputEvent({ type: 'navigate', url: 'javascript:alert(1)' })).toBeUndefined()
    expect(parseInputEvent({ type: 'history', action: 'eval' })).toBeUndefined()
    expect(toCdpCommand({ type: 'navigate', url: 'https://example.com/' })).toEqual({ method: 'Page.navigate', params: { url: 'https://example.com/' } })
    expect(toCdpCommand({ type: 'history', action: 'back' })).toEqual({ method: 'Runtime.evaluate', params: { expression: 'history.back()' } })
    expect(toCdpCommand({ type: 'history', action: 'reload' })).toEqual({ method: 'Page.reload', params: {} })
  })
})
