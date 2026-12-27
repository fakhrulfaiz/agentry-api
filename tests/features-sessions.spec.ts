/** With the `bots` feature off, chats are assembled without bot tools, prompts and limits, and old data still loads. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { buildAgentSetup, type AgentSetupHost } from '../src/agent-setup.ts'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createBlankBot, updateBotProfile } from '../src/bot-records.ts'
import { builtinAgent, builtinAgents } from '../src/builtin-agents.ts'
import type { BotMounters } from '../src/bots-seam.ts'
import { handleChannelCommand, type ChannelRuntimeDeps } from '../src/channels/runtime.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { resolveFeatures } from '../src/features.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { PendingFunctionCalls } from '../src/pending-function-calls.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import type { OAIAgent } from '../src/types.ts'
import { UsageService } from '../src/usage/service.ts'
import { fakeLlm } from './support/fake-model.ts'
import { botsEnabled } from './support/features.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const owner = ownerId('alice')
const off = resolveFeatures({ env: 'bots' })

/** The deny list the setup hands DSH's `tools.restrict`, and what mounters were asked to mount. */
async function setUp(subject: Partial<OAIAgent>, bots?: BotMounters): Promise<{ deny: string[]; registered: string[] }> {
  const restricted: Array<{ deny?: string[] }> = []
  const registered: string[] = []
  const tools = { register: (definition: { name: string }) => { registered.push(definition.name); return () => {} }, guard: () => () => {}, restrict: (mask: { deny?: string[] }) => { restricted.push(mask); return () => {} }, get: () => undefined, execute: () => Promise.resolve({ results: [] }), getAll: () => [] }
  const systemPrompt = { section: () => {}, remove: () => {}, getSectionOrder: () => 0 }
  const agentCtx = { tools, systemPrompt, on: () => () => {}, get: (key: string) => key === 'systemPrompt' ? systemPrompt : undefined, plugin: () => Promise.resolve() } as unknown as Context
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  const host = {
    ctx: { logger: { warn: vi.fn(), info: vi.fn() } } as unknown as Context, store, sandboxes: { get: () => undefined }, composio: { serverLabel: 'composio', approvalVerbs: [], approvalSlugs: [] },
    schedule: () => ({ deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }) }), builtinSkills: () => [], builtinAgentIds: () => [], mountAgentrySkills: () => {}, onAgentChange: () => Promise.resolve(), emitLearning: () => {},
    hostToolSchemas: () => Promise.resolve([]), schemasForAgent: () => [], checkModel: () => Promise.resolve(undefined), builtinLibraryItems: () => Promise.resolve([]), librarySourceAgents: () => Promise.resolve([]),
    libraryDraft: () => Promise.reject(new Error('unused')), environmentJson: () => Promise.reject(new Error('unused')), moveChat: () => Promise.resolve(false), installDeps: () => ({}), provisionEnvironment: () => Promise.reject(new Error('unused')),
    destroyEnvironment: () => Promise.resolve(), ownerComposioKey: () => Promise.resolve(undefined), mountSessionPreset: () => Promise.resolve(undefined), mountBrowser: () => Promise.resolve(), storedAppTools: () => Promise.resolve([]),
    isComposioWrite: () => false, hostToolCatalog: () => Promise.resolve(new Set()), watchConnection: () => {},
    ...(bots === undefined ? {} : { bots }),
  } as unknown as AgentSetupHost
  const agent = { id: 'agent_1', object: 'agent', created_at: 0, updated_at: 0, model: 'm', metadata: {}, tools: [], apps: {}, ...subject } as OAIAgent
  await buildAgentSetup(host, { sessionId: 'sess_1', agent, owner, cwd: '/tmp/work', pending: new PendingFunctionCalls() })(agentCtx)
  return { deny: restricted.flatMap(mask => mask.deny ?? []), registered }
}

const BOT_TOOLS = ['bot_list', 'bot_new', 'bot_move', 'bot_set_presence', 'bot_department_list']

