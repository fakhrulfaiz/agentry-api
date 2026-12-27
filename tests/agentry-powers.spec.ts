/** Agentry's one-tool families (workflows, Kanban, bots' settings), what they ask first, and what each place gives it. */
import { botsEnabled } from './support/features.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { AGENTRY_BOT_ID } from '../src/agent-kind.ts'
import { agentryAt, ensureAgentryBot } from '../src/agentry-bot.ts'
import { describeRequest } from '../src/approvals/levels.ts'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { getBot } from '../src/bot-records.ts'
import { BOT_SETTINGS } from '../src/bot-settings-tools.ts'
import { BotComputers } from '../src/bot-computer.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { KANBAN_BOARD } from '../src/kanban/tools.ts'
import { mountOnDemandTool, runOnDemand, type Call, type OnDemandTool } from '../src/on-demand-tools.ts'
import { createRoom } from '../src/room-routing.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { WORKFLOW_BUILDER } from '../src/workflows/mcp.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('alice')
let dir: string
let store: MemoryStore
let call: Call
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agentry-powers-'))
  store = new MemoryStore()
  const ctx = { llm: fakeLlm(), agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }, logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const auth: Authenticator = { authenticate: () => Promise.reject(new Error('the tools do not sign in over the network')) }
  const api = new AgentsGateway(ctx, auth, '/v1', store, new SessionRegistry(), { ...testGatewayOptions(createLocalProvider(dir), new FakeSessionQuery()), workspacesRoot: dir, secretsKey: 'k'.repeat(48) })
  call = (api as unknown as { callAs(principal: object): Call }).callAs({ owner: A, roles: new Set(['agentry-user']) })
  await store.ensureOwner(A)
  await ensureAgentryBot(store, A, 'deepseek-flash')
})
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

const use = async (spec: OnDemandTool, tool?: string, args?: object): Promise<any> => {
  const said = await runOnDemand(spec, tool === undefined ? {} : { tool, arguments: args ?? {} }, call)
  try { return JSON.parse(said) } catch { return said }
}

/** What the tool's gate decides for a call. */
async function gate(spec: OnDemandTool, args: object): Promise<{ kind: string; reason?: string }> {
  let handler: any
  mountOnDemandTool({ tools: { register: () => () => {} }, on: (_event: string, fn: unknown) => { handler = fn } } as unknown as Context, spec, call)
  return handler({ name: spec.name, arguments: args }, async () => ({ kind: 'allow' }))
}

describe('one tool for a family', () => {
  it('lists its tools when called with nothing, and says what is wrong instead of failing', async () => {
    expect((await use(WORKFLOW_BUILDER)).tools.map((one: any) => one.tool)).toContain('run_step')
    expect((await use(WORKFLOW_BUILDER, 'nope')).error).toMatch(/no tool "nope"/u)
    expect((await use(KANBAN_BOARD, 'add_card')).error).toBe('missing: title')
    expect((await use(KANBAN_BOARD, 'get_card', { card_id: 'kb_none' })).error).toMatch(/not found/u)
  })

  it('builds a workflow and runs it to the end', async () => {
    const graph = { nodes: [{ id: 't', kind: 'trigger', fields: { stepName: 'Start', triggerType: 'manual' } }, { id: 's', kind: 'set', fields: { stepName: 'Total', values: 'sum: 12' } }], edges: [{ from: 't', to: 's' }] }
    const workflow = await use(WORKFLOW_BUILDER, 'create_workflow', { title: 'Invoices', graph })
    expect(workflow.error).toBeUndefined()
    const ran = await use(WORKFLOW_BUILDER, 'run_workflow', { id: workflow.id, waitSeconds: 10 })
    expect(ran.run.status).toBe('done')
    expect(ran.steps.find((step: any) => step.step === 'Total').output).toContain('12')
    expect(await gate(WORKFLOW_BUILDER, { tool: 'run_workflow', arguments: { id: workflow.id } })).toMatchObject({ kind: 'ask', reason: 'Run the workflow "Invoices"' })
    expect(await gate(WORKFLOW_BUILDER, { tool: 'get_workflow', arguments: { id: workflow.id } })).toEqual({ kind: 'allow' })
  })

  it('adds, changes and moves a card at the revision it has', async () => {
    const card = await use(KANBAN_BOARD, 'add_card', { title: 'Read the report' })
    expect(await use(KANBAN_BOARD, 'change_card', { card_id: card.id, body: 'All of it' })).toMatchObject({ id: card.id, status: 'todo' })
    expect(await use(KANBAN_BOARD, 'comment', { card_id: card.id, text: 'soon' })).toMatchObject({ id: card.id })
    expect((await use(KANBAN_BOARD, 'get_card', { card_id: card.id }))).toMatchObject({ body: 'All of it', comments: [{ text: 'soon' }] })
    expect(await gate(KANBAN_BOARD, { tool: 'delete_card', arguments: { card_id: card.id } })).toMatchObject({ kind: 'ask', reason: 'Delete the card "Read the report"' })
  })

  it('remembers "Always allow" for the inner tool only', () => {
    const info = describeRequest({ toolName: 'agentry_workflows' }, { name: 'agentry_workflows', arguments: { tool: 'run_step', arguments: {} } }, 'mcp__composio__')
    expect(info.keys).toEqual(['tool:agentry_workflows.run_step'])
  })
})

