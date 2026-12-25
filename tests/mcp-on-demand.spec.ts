/** Big MCP servers against DSH's real MCP client: only a list goes into the prompt, and tools the owner switched off are nowhere. */
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { catalogTokens, loadsOnDemand } from '../src/mcp-servers.ts'
import { mountMcpTools } from '../src/mount-mcp-tools.ts'
import type { McpServerRecord, OAIMcpTool } from '../src/types.ts'
import { MemorySessionDataService } from './support/live-session.ts'

const { createScope } = (await import(pathToFileURL(resolve(process.env['DSH_ROOT']!, 'packages/core/scope/lib/index.js')).href)) as typeof import('@deepseek-ai/dsh-scope')

const SERVER = `
const tools = Array.from({ length: 40 }, (_, i) => ({ name: 'tool_' + i, description: 'Does thing ' + i, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }))
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' } }
    : method === 'tools/list' ? { tools } : { content: [{ type: 'text', text: 'ran ' + params?.name }] }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
})`

async function mount(allowed: string[] | null, onDemand: boolean) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  for (const plugin of [MemorySessionDataService, SessionProjectionRegistry, SystemPrompt, Tools, NativeRegistry]) await ctx.plugin(plugin as never, undefined as never)
  const key = { id: 's1' }
  let scoped!: Context
  await ctx.plugin(Object.assign((inner: Context) => { scoped = createScope(inner, key as never).ctx }, { inject: ['tools', 'systemPrompt'] }) as never, undefined as never)
  const wire: OAIMcpTool = { type: 'mcp', server_label: 'big', allowed_tools: allowed, transport: { type: 'stdio', command: process.execPath, args: ['-e', SERVER] } }
  await mountMcpTools(scoped, [wire], process.cwd(), new Set(onDemand ? ['big'] : []))
  const names = () => scoped.tools.getAll(key as never).map(tool => tool.name).filter(name => name.startsWith('mcp__big__')).sort()
  const load = (tools: string[]) => scoped.tools.get('mcp__big__load_tools', key as never)!.execute({ tools }, { agent: key, signal: new AbortController().signal } as never)
  return { names, load, prompt: async () => renderPrompt(await ctx.systemPrompt.assemble({ scope: key } as never)) }
}

describe('a big MCP server', () => {
  it('is a list in the prompt, and the tools the model asks for join its tool list under their own names', async () => {
    const chat = await mount(null, true)
    expect(chat.names()).toEqual(['mcp__big__load_tools'])
    expect(await chat.prompt()).toContain('- tool_39: Does thing 39')
    await chat.load(['tool_3', 'tool_7'])
    expect(chat.names()).toEqual(['mcp__big__load_tools', 'mcp__big__tool_3', 'mcp__big__tool_7'])
  })

  it('shows only the tools that are allowed, on demand or not', async () => {
    const eager = await mount(['tool_1', 'tool_2'], false)
    expect(eager.names()).toEqual(['mcp__big__tool_1', 'mcp__big__tool_2'])
    const listed = await mount(['tool_1', 'tool_2'], true)
    const prompt = await listed.prompt()
    expect(prompt).toContain('- tool_2: Does thing 2')
    expect(prompt).not.toContain('tool_3')
    await listed.load(['tool_1'])
    expect(listed.names()).toEqual(['mcp__big__load_tools', 'mcp__big__tool_1'])
  })

  it('is one with over 30 tools or 3,000 tokens a chat may use; its list costs far less', () => {
    const record = (count: number, tokens: number, allowed: string[] | null = null) => ({ allowed_tools: allowed, tools: Array.from({ length: count }, (_, i) => ({ name: `tool_${String(i)}`, description: 'x'.repeat(300), tokens })) }) as McpServerRecord
    expect([record(30, 100), record(31, 10), record(20, 200), record(94, 200, ['tool_1', 'tool_2'])].map(loadsOnDemand)).toEqual([false, true, true, false])
    expect(loadsOnDemand({ ...record(1, 1), tools: null })).toBe(false)
    expect(catalogTokens(record(94, 200).tools!)).toBeLessThan(94 * 200 / 4)
  })
})