describe('a chat set up with bots off', () => {
  it('exposes no bot tools', async () => {
    const mounted: string[] = []
    const stub: BotMounters = { toolNames: [], mountContext: () => { mounted.push('context'); return Promise.resolve() }, brief: async () => ({ about: [], said: undefined }), mountMakerTools: () => { mounted.push('maker') } }
    const bot = { metadata: { kind: 'bot' } }
    const withBots = await setUp(bot, stub)
    for (const name of ['bot_list', 'bot_new']) expect(withBots.registered).toContain(name)
    expect(mounted).toEqual(['context'])
    const without = await setUp(bot)
    for (const name of BOT_TOOLS) expect(without.registered).not.toContain(name)
    expect(without.registered).toContain('project_list')
    expect(mounted).toEqual(['context'])
  })

  it('starts normally for an old saved agent whose tool group bots is loaded', async () => {
    const { registered } = await setUp({ tool_groups: { bots: 'loaded', bot_departments: 'loaded' } as never })
    for (const name of BOT_TOOLS) expect(registered).not.toContain(name)
    expect(registered).toContain('project_list')
  })

  it('agent-setup.ts imports no module of the bot slice', () => {
    const source = readFileSync(new URL('../src/agent-setup.ts', import.meta.url), 'utf8')
    const imports = source.split('\n').filter(line => /^import\b/u.test(line))
    const slice = /\.\/(agentry-bot|bot-(computer|contacts|departments|records)|room-[a-z]+|mount-bot-[a-z]+|gateway\/(bots|rooms|bot-departments|replays))\.ts/u
    expect(imports.filter(line => slice.test(line))).toEqual([])
  })
})

describe('built-in agents with bots off', () => {
  it('have no bot tools and no bots section in the assistant prompt, and no maker', () => {
    const [assistant] = builtinAgents('m', off)
    expect(assistant?.host_tools?.allow).toBeDefined()
    for (const name of BOT_TOOLS) expect(assistant?.host_tools?.allow).not.toContain(name)
    expect(assistant?.instructions).not.toMatch(/Bots and departments|bot_new/u)
    expect(builtinAgent('maker', 'm', off)).toBeUndefined()
    const [on] = builtinAgents('m')
    expect(on?.host_tools?.allow).toContain('bot_new')
    expect(on?.instructions).toMatch(/Bots and departments/u)
    expect(builtinAgent('maker', 'm')).toBeDefined()
  })
})

describe('the channel /bots command with bots off', () => {
  it('answers "not available" and touches nothing', async () => {
    const posts: unknown[] = []
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const deps = { store, features: off, ctx: {}, gateway: {}, config: {}, databaseUrl: '' } as unknown as ChannelRuntimeDeps
    // An unpaired account gets the pairing hint first; pair one so the command is reached.
    const find = vi.spyOn(store.channelBindings, 'find').mockResolvedValue({ id: 'b1', ownerId: owner, agentId: null, sessionId: null } as never)
    expect(await handleChannelCommand(deps, 'telegram', 'u1', '/bots', value => Promise.resolve(posts.push(value)))).toBe(true)
    expect(find).toHaveBeenCalled()
    expect(posts).toEqual(['Bots are not available.'])
  })
})

describe('usage with bots off', () => {
  it('has no bot report group and ignores per-bot limits', async () => {
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const service = (features: ReturnType<typeof resolveFeatures>) => new UsageService({ store: () => store, problems: { resolve: () => Promise.resolve(0) } as never, warn: () => {}, features })
    const usage = { input: 100, cached: 0, output: 50, reasoning: 0 }
    await service(resolveFeatures()).recordTurn({ owner, sessionId: 's1', turnId: 't1', agentId: 'a1', botId: 'bot_1', model: 'm', provider: 'p', usage, source: 'bot' })
    await service(resolveFeatures()).setLimits(owner, { per_bot: { bot_1: { daily_usd: 0.000001 } } })
    const on = await service(resolveFeatures()).report(owner, { group: 'bot' }) as { data: unknown[] }
    expect(on.data).toHaveLength(1)
    const none = await service(off).report(owner, { group: 'bot' }) as { data: unknown[] }
    expect(none.data).toEqual([])
    // The per-bot limit does not stop a turn while bots are off.
    await expect(service(off).assertCanStart({ owner, agentId: 'a1', botId: 'bot_1' })).resolves.toBeUndefined()
  })
})