describe('Agentry itself', () => {
  it.skipIf(!botsEnabled)('changes its own computer and tools, never its approvals or its brief', async () => {
    expect((await use(BOT_SETTINGS, 'change_bot', { bot_id: AGENTRY_BOT_ID, approval_mode: 'full' })).error).toMatch(/approval_mode/u)
    expect((await use(BOT_SETTINGS, 'change_bot', { bot_id: AGENTRY_BOT_ID, instructions: 'x' })).error).toMatch(/fixed/u)
    const done = await use(BOT_SETTINGS, 'change_bot', { bot_id: AGENTRY_BOT_ID, computer: { kind: 'own' }, tool_groups: { apps: 'off' } })
    expect(done.error).toBeUndefined()
    expect(done.bot.id).toBe(AGENTRY_BOT_ID)
    // Kept as asked; with no sandbox service here, the answer above says where it works for now.
    expect(await store.bots.get(A, AGENTRY_BOT_ID)).toMatchObject({ computer_kind: 'own' })
    // Not picked yet (every add-on) and picked none are different things.
    const servers = async () => (await use(BOT_SETTINGS, 'get_bot', { bot_id: AGENTRY_BOT_ID })).mcp_servers
    expect(await servers()).toBeNull()
    await use(BOT_SETTINGS, 'change_bot', { bot_id: AGENTRY_BOT_ID, mcp_servers: [] })
    expect(await servers()).toEqual([])
    // A newer Agentry keeps what the owner chose, and drops the "no apps" older rows were given.
    const agent = (await store.agents.get(A, AGENTRY_BOT_ID))!
    await store.agents.update(A, AGENTRY_BOT_ID, { ...agent, apps: {}, instructions: 'old', metadata: { ...agent.metadata, agentry_revision: '5' } })
    await ensureAgentryBot(store, A, 'other')
    const fresh = (await store.agents.get(A, AGENTRY_BOT_ID))!
    expect(fresh).toMatchObject({ model: 'deepseek-flash', tool_groups: { apps: 'off' } })
    expect(fresh.apps).toBeUndefined()
    expect(fresh.instructions).not.toBe('old')
  })

  it('has a shell where it has a computer, and the builders over the app', async () => {
    const agent = { ...(await store.agents.get(A, AGENTRY_BOT_ID))!, host_tools: { allow: null } } as never
    const bot = agentryAt(agent, undefined).host_tools!.allow!, app = agentryAt(agent, 'app').host_tools!.allow!
    for (const name of ['bash', 'write', 'publish_site']) { expect(bot).toContain(name); expect(app).not.toContain(name) }
    for (const name of ['agentry_workflows', 'agentry_kanban', 'agentry_bots']) { expect(app).toContain(name); expect(bot).not.toContain(name) }
    for (const name of ['remember', 'session_search', 'delegate']) { expect(app).toContain(name); expect(bot).toContain(name) }
  })

  it('has its own switches and sizes in each place', async () => {
    const groups = async (place = ''): Promise<Record<string, { mode: string; tokens: number }>> => Object.fromEntries((await call('GET', `/agents/${AGENTRY_BOT_ID}/tools${place}`)).body.groups.map((one: any) => [one.id, one]))
    const set = async (body: object): Promise<number> => (await call('POST', `/agents/${AGENTRY_BOT_ID}`, body)).status
    expect(await set({ tool_groups: { helpers: 'off' }, app_tool_groups: null })).toBe(200)
    expect([(await groups()).helpers!.mode, (await groups('?place=app')).helpers!.mode]).toEqual(['off', 'off'])
    expect(await set({ app_tool_groups: {} })).toBe(200)
    expect([(await groups()).helpers!.mode, (await groups('?place=app')).helpers!.mode]).toEqual(['off', 'loaded'])
    expect(await set({ app_tool_groups: { nope: 'off' } })).toBe(400)
    // What it cannot do in a place costs nothing there.
    const [bot, app] = [await groups(), await groups('?place=app')]
    expect(Object.keys(bot).filter(id => bot[id]!.tokens > 0 && app[id]!.tokens === 0)).not.toEqual([])
    const other = (await call('POST', '/agents', { name: 'Other', model: 'deepseek-flash', description: 'x' })).body
    expect((await call('POST', `/agents/${other.id}`, { app_tool_groups: { helpers: 'off' } })).status).toBe(400)
  })

  it('gets the bots\' computer in its own chats and none over the app', async () => {
    const owner = ownerId('bob')
    const store = new MemoryStore()
    await store.ensureOwner(owner)
    await ensureAgentryBot(store, owner, 'm')
    const bot = (await getBot(store, owner, AGENTRY_BOT_ID))!
    const { computer_kind: _kind, ...before } = bot
    await store.bots.update(owner, bot.id, before as never)
    expect((await ensureAgentryBot(store, owner, 'm')).computer_kind).toBe('shared')
    const provision = vi.fn(async () => { throw new Error('no computer is made for the app') })
    const room = await createRoom(store, owner, { member_bot_ids: [AGENTRY_BOT_ID], place: 'app' })
    expect(await new BotComputers({ store, provision }).environmentFor(owner, AGENTRY_BOT_ID, room.id)).toBeUndefined()
  })
})
