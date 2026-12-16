/**
 * Responses the gateway produces must validate against the schemas in
 * `openapi/agentry.yaml`, so generated client types match the wire.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createStaticKeyAuthenticator } from '../src/auth/static-key.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { openAuthenticator } from './open-auth.ts'
import { fakeLlm, fakeModel } from './support/fake-model.ts'
import { FakeSchedule } from './support/fake-schedule.ts'
import { FakeSessionQuery, logEvent, testGatewayOptions } from './support/fake-session-query.ts'
import type { CommandService } from '../src/commands.ts'
import { MemoryStore } from './support/memory-store.ts'
import { SpecValidator } from './support/openapi.ts'
import type { Authenticator } from '../src/auth/authenticator.ts'

const spec = new SpecValidator()
const servers: Server[] = []
const environments = createLocalProvider(join(tmpdir(), 'agentry-openapi-contract'))

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => {
      resolve()
    })
  })))
})

function fakeContext(): Context {
  const agents = new Map<string, unknown>()
  return {
    agents: {
      create: ({ sessionId }: { sessionId: string }) => {
        const agent = { followup: vi.fn(), steer: vi.fn(), cancel: vi.fn(), model: fakeModel() }
        agents.set(sessionId, agent)
        return Promise.resolve({ agent, dispose: vi.fn(() => Promise.resolve()) })
      },
      get: (id: string) => agents.get(id),
    },
    sessions: { get: (id: string) => agents.has(id) ? { id } : undefined },
    llm: fakeLlm(),
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    tools: { schemas: () => [{ name: 'web_fetch', description: 'Fetch a URL', parameters: { type: 'object', properties: {} } }] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
  } as unknown as Context
}

async function start(authenticator: Authenticator = openAuthenticator, store = new MemoryStore(), schedule?: FakeSchedule, commands?: CommandService) {
  const query = new FakeSessionQuery()
  const api = new AgentsGateway(fakeContext(), authenticator, '/v1', store, new SessionRegistry(), { ...testGatewayOptions(environments, query), schedule: () => schedule?.asService(), commands: () => commands })
  const server = createServer((req, res) => {
    void api.handle(req, res)
  })
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`

  /**
   * Send a request, then validate the request body and the JSON response against the spec.
   * @param method - HTTP method.
   * @param template - spec path, for example `/v1/agents/{agent_id}`.
   * @param params - path parameter values.
   * @param body - JSON request body.
   * @param expected - expected status.
   * @returns the parsed response body.
   */
  async function call(method: string, template: string, params: Record<string, string>, body: unknown, expected: number): Promise<any> {
    const path = template.replace(/\{(\w+)\}/g, (_m, name: string) => params[name] ?? '')
    if (body !== undefined && expected < 400) expect(spec.request(method, template, body), `${method} ${template} request`).toEqual([])
    const res = await fetch(origin + path, {
      method,
      headers: { 'openai-beta': 'agents=v1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    expect(res.status).toBe(expected)
    const parsed = await res.json() as unknown
    expect(spec.response(method, template, res.status, parsed), `${method} ${template} -> ${String(res.status)}`).toEqual([])
    return parsed
  }
  return { api, query, origin, call }
}

describe('OpenAPI responses', () => {
  it('validates saved agents, tools, and errors', async () => {
    const { call } = await start()
    const agent = await call('POST', '/v1/agents', {}, {
      model: 'deepseek-chat',
      name: 'Helper',
      description: 'Helps with tasks',
      instructions: 'Be brief',
      metadata: { team: 'a' },
      tools: [{ type: 'function', name: 'lookup', description: 'Look up', parameters: { type: 'object' } }],
      reasoning: { effort: 'high' },
      host_tools: { deny: ['web_fetch'] },
    }, 200)
    await call('GET', '/v1/agents', {}, undefined, 200)
    await call('GET', '/v1/agents/{agent_id}', { agent_id: agent.id }, undefined, 200)
    await call('POST', '/v1/agents/{agent_id}', { agent_id: agent.id }, { name: 'Renamed', service_tier: 'flex' }, 200)
    await call('GET', '/v1/agents/tools', {}, undefined, 200)
    await call('GET', '/v1/agents/skills', {}, undefined, 200)
    await call('GET', '/v1/agents/commands', {}, undefined, 200)
    await call('POST', '/v1/agents', {}, {}, 400)
    await call('GET', '/v1/agents/{agent_id}', { agent_id: 'agent_missing' }, undefined, 404)
    await call('DELETE', '/v1/agents/{agent_id}', { agent_id: agent.id }, undefined, 200)
  })

  it('validates templates, environments, and files', async () => {
    const { call, origin } = await start()
    const template = await call('POST', '/v1/agents/environments/templates', {}, { name: 'py', config: { packages: ['numpy'] } }, 201)
    await call('GET', '/v1/agents/environments/templates', {}, undefined, 200)
    await call('GET', '/v1/agents/environments/templates/{template_id}', { template_id: template.id }, undefined, 200)
    await call('POST', '/v1/agents/environments/templates/{template_id}', { template_id: template.id }, { name: 'py2' }, 200)
    const env = await call('POST', '/v1/agents/environments', {}, {}, 201)
    await call('GET', '/v1/agents/environments', {}, undefined, 200)
    await call('GET', '/v1/agents/environments/{environment_id}', { environment_id: env.id }, undefined, 200)
    await call('POST', '/v1/agents/environments/{environment_id}', { environment_id: env.id }, { name: 'Renamed' }, 200)
    // The earlier write body and the SDK's inline body both work and answer `agent.environment.file`.
    await call('POST', '/v1/agents/environments/{environment_id}/files', { environment_id: env.id }, { path: 'a/b.txt', content: 'hi' }, 201)
    await call('POST', '/v1/agents/environments/{environment_id}/files', { environment_id: env.id }, { type: 'inline', path: '/workspace/c.txt', data: Buffer.from('hey').toString('base64') }, 201)
    const files = await call('GET', '/v1/agents/environments/{environment_id}/files', { environment_id: env.id }, undefined, 200)
    expect(files).toMatchObject({ object: 'list', has_more: false })
    expect(files.data).toEqual([
      { object: 'agent.environment.file', environment_id: env.id, path: '/workspace/c.txt', size_bytes: 3 },
      { object: 'agent.environment.file', environment_id: env.id, path: '/workspace/a/b.txt', size_bytes: 2 },
    ])
    const raw = await fetch(`${origin}/v1/agents/environments/${String(env.id)}/files/a/b.txt`)
    expect(raw.headers.get('content-type')).toBe('application/octet-stream')
    expect(await raw.text()).toBe('hi')
    await call('DELETE', '/v1/agents/environments/{environment_id}', { environment_id: env.id }, undefined, 200)
    await call('DELETE', '/v1/agents/environments/templates/{template_id}', { template_id: template.id }, undefined, 200)
    await call('GET', '/v1/agents/environments/{environment_id}', { environment_id: 'env_missing' }, undefined, 404)
  })

  it('validates sessions, input events, items, turns, and subresources', async () => {
    const { call, api, query } = await start()
    const created = await call('POST', '/v1/agents/sessions', {}, { agent: { model: 'deepseek-chat' }, metadata: { k: 'v' } }, 200)
    const id = created.id as string
    query.append(id, logEvent('turn/start', { turn: 1 }, 1))
    api.applySessionEvent(id, logEvent('turn/start', { turn: 1 }, 1))
    await call('GET', '/v1/agents/sessions', {}, undefined, 200)
    await call('GET', '/v1/agents/sessions/{session_id}', { session_id: id }, undefined, 200)
    await call('POST', '/v1/agents/sessions/{session_id}', { session_id: id }, { agent: { service_tier: 'flex', reasoning: { effort: 'low' } }, metadata: { a: 'b' } }, 200)
    await call('POST', '/v1/agents/sessions/{session_id}/events', { session_id: id }, {
      events: [{ type: 'agent.session.input.message', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }],
    }, 200)
    await call('POST', '/v1/agents/sessions/{session_id}/events', { session_id: id }, { events: [{ type: 'agent.session.input.cancel' }] }, 200)
    await call('POST', '/v1/agents/sessions/{session_id}/events', { session_id: id }, {
      events: [{ type: 'agent.session.input.approval_response', id: 'nope', decision: 'approve' }],
    }, 404)
    await call('GET', '/v1/agents/sessions/{session_id}/items', { session_id: id }, undefined, 200)
    const turns = await call('GET', '/v1/agents/sessions/{session_id}/turns', { session_id: id }, undefined, 200)
    await call('GET', '/v1/agents/sessions/{session_id}/turns/{turn_id}', { session_id: id, turn_id: turns.data[0].id }, undefined, 200)
    await call('GET', '/v1/agents/sessions/{session_id}/artifacts', { session_id: id }, undefined, 200)
    await call('GET', '/v1/agents/sessions/{session_id}/subagents', { session_id: id }, undefined, 200)
    await call('GET', '/v1/agents/sessions/{session_id}/subagents/{subagent_id}', { session_id: id, subagent_id: 'x' }, undefined, 404)
    await call('DELETE', '/v1/agents/sessions/{session_id}', { session_id: id }, undefined, 200)
  })

  it('validates running a slash command', async () => {
    const execute = vi.fn((_agent: unknown, line: string) => Promise.resolve(line.startsWith('/compact')
      ? { commandId: 'cmd_1', result: { kind: 'success' as const, text: 'Compacted' } }
      : undefined))
    const { call, api } = await start(openAuthenticator, new MemoryStore(), undefined, { list: () => [], execute: execute as never })
    const created = await call('POST', '/v1/agents/sessions', {}, { agent: { model: 'deepseek-chat' } }, 200)
    const id = created.id as string
    const ok = await call('POST', '/v1/agents/sessions/{session_id}/commands/{name}', { session_id: id, name: 'compact' }, {}, 200)
    expect(ok).toMatchObject({ command_id: 'cmd_1', name: 'compact', status: 'success', text: 'Compacted' })
    await call('POST', '/v1/agents/sessions/{session_id}/commands/{name}', { session_id: id, name: 'nope' }, { input: 'x' }, 404)
    await call('POST', '/v1/agents/sessions/{session_id}/commands/{name}', { session_id: 'sess_missing', name: 'compact' }, {}, 404)
    await call('POST', '/v1/agents/sessions/{session_id}/commands/{name}', { session_id: id, name: 'compact' }, { input: 5 }, 400)
    api.applySessionEvent(id, logEvent('turn/start', { turn: 1 }, 1))
    await call('POST', '/v1/agents/sessions/{session_id}/commands/{name}', { session_id: id, name: 'compact' }, {}, 409)
  })

  it('validates a scheduled prompt item', async () => {
    const { call, api, query } = await start()
    const created = await call('POST', '/v1/agents/sessions', {}, { agent: { model: 'deepseek-chat' } }, 200)
    const id = created.id as string
    const events = [
      logEvent('turn/start', { turn: 1 }, 1),
      logEvent('user/message', {
        content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nschedule_id_json: "schedule-a"\nreminder_prompt_json: "Check the build"' }],
        source: { kind: 'schedule' },
      }, 2),
    ]
    for (const event of events) {
      query.append(id, event)
      api.applySessionEvent(id, event)
    }
    const items = await call('GET', '/v1/agents/sessions/{session_id}/items', { session_id: id }, undefined, 200)
    expect(items.data).toMatchObject([{ role: 'user', source: 'schedule', schedule_id: 'schedule-a', content: [{ text: 'Check the build' }] }])
  })

  it('validates workflow definitions, revisions and versions', async () => {
    const owners: Authenticator = {
      authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) } }),
    }
    const { call, origin } = await start(owners)
    const agent = await call('POST', '/v1/agents', {}, { model: 'm', name: 'Helper', description: 'Helps' }, 200)
    const graph = {
      nodes: [
        { id: 't', kind: 'trigger', at: { x: 0, y: 0 }, fields: { triggerType: 'schedule' }, schedule: { kind: 'every', minutes: 5 } },
        { id: 'a', kind: 'agent', at: { x: 200, y: 0 }, fields: { agentId: agent.id } },
        { id: 'n', kind: 'note', at: { x: 0, y: 100 }, fields: { text: 'why' } },
      ],
      edges: [{ id: 'e1', from: 't', to: 'a', type: 'text' }],
    }
    const features = await call('GET', '/v1/agents/workflows/features', {}, undefined, 200)
    expect(features).toMatchObject({ triggers: ['manual', 'schedule', 'webhook', 'message', 'workflow'], outputs: ['notify'], format: 1 })
    const made = await call('POST', '/v1/agents/workflows', {}, { title: 'Digest', graph }, 201)
    expect(made).toMatchObject({ title: 'Digest', revision: 1, graph })
    await call('POST', '/v1/agents/workflows', {}, { title: '' }, 400)
    const bad = await call('POST', '/v1/agents/workflows', {}, { title: 'X', graph: { ...graph, edges: [{ id: 'e', from: 'a', to: 't', type: 'text' }] } }, 400)
    expect(bad.error.message).toContain('takes no input')

    const id = { workflow_id: made.id as string }
    const listed = await call('GET', '/v1/agents/workflows', {}, undefined, 200)
    expect(listed.data).toEqual([{ id: made.id, title: 'Digest', steps: 2, updated_at: made.updated_at, last_run: null, published: { revision: 1, at: made.created_at }, changed: false }])
    const detail = await call('GET', '/v1/agents/workflows/{workflow_id}', id, undefined, 200)
    expect(detail.triggers).toEqual([{ node_id: 't', type: 'schedule', next_due_at: made.created_at + 300 }])
    expect(made.armed).toBeUndefined()

    const renamed = await call('PUT', '/v1/agents/workflows/{workflow_id}', id, { title: 'Daily digest', baseRevision: 1 }, 200)
    expect(renamed).toMatchObject({ revision: 2, graph })
    const stale = await call('PUT', '/v1/agents/workflows/{workflow_id}', id, { title: 'Old', baseRevision: 1 }, 409)
    expect(stale).toMatchObject({ error: { code: 'revision_conflict' }, current: { workflow: { revision: 2, title: 'Daily digest' } } })
    await call('PUT', '/v1/agents/workflows/{workflow_id}', id, { graph: { nodes: [], edges: [] }, baseRevision: 2 }, 200)
    const versions = await call('GET', '/v1/agents/workflows/{workflow_id}/versions', id, undefined, 200)
    expect(versions.data.map((v: any) => [v.revision, v.kind])).toEqual([[3, 'auto'], [1, 'auto']])
    const restored = await call('POST', '/v1/agents/workflows/{workflow_id}/versions/{version_id}/restore', { ...id, version_id: versions.data[1].id }, undefined, 200)
    expect(restored.workflow).toMatchObject({ revision: 4, graph })

    expect((await call('POST', '/v1/agents/workflows/{workflow_id}/pause', id, { paused: true }, 200)).workflow).toMatchObject({ paused: true, revision: 4 })
    expect((await call('POST', '/v1/agents/workflows/{workflow_id}/pause', id, { paused: false }, 200)).workflow.paused).toBeUndefined()

    // A draft autosave leaves what is published alone; publishing takes the draft as it is.
    const edited = await call('PUT', '/v1/agents/workflows/{workflow_id}', id, { title: 'Draft only', baseRevision: 4, publish: false }, 200)
    expect(edited).toMatchObject({ revision: 5, changed: true, published: { revision: 3 } })
    const live = await call('POST', '/v1/agents/workflows/{workflow_id}/publish', id, { published: true }, 200)
    expect(live.workflow).toMatchObject({ revision: 5, changed: false, published: { revision: 5 } })
    expect((await call('POST', '/v1/agents/workflows/{workflow_id}/publish', id, { published: false }, 200)).workflow).toMatchObject({ published: null, changed: false })
    await call('POST', '/v1/agents/workflows/{workflow_id}/publish', id, { published: 'yes' }, 400)
    await call('POST', '/v1/agents/workflows/{workflow_id}/publish', id, { published: true }, 200)

    for (const [method, path, body] of [
      ['GET', '', undefined], ['PUT', '', { title: 'Mine', baseRevision: 5 }], ['DELETE', '', undefined], ['POST', '/pause', { paused: true }], ['POST', '/publish', { published: true }],
      ['GET', '/versions', undefined], ['POST', `/versions/${versions.data[1].id as string}/restore`, undefined],
    ] as const) {
      const res = await fetch(`${origin}/v1/agents/workflows/${made.id as string}${path}`, { method, headers: { 'x-owner': 'bob', 'openai-beta': 'agents=v1', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
      expect([method, path, res.status]).toEqual([method, path, 404])
    }
    await call('DELETE', '/v1/agents/workflows/{workflow_id}', id, undefined, 200)
    await call('GET', '/v1/agents/workflows/{workflow_id}', id, undefined, 404)
  })

  it('runs a workflow from its webhook address, which needs no token and can be replaced', async () => {
    const { call, origin } = await start()
    const graph = { nodes: [{ id: 'h', kind: 'trigger', at: { x: 0, y: 0 }, fields: { triggerType: 'webhook' } }], edges: [] }
    const made = await call('POST', '/v1/agents/workflows', {}, { title: 'Hooked', graph }, 201)
    expect(made.hooks).toBeUndefined()
    const id = { workflow_id: made.id as string }
    const first = (await call('GET', '/v1/agents/workflows/{workflow_id}', id, undefined, 200)).triggers[0].hook_url as string
    expect(first).toContain(`${origin}/v1/agents/workflows/hooks/${made.id as string}/`)
    const send = (url: string, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', headers, body: 'ping' })
    const ran = await send(first, { 'x-github-delivery': 'd1' })
    expect(ran.status).toBe(202)
    const { run_id } = await ran.json() as { run_id: string }
    expect(await (await send(first, { 'x-github-delivery': 'd1' })).json()).toEqual({ run_id })
    const fresh = await call('POST', '/v1/agents/workflows/{workflow_id}/triggers/{node_id}/reset-hook', { ...id, node_id: 'h' }, undefined, 200)
    expect((await send(first)).status).toBe(404)
    expect((await send(fresh.triggers[0].hook_url)).status).toBe(202)
    await call('POST', '/v1/agents/workflows/{workflow_id}/pause', id, { paused: true }, 200)
    expect((await send(fresh.triggers[0].hook_url)).status).toBe(409)
    const runs = await call('GET', '/v1/agents/workflows/{workflow_id}/runs', id, undefined, 200)
    expect(runs.data.map((run: { source: string }) => run.source)).toEqual(['webhook', 'webhook'])
  })

  it('validates workflow runs, approvals and solo steps', async () => {
    const { call } = await start()
    const graph = {
      nodes: [
        { id: 't', kind: 'trigger', at: { x: 0, y: 0 }, fields: { triggerType: 'manual' } },
        { id: 'c', kind: 'condition', at: { x: 0, y: 0 }, fields: { operator: 'contains', value: 'ship' } },
        { id: 'ok', kind: 'approval', at: { x: 0, y: 0 }, fields: {} },
        { id: 'o', kind: 'output', at: { x: 0, y: 0 }, fields: { target: 'notify' } },
      ],
      edges: [{ id: 'e1', from: 't', to: 'c', type: 'text' }, { id: 'e2', from: 'c', to: 'ok', type: 'text', branch: 'yes' }, { id: 'e3', from: 'ok', to: 'o', type: 'text' }],
    }
    const made = await call('POST', '/v1/agents/workflows', {}, { title: 'Release', graph }, 201)
    const id = { workflow_id: made.id as string }
    const runs = '/v1/agents/workflows/{workflow_id}/runs'
    await call('POST', runs, id, {}, 400)
    await call('POST', runs, id, { requestId: 'r0', fromNodeId: 'nope' }, 404)
    const run = await call('POST', runs, id, { requestId: 'r1', input: 'ship it' }, 202)
    expect(run).toMatchObject({ number: 1, status: 'approval', trigger_node_id: 't', source: 'manual' })
    expect(run.graph).toBeUndefined()
    expect((await call('POST', runs, id, { requestId: 'r1' }, 202)).id).toBe(run.id)
    const list = await call('GET', runs, id, undefined, 200)
    expect(list.data.map((item: any) => item.id)).toEqual([run.id])

    const at = { ...id, run_id: run.id as string }
    const detail = await call('GET', `${runs}/{run_id}`, at, undefined, 200)
    const waiting = detail.steps.find((step: any) => step.node_id === 'ok')
    expect(waiting).toMatchObject({ status: 'approval', attempt: 1 })
    const step = { ...at, step_id: waiting.id as string }
    await call('POST', `${runs}/{run_id}/steps/{step_id}/retry`, step, { requestId: 'x' }, 409)
    await call('POST', `${runs}/{run_id}/steps/{step_id}/decision`, step, {}, 400)
    await call('POST', `${runs}/{run_id}/steps/{step_id}/decision`, step, { approved: true }, 200)
    await call('POST', `${runs}/{run_id}/steps/{step_id}/decision`, step, { approved: false }, 409)
    await vi.waitFor(async () => { expect((await call('GET', `${runs}/{run_id}`, at, undefined, 200)).run.status).toBe('done') })

    const again = await call('POST', runs, id, { requestId: 'r2', input: 'ship' }, 202)
    expect(again.number).toBe(2)
    const stopped = await call('POST', `${runs}/{run_id}/cancel`, { ...id, run_id: again.id as string }, undefined, 200)
    expect(stopped.status).toBe('stopped')

    await call('POST', '/v1/agents/workflows/{workflow_id}/steps/{node_id}/run', { ...id, node_id: 'ok' }, { requestId: 's1' }, 400)
    const solo = await call('POST', '/v1/agents/workflows/{workflow_id}/steps/{node_id}/run', { ...id, node_id: 'c' }, { requestId: 's2' }, 202)
    expect(solo).toMatchObject({ run_id: null, status: 'done', branch: 'yes' }) // tested on what the last run gave it
    await call('GET', '/v1/agents/workflows/{workflow_id}/steps/{step_id}', { ...id, step_id: solo.id as string }, undefined, 200)

    await call('POST', '/v1/agents/workflows/{workflow_id}/pause', id, { paused: true }, 200)
    expect((await call('POST', runs, id, { requestId: 'r3' }, 409)).error.code).toBe('workflow_paused')
    await call('GET', `${runs}/{run_id}`, { ...id, run_id: 'wr_missing' }, undefined, 404)
    await call('DELETE', '/v1/agents/workflows/{workflow_id}', id, undefined, 200)
  })

  it('validates scheduled task requests and responses', async () => {
    const fake = new FakeSchedule()
    const { call } = await start(openAuthenticator, new MemoryStore(), fake)
    const timings = [
      { kind: 'after', after_seconds: 90 },
      { kind: 'at', at: '2026-12-01T09:00:00.000Z' },
      { kind: 'at', at: { date: '2026-12-01', time: '09:00', time_zone: 'Asia/Kuala_Lumpur' } },
      { kind: 'every', every_seconds: 3600 },
      { kind: 'daily', daily: { time: '08:00', time_zone: 'UTC' } },
      { kind: 'weekly', weekly: { time: '08:00', time_zone: 'UTC', weekdays: [1, 2, 3, 4, 5] } },
      { kind: 'cron', cron: { expression: '0 9 * * 1', time_zone: 'UTC' } },
      { kind: 'rrule', rrule: 'DTSTART:20261201T090000Z\nRRULE:FREQ=DAILY' },
    ]
    for (const timing of timings) {
      const task = await call('POST', '/v1/agents/schedules', {}, { title: 'T', prompt: 'P', timing, agent: { model: 'deepseek-chat' } }, 200)
      expect(task.timing.kind).toBe(timing.kind)
    }
    const created = await call('POST', '/v1/agents/schedules', {}, { title: 'Brief', prompt: 'Summarize', timing: timings[4], agent: { model: 'deepseek-chat' } }, 200)
    const params = { schedule_id: created.id as string }
    fake.deliveries.set(created.id, [{ scheduledAt: '2026-11-10T08:00:00.000Z', deliveredAt: '2026-11-10T08:00:01.000Z', messageId: 'msg_1', targetSessionId: created.session_id }])
    Object.assign(fake.entries.find(entry => entry.id === created.id)!, {
      executionActive: true,
      lastDelivery: { scheduledAt: '2026-11-10T08:00:00.000Z', deliveredAt: '2026-11-10T08:00:01.000Z', messageId: 'msg_1', targetSessionId: created.session_id },
    })
    const list = await call('GET', '/v1/agents/schedules', {}, undefined, 200)
    expect(list.data).toHaveLength(9)
    await call('GET', '/v1/agents/schedules/{schedule_id}', params, undefined, 200)
    const updated = await call('POST', '/v1/agents/schedules/{schedule_id}', params, { title: 'Renamed', timing: timings[6], revision: created.revision }, 200)
    await call('POST', '/v1/agents/schedules/{schedule_id}', params, { title: 'Stale', revision: created.revision }, 409)
    await call('POST', '/v1/agents/schedules/{schedule_id}', params, {}, 400)
    await call('POST', '/v1/agents/schedules/{schedule_id}/pause', params, undefined, 200)
    await call('POST', '/v1/agents/schedules/{schedule_id}/resume', params, undefined, 200)
    await call('POST', '/v1/agents/schedules/{schedule_id}/run', params, undefined, 200)
    fake.runPending = true
    await call('POST', '/v1/agents/schedules/{schedule_id}/run', params, undefined, 409)
    const runs = await call('GET', '/v1/agents/schedules/{schedule_id}/runs', params, undefined, 200)
    expect(runs.data).toHaveLength(1)
    await call('GET', '/v1/agents/schedules/{schedule_id}', { schedule_id: 'missing' }, undefined, 404)
    await call('DELETE', '/v1/agents/schedules/{schedule_id}', params, undefined, 200)
    expect(updated.title).toBe('Renamed')
  })

  it('validates the 501 answer without a schedule service', async () => {
    const { call } = await start()
    await call('GET', '/v1/agents/schedules', {}, undefined, 501)
  })

  it('validates subagent resources', async () => {
    const { call, api } = await start()
    const created = await call('POST', '/v1/agents/sessions', {}, { agent: { model: 'deepseek-chat' } }, 200)
    const id = created.id as string
    const registry = (api as unknown as { sessionRegistry: SessionRegistry }).sessionRegistry
    registry.ensureSubagent(id, 'child1')
    const params = { session_id: id, subagent_id: 'child1' }
    await call('GET', '/v1/agents/sessions/{session_id}/subagents', { session_id: id }, undefined, 200)
    await call('GET', '/v1/agents/sessions/{session_id}/subagents/{subagent_id}', params, undefined, 200)
    await call('GET', '/v1/agents/sessions/{session_id}/subagents/{subagent_id}/turns', params, undefined, 200)
    await call('GET', '/v1/agents/sessions/{session_id}/subagents/{subagent_id}/items', params, undefined, 200)
  })

  it('validates authentication errors', async () => {
    const { call, origin } = await start(createStaticKeyAuthenticator({ key: 'secret', owner: 'test', admin: true }))
    const res = await fetch(`${origin}/v1/agents`)
    expect(res.status).toBe(401)
    expect(spec.response('GET', '/v1/agents', 401, await res.json())).toEqual([])
    expect(call).toBeTypeOf('function')
    const noRoles: Authenticator = { authenticate: () => Promise.resolve({ ok: true as const, principal: { owner: 'x' as never, roles: new Set<never>() } }) }
    const forbidden = await start(noRoles)
    const denied = await fetch(`${forbidden.origin}/v1/agents`)
    expect(denied.status).toBe(403)
    expect(spec.response('GET', '/v1/agents', 403, await denied.json())).toEqual([])
  })

  it('validates a 503 while the store is unavailable', async () => {
    const { api, origin } = await start()
    api.failStore('down')
    const res = await fetch(`${origin}/v1/agents`)
    expect(res.status).toBe(503)
    expect(spec.response('GET', '/v1/agents', 503, await res.json())).toEqual([])
  })
})

describe('OpenAPI event stream', () => {
  /** Read SSE text until `count` frames arrived, then close the connection. */
  async function frames(url: string, count: number, headers: Record<string, string> = {}): Promise<Array<{ id?: string; event: string; data: unknown }>> {
    const res = await fetch(url, { headers })
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const parse = () => text.split('\n\n').filter(block => block.includes('\n') && block.includes('data:'))
    while (parse().length < count) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value)
    }
    await reader.cancel()
    return parse().map((block) => {
      const lines = block.split('\n')
      const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2)
      const id = field('id')
      return { ...(id === undefined ? {} : { id }), event: field('event')!, data: JSON.parse(field('data')!) as unknown }
    })
  }

  it('validates every streamed frame against SessionEvent and keeps ids off ephemeral frames', async () => {
    const { call, api, query, origin } = await start()
    const created = await call('POST', '/v1/agents/sessions', {}, { agent: { model: 'deepseek-chat' } }, 200)
    const id = created.id as string
    for (const [seq, event] of [logEvent('turn/start', { turn: 1 }, 1), logEvent('turn/end', { turn: 1, reason: 'completed' }, 2)].entries()) {
      void seq
      query.append(id, event)
      api.applySessionEvent(id, event)
    }
    const live = await frames(`${origin}/v1/agents/sessions/${id}/events?stream=true`, 1)
    expect(live[0]!.id).toBeUndefined()
    const replay = await frames(`${origin}/v1/agents/sessions/${id}/events?stream=true`, 2, { 'last-event-id': '0' })
    expect(replay.length).toBeGreaterThanOrEqual(2)
    for (const frame of [...live, ...replay]) {
      expect(spec.schema('SessionEvent', frame.data), frame.event).toEqual([])
      expect((frame.data as { type: string }).type).toBe(frame.event)
    }
    expect(replay[0]!.id).toBe('1')
  })
})

