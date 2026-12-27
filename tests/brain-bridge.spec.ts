import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type { ExternalApproval } from '../src/approvals/approval-bridge.ts'
import { agentryTools } from '../src/coding/agentry-tools.ts'
import { MemorySessionDataService, createLiveSession } from './support/live-session.ts'

async function composed() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  for (const plugin of [MemorySessionDataService, SessionStore, SessionProjectionRegistry, ApprovalService, SystemPrompt, Tools, NativeRegistry]) await ctx.plugin(plugin as never, undefined as never)
  // No `turn/start`: a brain's run has no open turn.
  const agent = { session: await createLiveSession(ctx, { id: SessionId('s1') }) }
  const ran: string[] = []
  const register = (name: string, body?: (exec: { agent?: unknown }) => Promise<unknown>) => ctx.tools.register({
    name, description: `does ${name}`, parameters: { type: 'object', properties: { q: { type: 'string' } } },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }] },
    execute: async (_args: unknown, exec: { agent?: unknown }) => { ran.push(name); await body?.(exec); return `ran ${name}` },
  } as never)
  register('read_thing')
  ctx.tools.register({ name: 'echo_thing', description: 'echo', parameters: { type: 'object', properties: { q: { type: 'string' } } }, output: { schema: { type: 'string' }, render: (_a: unknown, v: unknown) => [{ type: 'text', text: String(v) }] }, execute: async (args: { q: string }) => args.q } as never)
  register('send_thing')
  register('bash')
  register('direct_thing', async (exec) => { await ctx.approval.request({ agent: exec.agent as never, toolName: 'direct_thing', reason: 'x' }) })
  ctx.on('tools/pre-execute', (async (exec: { name: string }, next: () => Promise<unknown>) => exec.name === 'send_thing' ? { kind: 'ask', reason: 'send it' } : next()) as never)
  const ask = vi.fn<(sessionId: string, request: ExternalApproval) => Promise<ApprovalOutcome>>(async () => 'allowed-once')
  const abort = new AbortController()
  const toolset = (runId = 'run1') => agentryTools({ ctx, agent, sessionId: 's1', runId, signal: abort.signal, ask })
  return { ctx, agent, ran, ask, abort, toolset }
}

type Reply = { result: { tools?: Array<{ name: string; inputSchema: unknown; description: string }>; content?: Array<{ type: string; text: string }>; isError?: boolean } }
const list = async (call: ReturnType<typeof agentryTools>) => (await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as unknown as Reply).result.tools!
const run = async (call: ReturnType<typeof agentryTools>, name: string) => (await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: {} } }) as unknown as Reply).result
const text = (result: Reply['result']) => result.content!.map(block => block.text).join('')

