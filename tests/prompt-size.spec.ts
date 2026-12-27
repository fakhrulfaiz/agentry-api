/**
 * Prompt size and cache stability. Builds the tool list of three fixture agents (a plain saved agent, an app agent, a
 * bot) through the real `buildAgentSetup` on a recording context, then checks:
 *  - the size stays under a budget (tools this API registers, plus the Composio tools the relay keeps; DSH's own
 *    built-in tools are not part of these fixtures, see `DSH_ALLOWANCE`),
 *  - building the list twice gives byte-identical schemas in the same order (the prompt cache holds),
 *  - two different saved agents with the same groups share the same leading block of tools.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { buildAgentSetup, type AgentSetupHost } from '../src/agent-setup.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { createBotMounters } from '../src/bots-mounters.ts'
import { PendingFunctionCalls } from '../src/pending-function-calls.ts'
import { toolTokens } from '../src/tool-catalog.ts'
import { TOOL_GROUPS, groupOfTool } from '../src/tool-groups.ts'
import { resolveToolsConfig } from '../src/tool-presets.ts'
import type { OAIAgent } from '../src/types.ts'
import { MemoryStore } from './support/memory-store.ts'

const owner = ownerId('alice')
/** The Composio tools the relay keeps (SEARCH_TOOLS, MULTI_EXECUTE_TOOL, GET_TOOL_SCHEMAS), measured: they come from Composio at run time. */
const COMPOSIO_KEPT_TOKENS = 3400
/** Before the trim the same connection also carried MANAGE_CONNECTIONS, WORKBENCH, BASH, PROXY_EXECUTE and the rest (7.9k in all). */
const COMPOSIO_BEFORE_TOKENS = 7900

interface Def { name: string; description?: string; parameters?: Record<string, unknown> }

function agent(over: Partial<OAIAgent>): OAIAgent {
  return { id: 'agent_1', object: 'agent', created_at: 0, updated_at: 0, model: 'm', metadata: {}, tools: [], ...over } as OAIAgent
}

/** Run the real agent setup on a context that records registrations. */
async function build(subject: OAIAgent, opts: { key?: boolean; tools?: ReturnType<typeof resolveToolsConfig> } = {}): Promise<{ defs: Def[]; json: string }> {
  const defs: Def[] = []
  const tools = {
    register: (def: Def) => { defs.push(def); return () => {} },
    guard: () => () => {},
    restrict: () => () => {},
    get: () => undefined,
    execute: () => Promise.resolve({ results: [] }),
    getAll: () => defs,
  }
  const systemPrompt = { section: () => {}, remove: () => {}, getSectionOrder: () => 0 }
  const agentCtx = { tools, systemPrompt, on: () => () => {}, get: (key: string) => key === 'systemPrompt' ? systemPrompt : undefined, plugin: () => Promise.resolve() } as unknown as Context
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  const ctx = { logger: { warn: vi.fn(), info: vi.fn() } } as unknown as Context
  const host: AgentSetupHost = {
    ctx,
    store,
    bots: createBotMounters({ ctx, store }),
    sandboxes: { get: () => undefined } as never,
    composio: { serverLabel: 'composio', approvalVerbs: [], approvalSlugs: [] },
    schedule: () => ({ deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }) }) as never,
    builtinSkills: () => [],
    builtinAgentIds: () => [],
    mountAgentrySkills: () => {},
    onAgentChange: () => Promise.resolve(),
    emitLearning: () => {},
    hostToolSchemas: () => Promise.resolve([]),
    schemasForAgent: () => defs.map(def => ({ name: def.name, description: def.description ?? '' })),
    checkModel: () => Promise.resolve(undefined),
    builtinLibraryItems: () => Promise.resolve([]),
    librarySourceAgents: () => Promise.resolve([]),
    libraryDraft: () => Promise.reject(new Error('unused')),
    environmentJson: () => Promise.reject(new Error('unused')),
    moveChat: () => Promise.resolve(false),
    installDeps: () => ({}) as never,
    provisionEnvironment: () => Promise.reject(new Error('unused')),
    destroyEnvironment: () => Promise.resolve(),
    ownerComposioKey: () => Promise.resolve(opts.key === true ? 'fake-key' : undefined),
    mountSessionPreset: () => Promise.resolve(undefined),
    mountBrowser: () => Promise.resolve(),
    storedAppTools: () => Promise.resolve([]),
    isComposioWrite: () => false,
    hostToolCatalog: () => Promise.resolve(new Set()),
    watchConnection: () => {},
    ...(opts.tools === undefined ? {} : { tools: opts.tools }),
  }
  await buildAgentSetup(host, { sessionId: 'sess_1', agent: subject, owner, cwd: '/tmp/work', pending: new PendingFunctionCalls() })(agentCtx)
  return { defs, json: JSON.stringify(defs.map(def => ({ name: def.name, description: def.description, parameters: def.parameters }))) }
}

