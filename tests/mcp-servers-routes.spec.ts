/** `POST/DELETE /v1/agents/{id}/mcp_servers` and `POST /v1/agents/mcp_servers/test`. */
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

async function start() {
  const ctx = { llm: fakeLlm(), agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }, logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const api = new AgentsGateway(ctx, auth, '/v1', new MemoryStore(), new SessionRegistry(), { ...testGatewayOptions(environments, new FakeSessionQuery()), secretsKey: 'k'.repeat(48) })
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
  it('adds and removes a server, keeping vault references readable and literals masked', async () => {
    const { call } = await start()
    const agent = (await call('POST', '/agents', { model: 'm', name: 'Helper', description: 'Helps' })).body
    const add = await call('POST', `/agents/${agent.id}/mcp_servers`, { server_label: 'gh', transport: { type: 'http', server_url: 'https://example.com/mcp', headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Other': 'literal-value' } }, allowed_tools: ['search'] })
    expect(add.status).toBe(200)
    expect(add.body.tools[0]).toMatchObject({ type: 'mcp', server_label: 'gh', allowed_tools: ['search'], transport: { headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}', 'X-Other': '***' } } })
    expect((await call('POST', `/agents/${agent.id}/mcp_servers`, { server_label: 'gh', transport: { type: 'stdio', command: 'echo' } })).status).toBe(400)
    expect((await call('POST', `/agents/${agent.id}/mcp_servers`, { server_label: 'bad', transport: { type: 'http', server_url: 'nope' } })).status).toBe(400)
    expect((await call('POST', '/agents/agentry/mcp_servers', { server_label: 'x', transport: { type: 'stdio', command: 'echo' } })).status).toBe(400)
    expect((await call('DELETE', `/agents/${agent.id}/mcp_servers/nope`)).status).toBe(404)
    const removed = await call('DELETE', `/agents/${agent.id}/mcp_servers/gh`)
    expect(removed.status).toBe(200)
    expect(removed.body.tools).toEqual([])
  })

  it('tests a server: tools listed with a vault reference, and a 401 names the header to fix', async () => {
    const { call } = await start()
    const url = `${await listen(stubMcp())}/mcp`
    expect((await call('PUT', '/agents/vault/secrets/GITHUB_TOKEN', { value: 'fake-token-value' })).status).toBe(200)
    const ok = await call('POST', '/agents/mcp_servers/test', { transport: { type: 'http', server_url: url, headers: { Authorization: 'Bearer {{vault.GITHUB_TOKEN}}' } } })
    expect(ok.body).toEqual({ ok: true, tools: [{ name: 'search', description: 'Search' }, { name: 'read' }] })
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
})
