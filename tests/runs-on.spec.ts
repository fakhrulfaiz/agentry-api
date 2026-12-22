/** `runs_on`: agents, bots and chats that run on an agent outside Agentry (a self-contained model provider). */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { botsEnabled } from './support/features.ts'
import { fakeModel } from './support/fake-model.ts'
import { MemoryStore } from './support/memory-store.ts'

const alice = ownerId('alice')
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
})

/** The API with an ordinary provider and, while `mounted`, two outside agents: one with models and one that lacks a key. */
async function start() {
  const state = { mounted: true, rows: [
    { id: 'dock/chat', name: 'Chat', description: 'Talks' },
    { id: 'dock/chat@fast', name: 'Chat (fast)' },
    { id: 'dock/chat@slow', name: 'Chat (slow)' },
    { id: 'dock/bill', name: 'Bill', badge: { text: 'Bill needs BILL_KEY', tone: 'warning' } },
  ] }
  const services: Record<string, unknown> = {}
  const created = new Map<string, { provider: string; model: string; reasoningEffort?: string }>()
  const live = new Map<string, object>()
  const llm = {
    listProviders: () => [{ id: 'deepseek' }, ...(state.mounted ? [{ id: 'dock' }] : [])],
    listModels: async (provider: string) => provider === 'dock' ? state.rows : [{ id: 'flash' }, { id: 'pro' }],
    resolveCallConfig: async (config: object) => config,
  }
  const ctx = {
    llm,
    get: (name: string) => name === 'llm' ? llm : services[name],
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'flash', reasoningEffort: 'high' }) },
    agents: {
      create: async ({ sessionId, agentOptions }: { sessionId: string; agentOptions: { provider: string; model: string } }) => {
        created.set(sessionId, agentOptions)
        live.set(sessionId, { id: sessionId, model: fakeModel(), followup: vi.fn(), cancel: vi.fn() })
        return { agent: live.get(sessionId), dispose: async () => undefined }
      },
      get: (id: string) => live.get(id),
    },
    sessions: { get: (id: string) => live.has(id) ? { id } : undefined },
  } as unknown as Context
  const store = new MemoryStore()
  const api = new AgentsGateway(ctx, { authenticate: () => Promise.resolve({ ok: true, principal: { owner: alice, roles: new Set(['agentry-user', 'agentry-admin']) } }) } as never, '/v1', store, new SessionRegistry(), {
    ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-runs-on-spec')), new FakeSessionQuery()),
    selfContainedProviders: ['dock'],
    secretsKey: 'k'.repeat(40),
  })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  /** Creates a chat and returns it with the route DSH was given. */
  const chat = async (body: unknown) => {
    const answer = await call('POST', '/agents/sessions', body)
    if (answer.status !== 200) return { ...answer, route: undefined }
    await vi.waitFor(() => { expect(created.has(answer.body.id)).toBe(true) })
    return { ...answer, route: created.get(answer.body.id) }
  }
  const setDefault = (value: unknown) => call('POST', '/agents/coding-tools', { default_brain: value })
  return { services, state, store, api, call, chat, setDefault }
}

const code = (answer: { status: number; body: any }) => [answer.status, answer.body.error?.code]

