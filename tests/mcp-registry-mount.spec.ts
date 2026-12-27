/** Registry MCP servers mounted at chat start by id: Vault references, deterministic order, tools remembered, the shared prefix untouched. */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { buildAgentSetup, type AgentSetupHost, type InheritedSandbox } from '../src/agent-setup.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { createServer } from '../src/mcp-servers.ts'
import { PendingFunctionCalls } from '../src/pending-function-calls.ts'
import { OwnerSecrets } from '../src/secrets/owner-secrets.ts'
import { Vault } from '../src/secrets/vault.ts'
import { setSandboxCredentials } from '../src/sandbox/presets.ts'
import { bridgeConfigFromEnv } from '../src/sandbox/remote/stdio-bridge.ts'
import type { OAIAgent, OAIMcpStdioTransport, OAIMcpTool } from '../src/types.ts'
import { MemoryStore } from './support/memory-store.ts'

const mounted = vi.hoisted(() => ({ calls: [] as OAIMcpTool[][] }))
vi.mock('../src/mount-mcp-tools.ts', async (orig) => ({
  ...await orig<typeof import('../src/mount-mcp-tools.ts')>(),
  mountMcpTools: async (_ctx: unknown, tools: OAIMcpTool[]) => { mounted.calls.push(tools) },
}))

const owner = ownerId('alice')
const http = (headers: Record<string, string> = {}) => ({ type: 'http', server_url: 'https://example.com/mcp', headers })

interface Def { name: string; description?: string; parameters?: Record<string, unknown> }

async function build(subject: OAIAgent, store: MemoryStore, vault: Vault, defs: Def[] = [], sandbox?: InheritedSandbox): Promise<{ registered: string }> {
  const registered: Def[] = []
  const tools = { register: (def: Def) => { registered.push(def); return () => {} }, guard: () => () => {}, restrict: () => () => {}, get: () => undefined, getAll: () => [...registered, ...defs] }
  const systemPrompt = { section: () => {}, remove: () => {}, getSectionOrder: () => 0 }
  const agentCtx = { tools, systemPrompt, on: () => () => {}, get: (key: string) => key === 'systemPrompt' ? systemPrompt : undefined, plugin: () => Promise.resolve() } as unknown as Context
  const host = {
    ctx: { logger: { warn: vi.fn(), info: vi.fn() } } as unknown as Context,
    store, vault,
    sandboxes: { get: () => undefined } as never,
    composio: { serverLabel: 'composio', approvalVerbs: [], approvalSlugs: [] },
    schedule: () => undefined,
    builtinSkills: () => [], builtinAgentIds: () => [], mountAgentrySkills: () => {}, onAgentChange: () => Promise.resolve(), emitLearning: () => {},
    hostToolSchemas: () => Promise.resolve([]),
    schemasForAgent: () => tools.getAll().map(def => ({ name: def.name, description: def.description ?? '', parameters: def.parameters })),
    checkModel: () => Promise.resolve(undefined),
    builtinLibraryItems: () => Promise.resolve([]), librarySourceAgents: () => Promise.resolve([]),
    libraryDraft: () => Promise.reject(new Error('unused')), environmentJson: () => Promise.reject(new Error('unused')),
    moveChat: () => Promise.resolve(false), installDeps: () => ({}) as never,
    provisionEnvironment: () => Promise.reject(new Error('unused')), destroyEnvironment: () => Promise.resolve(),
    ownerComposioKey: () => Promise.resolve(undefined), mountSessionPreset: () => Promise.resolve(undefined), mountBrowser: () => Promise.resolve(),
    storedAppTools: () => Promise.resolve([]), isComposioWrite: () => false, hostToolCatalog: () => Promise.resolve(new Set()), watchConnection: () => {},
  } as unknown as AgentSetupHost
  await buildAgentSetup(host, { sessionId: 'sess_1', agent: subject, owner, cwd: '/tmp/work', pending: new PendingFunctionCalls(), inheritedSandbox: sandbox })(agentCtx)
  return { registered: JSON.stringify(registered.map(def => def.name)) }
}

