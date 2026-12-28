/**
 * This computer's screen for an agent brain: a stdio MCP server per run, the person asked once per chat (the answer the
 * chat's own calls use too), Stop obeyed, the server gone with the run.
 */
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExternalApproval } from '../src/approvals/approval-bridge.ts'
import { CUA_MCP_PATCH } from '../src/package-files.ts'
import { appScreen, gatedScreen, type ScreenChild } from '../src/screen/brain-screen.ts'
import { askToUseScreen, forgetScreenAnswers, ScreenActivity, SCREEN_REFUSED_REASON, SCREEN_STOPPED_REASON, USE_SCREEN } from '../src/screen/computer-use.ts'

afterEach(() => { forgetScreenAnswers() })

// A stand-in MCP server: answers every request with its own method name.
const SERVER = 'process.stdin.setEncoding("utf8");let b="";process.stdin.on("data",d=>{b+=d;let i;while((i=b.indexOf("\\n"))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{echo:m.method}})+"\\n")}})'
const target: ScreenChild = { command: process.execPath, args: ['-e', SERVER], env: { PATH: process.env['PATH'] ?? '' } }

function relay(answers: Array<'allowed-once' | 'rejected'> = ['allowed-once'], activity = new ScreenActivity()) {
  const asked: ExternalApproval[] = []
  const call = gatedScreen({
    target, sessionId: 'sess_1', runId: 'run_1', signal: new AbortController().signal, activity,
    ask: async (_session, request) => { asked.push(request); return answers.shift() ?? 'rejected' },
  })
  return { call, asked, activity }
}
const tools = (id: number, name = 'click') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } })

describe('the brain\'s screen', () => {
  it('passes the protocol through and asks nothing until a tool is called', async () => {
    const { call, asked } = relay()
    expect(await call({ jsonrpc: '2.0', id: 1, method: 'initialize' })).toEqual({ jsonrpc: '2.0', id: 1, result: { echo: 'initialize' } })
    expect(await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined()
    expect(await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).toEqual({ jsonrpc: '2.0', id: 2, result: { echo: 'tools/list' } })
    expect(asked).toEqual([])
    call.close()
  })

  it('asks once per chat, the same question the chat\'s own calls use', async () => {
    const { call, asked, activity } = relay()
    expect(await call(tools(1))).toEqual({ jsonrpc: '2.0', id: 1, result: { echo: 'tools/call' } })
    expect(await call(tools(2))).toEqual({ jsonrpc: '2.0', id: 2, result: { echo: 'tools/call' } })
    expect(asked.map(a => [a.toolName, a.runId])).toEqual([[USE_SCREEN, 'run_1']])
    expect(activity.busy()).toBe(true)
    // The chat's own model asking next finds the answer already given.
    expect(await askToUseScreen({ sessionId: 'sess_1', approve: async () => 'rejected' })).toBeUndefined()
    call.close()
  })

  it('refuses when the person says no, and asks again next time', async () => {
    const { call, asked } = relay(['rejected', 'allowed-once'])
    const refused = await call(tools(1)) as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect(refused.result.isError).toBe(true)
    expect(refused.result.content[0]!.text).toBe(SCREEN_REFUSED_REASON)
    expect(await call(tools(2))).toMatchObject({ result: { echo: 'tools/call' } })
    expect(asked).toHaveLength(2)
    call.close()
  })

  it('refuses every call after Stop, without asking, and Stop ends the server', async () => {
    const { call, asked, activity } = relay()
    await call(tools(1))
    await activity.setStopped(true)
    const refused = await call(tools(2)) as { result: { content: Array<{ text: string }> } }
    expect(refused.result.content[0]!.text).toBe(SCREEN_STOPPED_REASON)
    expect(asked).toHaveLength(1)
  })

  it('answers with an error, not silence, when the server cannot start', async () => {
    const asked: unknown[] = []
    const call = gatedScreen({ target: { command: '/no/such/program', args: [], env: {} }, sessionId: 's', signal: new AbortController().signal, activity: new ScreenActivity(), ask: async (...args) => { asked.push(args); return 'allowed-once' } })
    expect(await call({ jsonrpc: '2.0', id: 7, method: 'initialize' })).toMatchObject({ id: 7, error: { message: 'The screen did not answer.' } })
    call.close()
  })
})

describe('which server a brain gets', () => {
  const here = (): boolean => true

  it('keeps the driver\'s Wayland mode for a brain\'s server too', () => {
    expect(appScreen({ platform: 'linux', exists: here, env: { AGENTRY_CUA_DRIVER: '/x/cua-driver', CUA_DRIVER_RS_ENABLE_WAYLAND: '1' } })?.env['CUA_DRIVER_RS_ENABLE_WAYLAND']).toBe('1')
  })
  it('Linux: the shipped cua-driver, telemetry off, only when the app passed it and it exists', () => {
    const screen = appScreen({ platform: 'linux', env: { AGENTRY_CUA_DRIVER: '/app/cua/cua-driver', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', AGENTRY_SECRETS_KEY: 'x', DEEPSEEK_API_KEY: 'y' }, exists: here })
    expect(screen).toMatchObject({ command: '/app/cua/cua-driver', args: ['mcp', '--no-overlay'], env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', CUA_DRIVER_RS_TELEMETRY_ENABLED: '0' } })
    expect(Object.keys(screen!.env)).not.toContain('AGENTRY_SECRETS_KEY')
    expect(Object.keys(screen!.env)).not.toContain('DEEPSEEK_API_KEY')
    expect(appScreen({ platform: 'linux', env: {}, exists: here })).toBeUndefined()
    expect(appScreen({ platform: 'linux', env: { AGENTRY_CUA_DRIVER: '/gone' }, exists: () => false })).toBeUndefined()
  })

  it('Windows and macOS: DSH\'s cua-mcp profile on this host\'s own runtime, in its own home, allowing because Agentry asked', () => {
    const screen = appScreen({
      platform: 'win32', exists: here, electron: true, execPath: 'C:\\app\\node.exe', argv: ['node', 'C:\\app\\dsh\\bin.js', '--profile', 'agents'],
      execArgv: ['--import', 'file:///C:/app/guard.mjs', '--no-warnings'], env: { AGENTRY_HOST_HOME: 'C:\\Users\\p', DSH_HOME: 'C:\\d', SystemRoot: 'C:\\Windows', DEEPSEEK_API_KEY: 'y' },
    })
    expect(screen).toMatchObject({ command: 'C:\\app\\node.exe', args: ['--no-warnings', 'C:\\app\\dsh\\bin.js', '--profile', 'cua-mcp', '--patch', CUA_MCP_PATCH], env: { DSH_CUA_CONSENT: 'allow', ELECTRON_RUN_AS_NODE: '1', SystemRoot: 'C:\\Windows' } })
    expect(screen!.env['DSH_HOME']).toMatch(/agentry-cua-mcp$/)
    expect(Object.keys(screen!.env)).not.toContain('DEEPSEEK_API_KEY')
    // The real mouse and keyboard stay blocked: without that patch there is no screen at all.
    expect(readFileSync(CUA_MCP_PATCH, 'utf8').match(/blockSystemInput: true/gu)).toHaveLength(2)
    expect(appScreen({ platform: 'win32', exists: file => file !== CUA_MCP_PATCH, argv: ['node', 'C:\\b.js'], env: { AGENTRY_HOST_HOME: 'C:\\p' } })).toBeUndefined()
    // Not the desktop app: no screen.
    expect(appScreen({ platform: 'darwin', exists: here, argv: ['node', '/x/bin.js'], env: {} })).toBeUndefined()
  })
})