describe('a chat\'s tools for an agent brain', () => {
  it('lists the chat\'s tools without the ones the agent has itself', async () => {
    const { toolset } = await composed()
    const call = toolset()
    expect((await call({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } }))!['result']).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} } })
    expect(await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined()
    const tools = await list(call)
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['read_thing', 'send_thing']))
    expect(tools.map(tool => tool.name)).not.toContain('bash')
    expect(tools.find(tool => tool.name === 'read_thing')).toMatchObject({ description: 'does read_thing', inputSchema: { type: 'object' } })
  })

  it('gives pictures as pictures, and lends a tool the agent has a kind of itself when told to', async () => {
    const { ctx, agent, abort, ask, toolset } = await composed()
    ctx.tools.register({
      name: 'look_thing', description: 'look', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [{ type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png' } }] },
      execute: async () => 'x',
    } as never)
    const lent = agentryTools({ ctx, agent, sessionId: 's1', runId: 'run2', signal: abort.signal, ask, also: ['bash'], picture: async () => ({ data: new Uint8Array([1, 2]), mediaType: 'image/png' }) })
    expect((await run(lent, 'look_thing')).content).toEqual([{ type: 'image', data: 'AQI=', mimeType: 'image/png' }])
    expect((await run(toolset('run3'), 'look_thing')).content).toEqual([{ type: 'text', text: '[image]' }])
    expect((await list(lent)).map(tool => tool.name)).toContain('bash')
  })

  it('runs a tool that does not ask', async () => {
    const { toolset, ask } = await composed()
    const result = await toolset()({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo_thing', arguments: { q: 'hello' } } }) as unknown as Reply
    expect(text(result.result)).toBe('hello')
    expect(ask).not.toHaveBeenCalled()
  })

  it('puts an ask on the card and obeys the answer', async () => {
    const { toolset, ask, ran } = await composed()
    const call = toolset()
    expect(text(await run(call, 'send_thing'))).toBe('ran send_thing')
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0]).toEqual(['s1', expect.objectContaining({ toolName: 'send_thing', runId: 'run1', source: 'tool:run1', prompt: 'send it' })])
    ran.length = 0
    ask.mockResolvedValueOnce('rejected')
    expect((await run(call, 'send_thing')).isError).toBe(true)
    expect(ran).toEqual([])
  })

  it('does not run when the run is stopped while asking', async () => {
    const { toolset, ask, abort, ran } = await composed()
    ask.mockImplementationOnce(async () => { abort.abort(); return 'cancelled' })
    expect((await run(toolset(), 'send_thing')).isError).toBe(true)
    expect(ran).toEqual([])
  })

  it('refuses an excluded or unknown tool by name', async () => {
    const { toolset, ran } = await composed()
    expect((await run(toolset(), 'bash')).isError).toBe(true)
    expect((await run(toolset(), 'nothing_here')).isError).toBe(true)
    expect(ran).toEqual([])
  })

  it('leaves other calls alone, and hears nothing after close', async () => {
    const { ctx, agent, toolset, ask } = await composed()
    const first = toolset('run1')
    const other = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'x', name: 'send_thing', arguments: {} }], agent, signal: new AbortController().signal } as never)
    expect(other.results[0]!.result.isError).toBe(true)
    expect(ask).not.toHaveBeenCalled()
    first.close()
    await run(toolset('run2'), 'send_thing')
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('answers with the error when a tool asks by itself', async () => {
    const { toolset } = await composed()
    const result = await run(toolset(), 'direct_thing')
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('outside an open turn')
  })

  it('catches the ask of a gate on the agent\'s own scope, as a real chat mounts them', async () => {
    const { ctx, agent, toolset, ask } = await composed()
    let scope!: ReturnType<typeof createScope>
    await ctx.plugin({ inject: ['tools'], apply: (inner: Context) => { scope = createScope(inner, agent) } })
    const ran: string[] = []
    scope.ctx.tools.register({ name: 'app_send', description: 'send', parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: (_a: unknown, v: unknown) => [{ type: 'text', text: String(v) }] }, execute: async () => { ran.push('app_send'); return 'sent' } } as never)
    scope.ctx.on('tools/pre-execute', (async (exec: { name: string }, next: () => Promise<unknown>) => exec.name === 'app_send' ? { kind: 'ask', reason: 'send the mail' } : next()) as never)
    const call = toolset()
    expect((await list(call)).map(tool => tool.name)).toContain('app_send')
    ask.mockResolvedValueOnce('rejected')
    expect((await run(call, 'app_send')).isError).toBe(true)
    expect(ran).toEqual([])
    expect(text(await run(call, 'app_send'))).toBe('sent')
    expect(ask.mock.calls.map(c => c[1].prompt)).toEqual(['send the mail', 'send the mail'])
  })

  it('keeps back delegation follow-ups, plan exit, and names too long for the model API', async () => {
    const { ctx, toolset } = await composed()
    const long = `mcp__server__${'x'.repeat(60)}`
    for (const name of ['delegations', 'exit_plan_mode', long, 'app_ok']) {
      ctx.tools.register({ name, description: name, parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: (_a: unknown, v: unknown) => [{ type: 'text', text: String(v) }] }, execute: async () => 'ran' } as never)
    }
    const call = toolset()
    const names = (await list(call)).map(tool => tool.name)
    expect(names).toContain('app_ok')
    for (const name of ['delegations', 'exit_plan_mode', long]) expect(names).not.toContain(name)
    expect((await run(call, 'delegations')).isError).toBe(true)
  })
})