describe('runs_on of a saved agent', () => {
  it('is checked, stored with the agent\'s own model, changed and cleared', async () => {
    const { call } = await start()
    const agent = (await call('POST', '/agents', { name: 'A', description: 'a', runs_on: 'dock/chat' })).body
    expect(agent).toMatchObject({ runs_on: 'dock/chat', model: null })
    expect((await call('POST', `/agents/${agent.id}`, { model: 'fast' })).body).toMatchObject({ runs_on: 'dock/chat', model: 'fast' })
    expect((await call('POST', `/agents/${agent.id}`, { runs_on: 'dock/bill' })).body).toMatchObject({ runs_on: 'dock/bill', model: null })
    expect((await call('POST', `/agents/${agent.id}`, { runs_on: null })).body).toMatchObject({ runs_on: null, model: 'flash' })
    expect((await call('POST', `/agents/${agent.id}`, { runs_on: 'default' })).body).not.toHaveProperty('runs_on')
    // The pair in its DSH form is read as the pair.
    expect((await call('POST', '/agents', { name: 'B', description: 'b', model: 'dock/chat@slow' })).body).toMatchObject({ runs_on: 'dock/chat', model: 'slow' })
  })

  it('refuses an unknown agent, a model it does not offer, and a brain beside it', async () => {
    const { call } = await start()
    const make = (fields: object) => call('POST', '/agents', { name: 'A', description: 'a', ...fields })
    expect(code(await make({ runs_on: 'dock/gone' }))).toEqual([400, 'runs_on_not_found'])
    expect(code(await make({ runs_on: 'deepseek/flash' }))).toEqual([400, 'runs_on_not_found'])
    expect(code(await make({ runs_on: 'dock/chat', model: 'flash' }))).toEqual([400, 'runs_on_model_not_found'])
    expect(code(await make({ runs_on: 'dock/chat', brain: { tool: 'codex' } }))).toEqual([400, 'runs_on_conflict'])
    const agent = (await make({ model: 'flash', brain: { tool: 'codex' } })).body
    expect(code(await call('POST', `/agents/${agent.id}`, { runs_on: 'dock/chat' }))).toEqual([400, 'runs_on_conflict'])
    expect((await call('POST', `/agents/${agent.id}`, { runs_on: 'dock/chat', brain: null })).status).toBe(200)
  })

  it('is refused for a Kanban card and a workflow step', async () => {
    const { call } = await start()
    const agent = (await call('POST', '/agents', { name: 'A', description: 'a', runs_on: 'dock/chat' })).body
    expect(code(await call('POST', '/agents/kanban/cards', { title: 'T', assignee: agent.id }))).toEqual([400, 'runs_on_unsupported'])
    const graph = { nodes: [{ id: 'n', kind: 'agent', at: { x: 0, y: 0 }, fields: { agentId: agent.id } }], edges: [] }
    expect(code(await call('POST', '/agents/workflows', { title: 'W', graph }))).toEqual([400, 'runs_on_unsupported'])
  })
})