describe('OpenAPI schema fixtures', () => {
  const agent = { id: 'agent_1', object: 'agent', created_at: 1, updated_at: 1, name: null, instructions: null, model: 'm', metadata: {}, tools: [] }
  const session = (required_actions: unknown[]) => ({
    id: 'sess_1', object: 'agent.session', created_at: 1, last_active_at: 1, status: 'requires_action', error: null,
    metadata: {}, vault_ids: [], project_id: null, agent, environment: { type: 'none' }, required_actions, usage: null,
  })

  it('accepts every required action variant', () => {
    const actions = [
      { type: 'function_call', name: 'lookup', arguments: { q: 1 }, turn_id: 'turn_1', call_id: 'c1' },
      { type: 'environment_connection', environment_id: 'env_1' },
      { type: 'approval', id: 'a1', kind: 'tool_approval', prompt: 'Approve bash', options: ['approve', 'deny'], tool_name: 'bash', call_id: 'c2' },
      { type: 'approval', id: 'q1', kind: 'user_question', prompt: 'Pick', options: [], questions: [{ id: 'x', question: 'Which?', options: [{ label: 'A' }], multiSelect: false }] },
    ]
    expect(spec.schema('AgentSession', session(actions))).toEqual([])
  })

  it('rejects malformed sessions', () => {
    expect(spec.schema('AgentSession', { ...session([]), status: 'sleeping' })).not.toEqual([])
    expect(spec.schema('AgentSession', session([{ type: 'approval', id: 'a', kind: 'weird', prompt: 'p', options: [] }]))).not.toEqual([])
  })

  it('accepts every input event and rejects an unknown one', () => {
    for (const event of [
      { type: 'agent.session.input.message', input: [{ role: 'user', content: [{ type: 'input_text', text: 'x' }] }], model: 'm', reasoning: { effort: 'high' } },
      { type: 'agent.session.input.cancel' },
      { type: 'agent.session.input.tool_result', turn_id: 't', call_id: 'c', success: true, output: { ok: 1 } },
      { type: 'agent.session.input.tool_result', turn_id: 't', call_id: 'c', success: false, error: 'boom' },
      { type: 'agent.session.input.function_call_output', call_id: 'c', output: 'x' },
      { type: 'agent.session.input.approval_response', id: 'a', decision: 'answer', payload: { selected: ['A'] } },
    ]) {
      expect(spec.schema('InputEvent', event), JSON.stringify(event)).toEqual([])
    }
    expect(spec.schema('InputEvent', { type: 'agent.session.input.nope' })).not.toEqual([])
  })
})
