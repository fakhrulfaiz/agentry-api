/**
 * Tool groups: resolution order (server, preset, agent, chat), validation, Agentry presets over HTTP, and the
 * Standard defaults per kind of agent.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { resolveToolModes, shippedDefaults, validateToolGroups } from '../src/tool-groups.ts'
import { planTools, withChatTools } from '../src/tool-plan.ts'
import { resolveToolsConfig, ToolsConfigError } from '../src/tool-presets.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })))
})

const auth: Authenticator = {
  authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) } }),
}

async function start() {
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }, agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) } } as unknown as Context
  const store = new MemoryStore()
  const api = new AgentsGateway(ctx, auth, '/v1', store, new SessionRegistry(), testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-tool-groups-spec')), new FakeSessionQuery()))
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (method: string, path: string, body?: unknown, owner = 'alice') => {
    const res = await fetch(`${origin}/v1${path}`, { method, headers: { 'x-owner': owner, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  return { call, store }
}

describe('tool group resolution', () => {
  it('settles chat over agent over preset over server default, and keeps Core loaded', () => {
    const server = shippedDefaults().bot
    const out = resolveToolModes({ server, preset: { routines: 'off', helpers: 'off' }, agent: { routines: 'loaded', manage: 'off' }, chat: { manage: 'loaded', sandboxes: 'off', core: 'off' as never } })
    expect(out.modes).toMatchObject({ routines: 'loaded', helpers: 'off', manage: 'loaded', sandboxes: 'off', core: 'loaded', bot_departments: 'off', bots: 'loaded' })
    expect(out.sources).toMatchObject({ routines: 'agent', helpers: 'preset', manage: 'chat', sandboxes: 'chat', bots: 'server' })
  })

  it('Standard follows the server defaults per kind: plain agents drop the bot tools, bots keep them', async () => {
    const config = resolveToolsConfig()
    const store = new MemoryStore()
    const owner = ownerId('alice')
    const plain = await planTools(store, owner, config, { metadata: {}, built_in: false } as never)
    const bot = await planTools(store, owner, config, { metadata: { kind: 'bot' } } as never)
    const builtin = await planTools(store, owner, config, { metadata: {}, built_in: true } as never)
    expect(plain.preset.id).toBe('standard')
    expect([plain.modes['bots'], plain.modes['bot_departments'], plain.modes['routines'], plain.modes['manage']]).toEqual(['off', 'off', 'loaded', 'loaded'])
    expect([bot.modes['bots'], bot.modes['bot_departments']]).toEqual(['loaded', 'off'])
    expect([builtin.modes['bots'], builtin.modes['bot_departments']]).toEqual(['loaded', 'loaded'])
  })

  it('a chat that names a preset leaves out the agent\'s own preset and changes', () => {
    const agent = { preset: 'coding', tool_groups: { routines: 'loaded' as const } }
    expect(withChatTools(agent, { tool_groups: { manage: 'off' } })).toEqual({ preset: 'coding', tool_groups: { routines: 'loaded', manage: 'off' } })
    expect(withChatTools(agent, { preset: 'lean' })).toEqual({ preset: 'lean' })
  })

  it('rejects unknown groups and modes, and the modes that arrive later', () => {
    expect(validateToolGroups({ routines: 'off' })).toBeUndefined()
    expect(validateToolGroups({ typo: 'off' })).toMatch(/unknown tool group "typo"/u)
    expect(validateToolGroups({ routines: 'listed' })).toMatch(/not yet supported/u)
    expect(validateToolGroups({ routines: 'searchable' })).toMatch(/not yet supported/u)
    expect(validateToolGroups({ routines: 'maybe' })).toMatch(/unknown mode/u)
    expect(validateToolGroups({ core: 'off' })).toMatch(/cannot be turned off/u)
    expect(() => resolveToolsConfig({ defaults: { agent: { routines: 'listed' as never } } })).toThrow(ToolsConfigError)
  })
})

describe('tool groups and presets over HTTP', () => {
  it('lists groups, validates agent fields, follows a preset and settles the tools endpoint', async () => {
    const { call } = await start()
    const groups = await call('GET', '/agents/tool_groups')
    expect(groups.status).toBe(200)
    expect(groups.body.data.map((g: { id: string }) => g.id)).toContain('routines')
    expect(groups.body.data.find((g: { id: string }) => g.id === 'bots').defaults).toMatchObject({ agent: 'off', bot: 'loaded' })

    const bad = await call('POST', '/agents', { model: 'm', description: 'd', tool_groups: { nope: 'off' } })
    expect(bad.status).toBe(400)
    expect((await call('POST', '/agents', { model: 'm', description: 'd', tool_groups: { routines: 'listed' } })).body.error.message).toMatch(/not yet supported/u)
    expect((await call('POST', '/agents', { model: 'm', description: 'd', preset: 'missing' })).status).toBe(400)

    const created = await call('POST', '/agents', { model: 'm', description: 'd', preset: 'coding', tool_groups: { routines: 'loaded' } })
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({ preset: 'coding', tool_groups: { routines: 'loaded' } })
    const tools = await call('GET', `/agents/${String(created.body.id)}/tools`)
    expect(tools.body.preset).toEqual({ id: 'coding', name: 'Coding' })
    expect(tools.body.groups.find((g: { id: string }) => g.id === 'routines')).toMatchObject({ mode: 'loaded', source: 'agent' })
    expect(tools.body.groups.find((g: { id: string }) => g.id === 'manage')).toMatchObject({ mode: 'off', source: 'preset' })
    const overridden = await call('GET', `/agents/${String(created.body.id)}/tools?session_overrides=${encodeURIComponent(JSON.stringify({ preset: 'lean' }))}`)
    expect(overridden.body.groups.find((g: { id: string }) => g.id === 'routines').mode).toBe('off')
    expect(overridden.body.tools.every((t: { group: string }) => t.group === 'core' || t.group === 'documents')).toBe(true)
    const plain = await call('GET', `/agents/${String(created.body.id)}/tools?session_overrides=${encodeURIComponent(JSON.stringify({ tool_groups: { documents: 'off' } }))}`)
    expect(plain.body.tools.map((t: { name: string }) => t.name)).toContain('read')
    expect(plain.body.tools.map((t: { name: string }) => t.name)).not.toContain('edit_cells')

    // A sent map replaces the stored one; null (or {}) clears.
    const merged = await call('POST', `/agents/${String(created.body.id)}`, { tool_groups: { helpers: 'off' } })
    expect(merged.body.tool_groups).toEqual({ helpers: 'off' })
    const cleared = await call('POST', `/agents/${String(created.body.id)}`, { tool_groups: null, preset: null })
    expect(cleared.body.tool_groups).toBeUndefined()
    expect(cleared.body.preset).toBeUndefined()
  })

  it('creates, updates and deletes owner presets; shipped ones are read-only; a deleted one falls back', async () => {
    const { call } = await start()
    const list = await call('GET', '/agents/presets')
    expect(list.body.data.map((p: { id: string }) => p.id)).toEqual(['standard', 'general', 'coding', 'assistant', 'research', 'lean', 'manager'])
    expect(list.body.data.every((p: { built_in: boolean; tool_tokens: { agent: number } }) => p.built_in && p.tool_tokens.agent > 0)).toBe(true)
    expect(list.body.data.find((p: { id: string }) => p.id === 'lean').tool_tokens.agent).toBeLessThan(list.body.data.find((p: { id: string }) => p.id === 'standard').tool_tokens.agent)

    expect((await call('POST', '/agents/presets', { name: 'Mine', tool_groups: { nope: 'off' } })).status).toBe(400)
    expect((await call('POST', '/agents/presets', { tool_groups: {} })).status).toBe(400)
    const mine = await call('POST', '/agents/presets', { name: 'Mine', description: 'Mine only', tool_groups: { routines: 'off' } })
    expect(mine.status).toBe(200)
    expect(mine.body).toMatchObject({ object: 'agent.preset', built_in: false, name: 'Mine', tool_groups: { routines: 'off' } })
    expect((await call('GET', '/agents/presets', undefined, 'bob')).body.data.some((p: { id: string }) => p.id === mine.body.id)).toBe(false)

    const updated = await call('POST', `/agents/presets/${String(mine.body.id)}`, { tool_groups: { sandboxes: 'off' } })
    expect(updated.body.tool_groups).toEqual({ sandboxes: 'off' })
    expect((await call('POST', '/agents/presets/general', { name: 'x' })).status).toBe(409)
    expect((await call('DELETE', '/agents/presets/general')).body.error.code).toBe('preset_built_in')

    const agent = await call('POST', '/agents', { model: 'm', description: 'd', preset: mine.body.id })
    expect((await call('GET', `/agents/${String(agent.body.id)}/tools`)).body.groups.find((g: { id: string }) => g.id === 'sandboxes').mode).toBe('off')
    expect((await call('DELETE', `/agents/presets/${String(mine.body.id)}`)).body.deleted).toBe(true)
    const after = await call('GET', `/agents/${String(agent.body.id)}/tools`)
    expect(after.body.preset.id).toBe('standard')
    expect(after.body.groups.find((g: { id: string }) => g.id === 'sandboxes').mode).toBe('loaded')
  })
})