const sum = (defs: Def[]): number => defs.reduce((total, def) => total + toolTokens({ name: def.name, description: def.description ?? '', parameters: def.parameters ?? {} }), 0)

const PLAIN = agent({ id: 'agent_plain', apps: {} })
const APPS = agent({ id: 'agent_apps', apps: { gmail: 'all' } })
const BOT = agent({ id: 'bot_1', metadata: { kind: 'bot' }, apps: { gmail: 'all' } })

/** Everything every agent had before groups: bot tools included, nothing trimmed. */
const BEFORE = resolveToolsConfig({ defaults: { agent: { bots: 'loaded' }, bot: {} } })

describe('prompt size', () => {
  it('keeps the tools this API registers inside a budget (tokens, DSH token-meter heuristic)', async () => {
    const plain = sum((await build(PLAIN)).defs)
    const apps = sum((await build(APPS, { key: true })).defs) + COMPOSIO_KEPT_TOKENS
    const bot = sum((await build(BOT, { key: true })).defs) + COMPOSIO_KEPT_TOKENS
    const before = {
      plain: sum((await build(PLAIN, { tools: BEFORE })).defs),
      apps: sum((await build(APPS, { key: true, tools: BEFORE })).defs) + COMPOSIO_BEFORE_TOKENS,
    }
    if (process.env['AGENTRY_PRINT_PROMPT_SIZES'] === '1') console.log(JSON.stringify({ plain, apps, bot, before }))
    expect(plain).toBeLessThanOrEqual(BUDGET.plain)
    expect(apps).toBeLessThanOrEqual(BUDGET.apps)
    expect(bot).toBeLessThanOrEqual(BUDGET.bot)
    expect(plain).toBeLessThan(before.plain)
    expect(apps).toBeLessThan(before.apps)
  })

  it('a plain agent gets no bot-only tools and no Composio tools; a bot gets its bot tools but not the departments', async () => {
    const plain = (await build(PLAIN)).defs.map(def => def.name)
    expect(plain.filter(name => groupOfTool(name) === 'bots' || groupOfTool(name) === 'bot_departments')).toEqual([])
    expect(plain).toContain('schedule_create')
    const bot = (await build(BOT, { key: true })).defs.map(def => def.name)
    expect(bot).toEqual(expect.arrayContaining(['bot_list', 'bot_new', 'bot_set_presence', 'apps_list']))
    expect(bot.filter(name => name.startsWith('bot_department_'))).toEqual([])
  })

  it('building the tool list twice gives byte-identical schemas in the same order', async () => {
    for (const [subject, key] of [[PLAIN, false], [APPS, true], [BOT, true]] as const) {
      const first = await build(subject, { key })
      const second = await build(subject, { key })
      expect(second.json).toBe(first.json)
      expect(second.defs.map(def => def.name)).toEqual(first.defs.map(def => def.name))
    }
  })

  it('puts shared tools first, then kind groups, then per-agent tools, and shares the leading block between agents', async () => {
    const a = (await build(agent({ id: 'agent_a', apps: {} }))).defs
    const b = (await build(agent({ id: 'agent_b', description: 'other', apps: {} }))).defs
    expect(JSON.stringify(b)).toBe(JSON.stringify(a))
    const withApps = (await build(APPS, { key: true })).defs.map(def => def.name)
    const rank = (name: string): number => { const group = TOOL_GROUPS.find(candidate => candidate.id === groupOfTool(name)); return group === undefined ? 1 : { shared: 0, kind: 1, agent: 2 }[group.block] }
    const ranks = withApps.map(rank)
    expect(ranks).toEqual([...ranks].sort((x, y) => x - y))
    // The plain agent's whole list is a prefix of the app agent's shared-and-kind block: only the apps block follows.
    const leading = withApps.filter(name => rank(name) < 2)
    const plain = a.map(def => def.name).filter(name => rank(name) < 2)
    expect(leading).toEqual(plain)
    // Within a group the order is by name.
    const routines = withApps.filter(name => groupOfTool(name) === 'routines')
    expect(routines).toEqual([...routines].sort())
  })
})

/** Budgets: measured on 2026-12-06 plus a little room. A new tool has to fit, or the budget is raised on purpose (2026-12-27: a project's instructions). */
const BUDGET = { plain: 4750, apps: 9600, bot: 11900 }