describe('old data with bots off', () => {
  const servers: Server[] = []
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })))
  })
  const header: Authenticator = { authenticate: () => Promise.resolve({ ok: true as const, principal: { owner, roles: new Set(['agentry-user' as const]) } }) }

  it('a session row of a bot still lists and loads, and no agentry_bot is created', async () => {
    const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }, agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } } as unknown as Context
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const bot = await createBlankBot(store, owner, { model: 'm', name: 'Ada' })
    const at = 1_700_000_000
    await store.sessions.insert({ id: 'sess_bot', ownerId: owner, agentId: bot.id, environmentId: null, projectId: null, status: 'idle', lastError: null, model: 'm', reasoningEffort: null, createdAt: new Date(at * 1000), updatedAt: new Date(at * 1000), dshSessionId: 'sess_bot', body: null })
    const api = new AgentsGateway(ctx, header, '/v1', store, new SessionRegistry(), { ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-features-sessions')), new FakeSessionQuery()), features: off })
    const server = createServer((req, res) => { void api.handle(req, res) })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`
    const list = await fetch(`${origin}/agents/sessions`)
    expect(list.status).toBe(200)
    expect(JSON.stringify(await list.json())).toContain('sess_bot')
    expect((await fetch(`${origin}/agents/sessions/sess_bot`)).status).toBe(200)
    expect((await fetch(`${origin}/agents`)).status).toBe(200)
    expect(await store.agents.get(owner, 'agentry_bot')).toBeUndefined()
  })
  it('a scheduled delivery to a bot chat is skipped with a log line and raises no problem', async () => {
    const warn = vi.fn()
    const info = vi.fn()
    const ctx = { llm: fakeLlm(), logger: { warn, info, error: vi.fn() }, agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } } as unknown as Context
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const at = 1_700_000_000
    const body = { agent: { model: 'm' }, environment: { type: 'none' }, metadata: { room_id: 'room_1', bot_id: 'bot_1', kind: 'room_schedule', schedule: 'true' }, vault_ids: [] }
    await store.sessions.insert({ id: 'sess_sched', ownerId: owner, agentId: 'bot_1', environmentId: null, projectId: null, status: 'idle', lastError: null, model: 'm', reasoningEffort: null, createdAt: new Date(at * 1000), updatedAt: new Date(at * 1000), dshSessionId: 'sess_sched', body } as never)
    const api = new AgentsGateway(ctx, header, '/v1', store, new SessionRegistry(), { ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-features-sessions')), new FakeSessionQuery()), features: off })
    await expect(api.agentForSchedule('sess_sched')).rejects.toThrow('Bots are turned off')
    await (api as unknown as { problems: { settled(): Promise<void> } }).problems.settled()
    expect(info).toHaveBeenCalledWith(expect.stringContaining('skipped, bots are off'))
    expect((await store.problems.list(owner, 'all')).filter(row => row.kind === 'schedule_failed')).toEqual([])
  })

  it.skipIf(!botsEnabled)('refuses a scheduled delivery to a paused bot and says so in the Inbox', async () => {
    const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }, agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) } } as unknown as Context
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    const bot = await createBlankBot(store, owner, { model: 'm', name: 'Ada' })
    await updateBotProfile(store, owner, bot.id, { presence: 'paused' })
    const at = new Date(1_700_000_000_000)
    const body = { agent: { model: 'm' }, environment: { type: 'none' }, metadata: { room_id: 'room_1', bot_id: bot.id, kind: 'room_schedule', schedule: 'true' }, vault_ids: [] }
    await store.sessions.insert({ id: 'sess_sched', ownerId: owner, agentId: bot.id, environmentId: null, projectId: null, status: 'idle', lastError: null, model: 'm', reasoningEffort: null, createdAt: at, updatedAt: at, dshSessionId: 'sess_sched', body } as never)
    const api = new AgentsGateway(ctx, header, '/v1', store, new SessionRegistry(), testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-features-sessions')), new FakeSessionQuery()))
    await expect(api.agentForSchedule('sess_sched')).rejects.toThrow('Ada is paused')
    await (api as unknown as { problems: { settled(): Promise<void> } }).problems.settled()
    expect((await store.problems.list(owner, 'all')).map(row => row.kind)).toEqual(['schedule_failed'])
  })
})
