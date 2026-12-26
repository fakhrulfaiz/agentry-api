/** `POST/DELETE /v1/agents/{id}/mcp_servers` and `POST /v1/agents/mcp_servers/test`. */
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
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
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'
import { botsEnabled } from './support/features.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-mcp-servers-spec'))
const servers: Server[] = []
const auth: Authenticator = {
  authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) } }),
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

async function listen(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

async function start(options: { admins?: string[] } = {}) {
  const ctx = { llm: fakeLlm(), agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }, logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const api = new AgentsGateway(ctx, auth, '/v1', new MemoryStore(), new SessionRegistry(), { ...testGatewayOptions(environments, new FakeSessionQuery()), secretsKey: 'k'.repeat(48), ...options })
  const origin = await listen(createServer((req, res) => { void api.handle(req, res) }))
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}/v1${path}`, { method, headers: { 'x-owner': 'alice', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  return { call }
}

/** A minimal MCP server over HTTP that wants `Authorization: Bearer fake-token-value`. */
function stubMcp(): Server {
  return createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => { raw += chunk.toString() })
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer fake-token-value') { res.writeHead(401).end(); return }
      if (raw === '') { res.writeHead(200).end(); return }
      const message = JSON.parse(raw) as { id?: number; method: string }
      if (message.id === undefined) { res.writeHead(202).end(); return }
      const result = message.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'stub', version: '1' } } : { tools: [{ name: 'search', description: 'Search' }, { name: 'read' }] }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`)
    })
  })
}