describe('registry MCP servers at chat start', () => {
  it('mounts the ids like inline tools: references from the agent\'s grants, ordered by label, tools remembered, prefix unchanged', async () => {
    mounted.calls.length = 0
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const vault = new Vault(new OwnerSecrets({ key: 'k'.repeat(48), store: () => store, warn: () => undefined }), async () => true)
    await vault.put(owner, 'GITHUB_TOKEN', { value: 'fake-token-value', agents: ['agent_1'] })
    const zeta = await createServer(store, owner, { server_label: 'zeta', transport: http() }, [])
    const gh = await createServer(store, owner, { server_label: 'gh', allowed_tools: null, transport: http({ Authorization: 'Bearer {{vault.GITHUB_TOKEN}}' }) }, [])
    const inline: OAIMcpTool = { type: 'mcp', server_label: 'zeta2', transport: { type: 'http', server_url: 'https://example.com/inline' } }
    const agent = { id: 'agent_1', object: 'agent', created_at: 0, updated_at: 0, model: 'm', metadata: {}, tools: [inline], mcp_servers: [zeta.id, 'mcps_gone', gh.id] } as OAIAgent
    const defs = [{ name: 'mcp__gh__search', description: 'Search', parameters: { type: 'object' } }, { name: 'mcp__gh__read', description: 'Read' }]

    const first = await build(agent, store, vault, defs)
    expect(mounted.calls[0]!.map(tool => tool.server_label)).toEqual(['zeta2', 'gh', 'zeta'])
    const mountedGh = mounted.calls[0]!.find(tool => tool.server_label === 'gh')!
    expect((mountedGh.transport as { headers: Record<string, string> }).headers['Authorization']).toBe('Bearer fake-token-value')
    expect(mountedGh).toMatchObject({ required: false })
    // What the chat saw is kept on the entry, sorted, with sizes.
    expect((await store.mcpServers.get(owner, gh.id))!.tools).toMatchObject([{ name: 'read', description: 'Read', tokens: expect.any(Number) }, { name: 'search', description: 'Search', tokens: expect.any(Number), parameters: { type: 'object' } }])
    // The stored entry keeps the reference, not the secret.
    expect(JSON.stringify(await store.mcpServers.get(owner, gh.id))).not.toContain('fake-token-value')

    // The registered tools (the shared prefix) are the same with or without registry servers, and on every start.
    const second = await build(agent, store, vault, defs)
    const without = await build({ ...agent, mcp_servers: [] }, store, vault, defs)
    expect(second.registered).toBe(first.registered)
    expect(without.registered).toBe(first.registered)
    expect(mounted.calls[1]!.map(tool => tool.server_label)).toEqual(['zeta2', 'gh', 'zeta'])
  })

  it('starts a server that is a command inside the chat\'s sandbox, with its Vault secret, and never beside the API', async () => {
    mounted.calls.length = 0
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const vault = new Vault(new OwnerSecrets({ key: 'k'.repeat(48), store: () => store, warn: () => undefined }), async () => true)
    await vault.put(owner, 'TOKEN', { value: 'fake-token-value', agents: ['agent_1'] })
    const files = await createServer(store, owner, { server_label: 'files', transport: { type: 'stdio', command: 'npx', args: ['files'], env: { TOKEN: '{{vault.TOKEN}}' } } }, [])
    const agent = { id: 'agent_1', object: 'agent', created_at: 0, updated_at: 0, model: 'm', metadata: {}, tools: [], mcp_servers: [files.id] } as unknown as OAIAgent
    setSandboxCredentials(() => ({ url: 'http://sandbox', key: 'service-key' }))
    try {
      await build(agent, store, vault, [], { owner: 'alice--boxes', sandboxId: 'sbx_1', workspace: '/workspace' })
    } finally { setSandboxCredentials(undefined) }
    const transport = mounted.calls[0]![0]!.transport as OAIMcpStdioTransport
    expect(transport.command).toBe(process.execPath)
    const inside = bridgeConfigFromEnv(transport.env!)
    expect(inside).toMatchObject({ sandboxId: 'sbx_1', owner: 'alice--boxes', env: { TOKEN: 'fake-token-value' } })
    expect(inside.args.slice(-2)).toEqual(['npx', 'files'])
    // In a chat on this server the same entry is left out for someone who is not an admin.
    await build(agent, store, vault)
    expect(mounted.calls[1]).toEqual([])
  })

  it('a server whose Vault secret is not granted is skipped (not required), and a required one fails the start', async () => {
    mounted.calls.length = 0
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const vault = new Vault(new OwnerSecrets({ key: 'k'.repeat(48), store: () => store, warn: () => undefined }), async () => true)
    await vault.put(owner, 'GITHUB_TOKEN', { value: 'fake-token-value', agents: [] })
    const gh = await createServer(store, owner, { server_label: 'gh', transport: http({ Authorization: 'Bearer {{vault.GITHUB_TOKEN}}' }) }, [])
    const agent = { id: 'agent_1', object: 'agent', created_at: 0, updated_at: 0, model: 'm', metadata: {}, tools: [], mcp_servers: [gh.id] } as unknown as OAIAgent
    await build(agent, store, vault)
    expect(mounted.calls[0]).toEqual([])
    await store.mcpServers.update(owner, gh.id, { ...gh, required: true })
    await expect(build(agent, store, vault)).rejects.toThrow('Vault secret GITHUB_TOKEN is missing or not shared with this agent')
  })
})