describe('a chat on an outside agent', () => {
  it('gets the outside route and no reasoning effort, from the agent or from the chat itself', async () => {
    const { call, chat } = await start()
    const agent = (await call('POST', '/agents', { name: 'A', description: 'a', runs_on: 'dock/chat', model: 'fast', reasoning: { effort: 'high' } })).body
    expect((await chat({ agent_id: agent.id })).route).toEqual({ provider: 'dock', model: 'dock/chat@fast' })
    expect((await chat({ agent_id: agent.id, agent: { runs_on: null } })).route).toMatchObject({ provider: 'deepseek', model: 'flash' })
    const inline = await chat({ agent: { runs_on: 'dock/chat' } })
    expect(inline.route).toEqual({ provider: 'dock', model: 'dock/chat' })
    expect(inline.body).toMatchObject({ agent: { runs_on: 'dock/chat', model: null } })
  })

  it('stays where it runs, takes no files, and does not carry on by itself after a restart', async () => {
    const { call, chat, store, api } = await start()
    const outside = (await chat({ agent: { runs_on: 'dock/chat' } })).body.id
    const ordinary = (await chat({ agent: { model: 'flash' } })).body.id
    const change = (id: string, agent: object) => call('POST', `/agents/sessions/${id}`, { agent })
    expect(code(await change(outside, { model: 'flash' }))).toEqual([400, 'model_switch_unsupported'])
    expect(code(await change(outside, { runs_on: null }))).toEqual([400, 'model_switch_unsupported'])
    expect(code(await change(ordinary, { runs_on: 'dock/chat' }))).toEqual([400, 'model_switch_unsupported'])
    expect(code(await change(ordinary, { model: 'dock/chat' }))).toEqual([400, 'model_switch_unsupported'])
    expect((await change(outside, { model: 'fast' })).body.agent).toMatchObject({ runs_on: 'dock/chat', model: 'fast' })
    const message = { type: 'agent.session.input.message', input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_1' }] }] }
    expect(code(await call('POST', `/agents/sessions/${outside}/events`, { events: [message] }))).toEqual([400, 'model_takes_no_files'])
    await expect(api.continueAfterRestart((await store.sessions.get(outside, 'any'))!)).rejects.toThrow()
  })

  it('never falls back to another model when the provider is gone', async () => {
    const { call, chat, state, store, api } = await start()
    const agent = (await call('POST', '/agents', { name: 'A', description: 'a', runs_on: 'dock/chat' })).body
    state.mounted = false
    expect(code(await chat({ agent_id: agent.id }))).toEqual([400, 'runs_on_not_found'])
    const options = await (api as unknown as { agentOptionsFor(agent: unknown): Promise<unknown> }).agentOptionsFor(await store.agents.get(alice, agent.id))
    expect(options).toEqual({ provider: 'dock', model: 'dock/chat' })
    // A chat that already runs on it says so instead of answering.
    state.mounted = true
    const { body } = await chat({ agent_id: agent.id })
    state.mounted = false
    expect(code(await call('POST', `/agents/sessions/${body.id}/events`, { input: 'hi' }))).toEqual([400, 'runs_on_not_found'])
  })
})

describe('the owner\'s default as an outside agent', () => {
  it('is followed by a chat that did not choose, and by nothing else', async () => {
    const { call, chat, setDefault, state } = await start()
    expect(code(await setDefault({ runs_on: 'dock/gone' }))).toEqual([400, 'runs_on_not_found'])
    expect((await setDefault({ runs_on: 'dock/chat', model: 'slow' })).body.default_brain).toEqual({ runs_on: 'dock/chat', model: 'slow' })
    const saved = (await call('POST', '/agents', { name: 'A', description: 'a', model: 'flash' })).body
    const followed = await chat({ agent: {} })
    expect(followed.route).toEqual({ provider: 'dock', model: 'dock/chat@slow' })
    expect((await chat({ agent: { model: 'pro' } })).route).toMatchObject({ provider: 'deepseek', model: 'pro' })
    expect((await chat({ agent: { runs_on: null } })).route).toMatchObject({ provider: 'deepseek', model: 'flash' })
    expect((await chat({ agent_id: saved.id })).route).toMatchObject({ provider: 'deepseek', model: 'flash' })
    state.mounted = false
    expect((await chat({ agent: {} })).body.error).toMatchObject({ code: 'runs_on_not_found', message: expect.stringContaining('default agent "dock/chat"') })
    await setDefault(null)
    expect((await chat({ agent: {} })).route).toMatchObject({ provider: 'deepseek', model: 'flash' })
    expect((await call('GET', `/agents/sessions/${followed.body.id}`)).body.agent.runs_on).toBe('dock/chat')
  })
})

describe('GET /agents/harnesses', () => {
  it('lists outside agents once, with their models and why one is not ready', async () => {
    const { call, state } = await start()
    const rows = (await call('GET', '/agents/harnesses')).body.data as Array<{ id: string; kind: string; models?: Array<{ id: string }> }>
    expect(rows.filter(row => row.kind === 'agent')).toEqual([
      expect.objectContaining({ id: 'dock/chat', name: 'Chat', description: 'Talks', self_contained: true, available: true, models: [{ id: 'fast', label: 'fast' }, { id: 'slow', label: 'slow' }] }),
      expect.objectContaining({ id: 'dock/bill', available: false, reason: 'Bill needs BILL_KEY', models: [] }),
    ])
    expect(rows.find(row => row.id === 'api')!.models!.some(model => model.id.startsWith('dock/'))).toBe(false)
    state.mounted = false
    expect((await call('GET', '/agents/harnesses')).body.data.some((row: { kind: string }) => row.kind === 'agent')).toBe(false)
  })
})

describe.skipIf(!botsEnabled)('runs_on of a bot', () => {
  it('honours model and runs_on on create and update, and leaves no bot behind for a refused one', async () => {
    const { call } = await start()
    const count = async () => (await call('GET', '/bots')).body.data.length as number
    const before = await count()
    expect(code(await call('POST', '/bots', { runs_on: 'dock/gone' }))).toEqual([400, 'runs_on_not_found'])
    expect(await count()).toBe(before)
    expect((await call('POST', '/bots', { model: 'pro' })).body).toMatchObject({ model: 'pro', runs_on: null })
    const bot = (await call('POST', '/bots', { runs_on: 'dock/chat', model: 'fast' })).body
    expect(bot).toMatchObject({ runs_on: 'dock/chat', model: 'fast', brain: null })
    expect((await call('POST', `/bots/${bot.id}/update`, { runs_on: null })).body).toMatchObject({ runs_on: null, model: 'flash' })
    const source = (await call('POST', '/agents', { name: 'A', description: 'a', runs_on: 'dock/chat', model: 'slow' })).body
    expect((await call('POST', '/bots', { source_agent_id: source.id })).body).toMatchObject({ runs_on: 'dock/chat', model: 'slow' })
  })

  it('follows the default until it chooses; null is a choice', async () => {
    const { call, chat, setDefault } = await start()
    const bot = (await call('POST', '/bots', {})).body
    await setDefault({ runs_on: 'dock/chat' })
    expect((await call('GET', `/bots/${bot.id}`)).body).toMatchObject({ runs_on: 'dock/chat', model: null, brain: null })
    expect((await chat({ agent_id: bot.id })).route).toEqual({ provider: 'dock', model: 'dock/chat' })
    await call('POST', `/bots/${bot.id}/update`, { runs_on: null })
    expect((await chat({ agent_id: bot.id })).route).toMatchObject({ provider: 'deepseek', model: 'flash' })
  })
})

describe('what an outside agent is made of', () => {
  const path = '/agents/external/dock/chat/inside'

  it('is a clear 404 without a plugin that can say, and for an agent that is not one', async () => {
    const { call } = await start()
    expect(code(await call('GET', path))).toEqual([404, 'inside_unsupported'])
    expect(code(await call('GET', '/agents/external/deepseek/flash/inside'))).toEqual([404, 'resource_not_found'])
    expect((await call('GET', '/agents/harnesses')).body.data.find((row: any) => row.id === 'dock/chat')).not.toHaveProperty('framework')
  })

  it('passes on what is known, checked and bounded, and nothing else', async () => {
    const { call, services } = await start()
    const nested = (depth: number): object => ({ nodes: [{ id: 'n', kind: 'graph', graph: depth === 0 ? undefined : nested(depth - 1) }], edges: [] })
    const describe = vi.fn(async () => ({
      view: {
        ok: true, token: 'secret', env: [{ name: 'KEY', set: true, value: 'secret' }], packages: ['a==1', 7], warnings: 'no', entry: 'graph:builder',
        graph: {
          nodes: [{ id: '__start__', kind: 'start' }, { id: 'a', kind: 'function', source: `x\u202e${'y'.repeat(30_000)}`, prompts: [{ name: '', text: '<b>hi</b>' }] }, { id: 'a', kind: 'step' }, { id: 'deep', kind: 'graph', graph: nested(9) }, 'x', ...Array.from({ length: 400 }, (_, i) => ({ id: `n${String(i)}`, kind: 'step' }))],
          edges: [{ from: '__start__', to: 'a', conditional: 'yes', label: null }, { from: 'a', to: 'nowhere' }],
        },
      },
      page: { url: 'javascript:alert(1)', local: false },
    }))
    services['outside-agents:dock'] = { describe, list: async () => [{ id: 'chat', framework: 'langgraph', model: 'fast' }] }
    const { status, body } = await call('GET', `${path}?refresh=1`)
    expect(status).toBe(200)
    expect(describe).toHaveBeenCalledWith('chat', expect.objectContaining({ refresh: true }))
    expect(body).toMatchObject({ id: 'dock/chat', env: [{ name: 'KEY', set: true }], packages: ['a==1'], warnings: [], truncated: true })
    expect(JSON.stringify(body)).not.toMatch(/secret|javascript|\u202e/u)
    expect(body.graph.nodes.length).toBeLessThanOrEqual(300)
    expect(body.graph.nodes.filter((node: any) => node.id === 'a')).toHaveLength(1)
    expect(body.graph.nodes[1].source.length).toBeLessThanOrEqual(20_000)
    expect(body.graph.edges).toEqual([{ from: '__start__', to: 'a', conditional: false, label: '' }])
    expect((await call('GET', '/agents/harnesses')).body.data.find((row: any) => row.id === 'dock/chat')).toMatchObject({ framework: 'langgraph', default_model: 'fast' })
  })

  it('keeps a crew\'s links between members and tasks inside the lists', async () => {
    const { call, services } = await start()
    services['outside-agents:dock'] = { describe: async () => ({ view: { ok: true, crew: { process: 'sequential', members: [{ role: 'Writer' }], tasks: [{ description: 'Write', agent: 0, context: [] }, { description: 'Check', agent: 5, context: [0, 9, 'x'], named: true }] } } }) }
    expect((await call('GET', path)).body.crew.tasks).toMatchObject([{ agent: 0, context: [] }, { agent: null, context: [0], context_named: true }])
  })

  it('says why there is no answer, and never what a plugin threw', async () => {
    const { call, services } = await start()
    services['outside-agents:dock'] = { describe: async () => ({ error: 'The service is down' }) }
    expect((await call('GET', path))).toMatchObject({ status: 503, body: { error: { code: 'outside_unavailable', message: 'The service is down' } } })
    services['outside-agents:dock'] = { describe: async () => { throw new Error('connect http://10.1.1.1 token') } }
    expect((await call('GET', path))).toMatchObject({ status: 503, body: { error: { message: 'This agent could not be read.' } } })
    services['outside-agents:dock'] = { describe: async () => ({ error: 'x', gone: true }) }
    expect(code(await call('GET', path))).toEqual([404, 'resource_not_found'])
  })
})