describe('MCP server routes', () => {
  it('starts a command on this machine for an admin only: draft test, saved test and one tool call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentry-mcp-'))
    const marker = join(dir, 'started')
    const transport = { type: 'stdio', command: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`] }
    try {
      for (const admins of [[], ['alice']]) {
        const { call } = await start({ admins })
        const saved = (await call('POST', '/agents/mcp_servers', { server_label: 'prog', transport })).body
        for (const [path, body] of [['/agents/mcp_servers/test', { transport }], [`/agents/mcp_servers/${saved.id}/test`, {}], [`/agents/mcp_servers/${saved.id}/call`, { tool: 'x' }]] as const) {
          const answer = await call('POST', path, body)
          expect(answer.body.ok, path).toBe(false)
          expect(existsSync(marker), `${path} ${admins.length === 0 ? 'refused' : 'started'}`).toBe(admins.length > 0)
          if (admins.length === 0) expect(answer.body.error.message).toContain('Only an admin')
          await rm(marker, { force: true })
        }
      }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('adds and removes a server, keeping vault references readable and literals masked', async () => {
    const { call } = await start()
    const agent = (await call('POST', '/agents', { model: 'm', name: 'Helper', description: 'Helps' })).body
    const add = await call('POST', `/agents/${agent.id}/mcp_servers`, { server_label: 'gh', transport: { type: 'http', server_url: 'https://example.com/mcp', headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Other': 'literal-value' } }, allowed_tools: ['search'] })
    expect(add.status).toBe(200)
    // The server is made in the owner's registry and attached by id.
    expect(add.body.tools).toEqual([])
    expect(add.body.mcp_servers).toEqual([add.body.mcp_server.id])
    expect(add.body.mcp_server).toMatchObject({ object: 'agent.mcp_server', server_label: 'gh', allowed_tools: ['search'], required: false, transport: { headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Other': '***' } }, used_by: [{ id: agent.id, kind: 'agent' }] })
    expect((await call('POST', `/agents/${agent.id}/mcp_servers`, { server_label: 'gh', transport: { type: 'stdio', command: 'echo' } })).status).toBe(400)
    expect((await call('POST', `/agents/${agent.id}/mcp_servers`, { server_label: 'bad', transport: { type: 'http', server_url: 'nope' } })).status).toBe(400)
    expect((await call('POST', '/agents/agentry/mcp_servers', { server_label: 'x', transport: { type: 'stdio', command: 'echo' } })).status).toBe(400)
    expect((await call('DELETE', `/agents/${agent.id}/mcp_servers/nope`)).status).toBe(404)
    const removed = await call('DELETE', `/agents/${agent.id}/mcp_servers/gh`)
    expect(removed.status).toBe(200)
    expect(removed.body.mcp_servers).toEqual([])
    // Detached, not deleted: it stays in the registry for other agents.
    expect((await call('GET', '/agents/mcp_servers')).body.data.map((entry: any) => entry.server_label)).toEqual(['gh'])
  })

  it('tests a server: tools listed with a vault reference, and a 401 names the header to fix', async () => {
    const { call } = await start()
    const url = `${await listen(stubMcp())}/mcp`
    expect((await call('PUT', '/agents/vault/secrets/GITHUB_TOKEN', { value: 'fake-token-value' })).status).toBe(200)
    const ok = await call('POST', '/agents/mcp_servers/test', { transport: { type: 'http', server_url: url, headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}' } } })
    expect(ok.body).toEqual({ ok: true, tools: [{ name: 'search', description: 'Search', tokens: expect.any(Number) }, { name: 'read', tokens: expect.any(Number) }] })
    const refused = await call('POST', '/agents/mcp_servers/test', { transport: { type: 'http', server_url: url, headers: { 'X-Api-Key': 'wrong-value' } } })
    expect(refused.body).toMatchObject({ ok: false, error: { code: 'unauthorized', header: 'X-Api-Key' } })
    expect(JSON.stringify(refused.body)).not.toContain('wrong-value')
    const none = await call('POST', '/agents/mcp_servers/test', { transport: { type: 'http', server_url: url } })
    expect(none.body.error).toMatchObject({ code: 'unauthorized', header: 'Authorization' })
    const missing = await call('POST', '/agents/mcp_servers/test', { transport: { type: 'http', server_url: url, headers: { Authorization: '{{vault.NOPE_KEY}}' } } })
    expect(missing.body.error.code).toBe('invalid')
    const bad = await call('POST', '/agents/mcp_servers/test', { transport: { type: 'ftp' } })
    expect(bad.body.error.code).toBe('invalid')
  })

  it.skipIf(!botsEnabled)('registry: create, used_by, update keeping masked values, test stores the tools, delete detaches everywhere', async () => {
    const { call } = await start()
    const url = `${await listen(stubMcp())}/mcp`
    expect((await call('PUT', '/agents/vault/secrets/GITHUB_TOKEN', { value: 'fake-token-value' })).status).toBe(200)
    const created = await call('POST', '/agents/mcp_servers', { server_label: 'gh', description: 'GitHub', transport: { type: 'http', server_url: url, headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Other': 'literal-value' } } })
    expect(created.status).toBe(200)
    const entry = created.body
    expect(entry).toMatchObject({ object: 'agent.mcp_server', server_label: 'gh', description: 'GitHub', allowed_tools: null, required: false, tools: null, last_test: null, used_by: [], transport: { headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Other': '***' } } })
    expect(entry.id).toMatch(/^mcps_/u)
    expect((await call('POST', '/agents/mcp_servers', { server_label: 'gh', transport: { type: 'stdio', command: 'echo' } })).status).toBe(409)
    expect((await call('POST', '/agents/mcp_servers', { server_label: 'browser', transport: { type: 'stdio', command: 'echo' } })).status).toBe(400)
    expect((await call('POST', '/agents/mcp_servers', { server_label: 'bad', transport: { type: 'http', server_url: 'nope' } })).status).toBe(400)

    // An agent and a bot use it; an unknown id is refused.
    const agent = (await call('POST', '/agents', { model: 'm', name: 'Helper', description: 'Helps', mcp_servers: [entry.id] })).body
    expect(agent.mcp_servers).toEqual([entry.id])
    expect((await call('POST', '/agents', { model: 'm', name: 'Bad', description: 'x', mcp_servers: ['mcps_nope'] })).status).toBe(400)
    const bot = (await call('POST', '/bots', { name: 'Wren' })).body
    const botUpdated = await call('POST', `/bots/${bot.id}/update`, { mcp_servers: [entry.id] })
    expect(botUpdated.body.mcp_servers).toEqual([entry.id])
    expect((await call('GET', `/agents/mcp_servers/${entry.id}`)).body.used_by).toEqual([{ id: agent.id, name: 'Helper', kind: 'agent' }, { id: bot.id, name: 'Wren', kind: 'bot' }])

    // Updating with the mask keeps the stored secret value; tools are unknown until a test.
    const edited = await call('POST', `/agents/mcp_servers/${entry.id}`, { description: 'GitHub MCP', allowed_tools: ['search'], transport: { type: 'http', server_url: url, headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Other': '***' } } })
    expect(edited.body).toMatchObject({ description: 'GitHub MCP', allowed_tools: ['search'] })
    expect((await call('POST', `/agents/mcp_servers/${entry.id}`, { transport: { type: 'http', server_url: url, headers: { 'X-New': '***' } } })).status).toBe(400)
    expect((await call('GET', `/agents/${agent.id}/tools`)).body.groups.find((group: any) => group.id === 'mcp:gh')).toMatchObject({ known: false, tokens: 0 })

    // The test stores last_test and the tool list, with sizes, and the agent's tool list shows them under mcp:<label> (cut to allowed_tools).
    const tested = await call('POST', `/agents/mcp_servers/${entry.id}/test`, { agent_id: agent.id })
    expect(tested.body).toMatchObject({ ok: true, server: { tools: [{ name: 'read', description: null }, { name: 'search', description: 'Search' }], last_test: { ok: true, tools_count: 2 } } })
    const listed = await call('GET', `/agents/${agent.id}/tools`)
    expect(listed.body.tools.filter((tool: any) => tool.group === 'mcp:gh').map((tool: any) => tool.name)).toEqual(['mcp__gh__search'])
    expect(listed.body.groups.find((group: any) => group.id === 'mcp:gh')).toMatchObject({ server_id: entry.id, known: true })
    const chatOnly = await call('GET', `/agents/${agent.id}/tools?session_overrides=${encodeURIComponent(JSON.stringify({ mcp_servers: [] }))}`)
    expect(chatOnly.body.groups.some((group: any) => group.id === 'mcp:gh')).toBe(false)
    const refused = await call('POST', `/agents/mcp_servers/${entry.id}`, { transport: { type: 'http', server_url: url, headers: { 'X-Api-Key': 'wrong-value' } } })
    expect(refused.body).toMatchObject({ tools: null, last_test: null })
    const failed = await call('POST', `/agents/mcp_servers/${entry.id}/test`)
    expect(failed.body).toMatchObject({ ok: false, error: { code: 'unauthorized' }, server: { last_test: { ok: false, tools_count: 0, error: { code: 'unauthorized' } } } })

    // Deleting removes it from every agent and bot that used it.
    const removed = await call('DELETE', `/agents/mcp_servers/${entry.id}`)
    expect(removed.body).toMatchObject({ id: entry.id, object: 'agent.mcp_server.deleted', deleted: true })
    expect(removed.body.detached_from.map((user: any) => user.id).sort()).toEqual([agent.id, bot.id].sort())
    expect((await call('GET', `/agents/${agent.id}`)).body.mcp_servers).toEqual([])
    expect((await call('GET', `/bots/${bot.id}`)).body.mcp_servers).toEqual([])
    expect((await call('GET', `/agents/mcp_servers/${entry.id}`)).status).toBe(404)
  })
})
