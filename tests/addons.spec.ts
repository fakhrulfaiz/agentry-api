/** Add-ons through the API: adding one, its chat servers, and its workflow steps with files. */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { DEFAULT_ALLOWED_MEDIA_TYPES } from '../src/files/config.ts'
import { createFilesystemFileStore } from '../src/files/file-store.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { serversForMount } from '../src/mcp-servers.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('alice')
const PDF = Buffer.from('%PDF-1.4\nan invoice\n%%EOF')
const servers: Server[] = []
let dir: string
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'agentry-addons-')) })
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

async function listen(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

/** An add-on whose Extract answers as a job first, and an MCP server with one tool. */
async function fakeAddon() {
  const seen: Array<{ path: string; body: any }> = []
  const state = { key: 'good', asked: 0, holds: false }
  const address = await listen(createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => { raw += chunk.toString() })
    req.on('end', () => {
      const answer = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
      if (req.headers.authorization !== `Bearer ${state.key}`) { answer({ error: 'no' }, 401); return }
      const body = raw === '' ? undefined : JSON.parse(raw)
      seen.push({ path: req.url!, body })
      if (req.url === '/api/addon') {
        answer({
          contract: 1, id: 'papers', name: 'Papers', version: '1.0', description: 'Reads papers', open: '/', servers: [{ label: 'papers', title: 'Read papers', path: '/mcp' }],
          nodes: [
            { name: 'extract', title: 'Extract', fields: [{ name: 'app', label: 'App', type: 'choice', choices: [{ value: 'invoice', label: 'Invoice' }], required: true }, { name: 'file', label: 'File', type: 'file', required: true }, { name: 'odd', label: 'Odd', type: 'magic' }], outputs: [{ name: 'total', type: 'number' }], ways: [{ name: 'ready', title: 'Ready' }, { name: 'needs_review', title: 'Needs review' }] },
            { name: '../escape', title: 'Bad', fields: [] },
          ],
        })
      } else if (req.url === '/api/addon/nodes/extract') answer({ status: 'working', job: 'j1' })
      else if (req.method === 'DELETE' && req.url!.startsWith('/api/addon/requests/')) answer({ status: 'stopped' })
      else if (req.url!.startsWith('/api/addon/jobs/j1')) answer(state.holds ? { status: 'working', job: 'j1' } : { status: 'done', way: 'needs_review', output: { total: 12 } })
      else if (req.url === '/mcp') {
        if (body.id === undefined) { res.writeHead(202).end(); return }
        const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'p', version: '1' } } : { content: [{ type: 'text', text: `found ${String(body.params.arguments.q)}` }] }
        answer({ jsonrpc: '2.0', id: body.id, result })
      } else answer({ error: 'nothing here' }, 404)
    })
  }))
  return { address, seen, state }
}

async function start() {
  const ctx = { llm: fakeLlm(), agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }, logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const auth: Authenticator = { authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) } }) }
  const store = new MemoryStore()
  const root = mkdtempSync(join(dir, 'run-'))
  const api = new AgentsGateway(ctx, auth, '/v1', store, new SessionRegistry(), {
    ...testGatewayOptions(createLocalProvider(join(root, 'work')), new FakeSessionQuery()), workspacesRoot: join(root, 'work'), secretsKey: 'k'.repeat(48),
    files: { staging: createFilesystemFileStore(join(root, 'staging')), limits: { maxFileBytes: 1_000_000, maxFilesPerMessage: 10, maxMessageBytes: 5_000_000, maxStagedBytesPerOwner: 5_000_000, allowedMediaTypes: [...DEFAULT_ALLOWED_MEDIA_TYPES] } },
  })
  const origin = await listen(createServer((req, res) => { void api.handle(req, res) }))
  const send = async (method: string, path: string, init: RequestInit, owner = 'alice') => {
    const res = await fetch(`${origin}/v1${path}`, { method, ...init, headers: { 'x-owner': owner, ...init.headers as Record<string, string> } })
    return { status: res.status, body: await res.json() as any }
  }
  const call = (method: string, path: string, body?: unknown, owner?: string) => send(method, path, body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, owner)
  const upload = async () => {
    const form = new FormData()
    form.append('file', new Blob([PDF], { type: 'application/pdf' }), 'invoice.pdf')
    return (await send('POST', '/agents/files', { body: form })).body.id as string
  }
  const settled = async (id: string, run: string) => {
    let found: any
    await vi.waitFor(async () => { found = (await call('GET', `/agents/workflows/${id}/runs/${run}`)).body; expect(['done', 'failed', 'stopped']).toContain(found.run.status) }, { timeout: 5000 })
    return found
  }
  return { store, origin, call, upload, settled }
}

const node = (id: string, kind: string, fields: Record<string, unknown> = {}) => ({ id, kind, at: { x: 0, y: 0 }, fields: { stepName: id, ...fields } })
const edge = (from: string, to: string, branch?: string) => ({ id: `${from}-${to}`, from, to, type: 'text', ...(branch === undefined ? {} : { branch }) })

describe('add-ons', () => {
  it('adds one with its chat server, hides the key, and leaves out what it does not understand', async () => {
    const { call, store } = await start()
    const { address } = await fakeAddon()
    expect((await call('POST', '/agents/addons', { address, key: 'wrong' })).body.error.message).toBe('The add-on refused the key')
    expect((await call('POST', '/agents/addons', { address: 'ftp://x', key: 'good' })).status).toBe(400)
    const added = await call('POST', '/agents/addons', { address: `${address}/`, key: 'good' })
    expect(added.body).toMatchObject({ object: 'agent.addon', address, enabled: true, open_url: `${address}/`, manifest: { name: 'Papers' }, last_check: { ok: true } })
    expect(JSON.stringify(added.body)).not.toContain('good')
    expect(added.body.manifest.nodes.map((one: any) => [one.name, one.fields.map((field: any) => field.name)])).toEqual([['extract', ['app', 'file']]])
    expect((await call('POST', '/agents/addons', { address, key: 'good' })).status).toBe(400)
    const [server] = (await call('GET', '/agents/mcp_servers')).body.data
    expect(server).toMatchObject({ server_label: 'papers', addon_id: added.body.id, transport: { server_url: `${address}/mcp`, headers: { Authorization: '***' } } })
    expect((await call('GET', '/agents/addons', undefined, 'bob')).body.data).toEqual([])
    expect((await call('POST', `/agents/addons/${added.body.id}`, { enabled: false }, 'bob')).status).toBe(404)

    // Off: agents keep the server in their list, and no chat mounts it.
    const agent = (await call('POST', '/agents', { model: 'm', name: 'Helper', mcp_servers: [server.id] })).body
    await call('POST', `/agents/addons/${added.body.id}`, { enabled: false })
    expect(await serversForMount(store, A, [server.id])).toEqual({ records: [], missing: [] })
    await call('POST', `/agents/addons/${added.body.id}`, { enabled: true })
    expect((await serversForMount(store, A, [server.id])).records).toHaveLength(1)
    expect((await call('DELETE', `/agents/addons/${added.body.id}`)).body.deleted).toBe(true)
    expect((await call('GET', '/agents/mcp_servers')).body.data).toEqual([])
    expect((await call('GET', `/agents/${agent.id}`)).body.mcp_servers ?? []).toEqual([])
  })

  it('keeps what it said last when it is away, and takes a new key only when that works', async () => {
    const { call } = await start()
    const { address, state } = await fakeAddon()
    const { id } = (await call('POST', '/agents/addons', { address, key: 'good' })).body
    state.key = 'newer'
    expect((await call('POST', `/agents/addons/${id}/check`)).body).toMatchObject({ manifest: { name: 'Papers' }, last_check: { ok: false, error: 'The add-on refused the key' } })
    expect((await call('POST', `/agents/addons/${id}`, { key: 'bad' })).status).toBe(400)
    expect((await call('POST', `/agents/addons/${id}`, { key: 'newer' })).body.last_check.ok).toBe(true)
  })

  it('runs its step with an uploaded file, waits for the job, and goes the way it says', async () => {
    const { call, upload, settled } = await start()
    const addon = await fakeAddon()
    const added = (await call('POST', '/agents/addons', { address: addon.address, key: 'good' })).body
    const graph = {
      nodes: [node('Start', 'trigger', { triggerType: 'manual' }), node('Read', 'addon', { addon: added.id, node: 'extract', 'with.app': 'invoice', 'with.file': '{{input.files.0}}' }), node('Good', 'set', { values: 'a: 1' }), node('Look', 'set', { values: 'total: {{Read.total}}' })],
      edges: [edge('Start', 'Read'), edge('Read', 'Good', 'ready'), edge('Read', 'Look', 'needs_review')],
    }
    const flow = (await call('POST', '/agents/workflows', { title: 'Invoices', graph })).body
    expect(flow.graph.nodes[1].fields.ways).toBe('ready: Ready\nneeds_review: Needs review')
    const run = (await call('POST', `/agents/workflows/${flow.id}/runs`, { requestId: 'r1', files: [await upload()] })).body
    const { steps } = await settled(flow.id, run.id)
    const by = Object.fromEntries(steps.map((step: any) => [step.node_id, step]))
    expect(by.Look).toMatchObject({ status: 'done', output: '{"total":12}' })
    expect(by.Good.status).toBe('skipped')
    expect(addon.seen.find(one => one.path === '/api/addon/nodes/extract')!.body).toEqual({ request_id: by.Read.id, fields: { app: 'invoice', file: { name: 'invoice.pdf', media_type: 'application/pdf', data: PDF.toString('base64') } } })
    // The file is still there for a second try, but not for somebody else's workflow.
    expect(JSON.parse(by.Start.output).files[0]).toMatchObject({ name: 'invoice.pdf', bytes: PDF.length })

    const none = (await call('POST', `/agents/workflows/${flow.id}/runs`, { requestId: 'r2' })).body
    expect((await settled(flow.id, none.id)).run.error).toBe('File: there is no file')
    await call('POST', `/agents/addons/${added.id}`, { enabled: false })
    const off = (await call('POST', `/agents/workflows/${flow.id}/runs`, { requestId: 'r3', files: [await upload()] })).body
    expect((await settled(flow.id, off.id)).run.error).toContain('Papers is switched off')
  })

  it('stops the work at the add-on when the person stops the workflow', async () => {
    const { call, upload, settled } = await start()
    const addon = await fakeAddon()
    addon.state.holds = true
    const added = (await call('POST', '/agents/addons', { address: addon.address, key: 'good' })).body
    const graph = {
      nodes: [node('Start', 'trigger', { triggerType: 'manual' }), node('Read', 'addon', { addon: added.id, node: 'extract', 'with.app': 'invoice', 'with.file': '{{input.files.0}}' })],
      edges: [edge('Start', 'Read')],
    }
    const flow = (await call('POST', '/agents/workflows', { title: 'Invoices', graph })).body
    const run = (await call('POST', `/agents/workflows/${flow.id}/runs`, { requestId: 'r1', files: [await upload()] })).body
    await vi.waitFor(() => { expect(addon.seen.some(one => one.path.startsWith('/api/addon/jobs/'))).toBe(true) }, 5000)
    await call('POST', `/agents/workflows/${flow.id}/runs/${run.id}/cancel`)
    const { steps } = await settled(flow.id, run.id)
    const read = steps.find((step: any) => step.node_id === 'Read')
    expect(read.status).toBe('stopped')
    await vi.waitFor(() => { expect(addon.seen.filter(one => one.path === `/api/addon/requests/${read.id}`)).toHaveLength(1) }, 5000)
  })

  it('goes every way an item went, for a list of files', async () => {
    const { call, upload, settled } = await start()
    const added = (await call('POST', '/agents/addons', { address: (await fakeAddon()).address, key: 'good' })).body
    const flow = (await call('POST', '/agents/workflows', { title: 'Many', graph: {
      nodes: [node('Start', 'trigger', { triggerType: 'manual' }), node('Read', 'addon', { addon: added.id, node: 'extract', each: '{{input.files}}', 'with.app': 'invoice', 'with.file': '{{item}}' }), node('Look', 'set', { values: 'first: {{Read.0.total}}' })],
      edges: [edge('Start', 'Read'), edge('Read', 'Look', 'needs_review')],
    } })).body
    const run = (await call('POST', `/agents/workflows/${flow.id}/runs`, { requestId: 'r1', files: [await upload(), await upload()] })).body
    const { steps } = await settled(flow.id, run.id)
    expect(steps.find((step: any) => step.node_id === 'Look').output).toBe('{"first":12}')
  })

  it('takes a file over a webhook, and runs a tool of a connected server', async () => {
    const { call, origin, settled } = await start()
    const added = (await call('POST', '/agents/addons', { address: (await fakeAddon()).address, key: 'good' })).body
    const flow = (await call('POST', '/agents/workflows', { title: 'Hook', graph: {
      nodes: [node('Hook', 'trigger', { triggerType: 'webhook' }), node('Ask', 'tool', { server: added.servers.papers, tool: 'search', args: '{"q":"{{input.files.0.name}}"}' })],
      edges: [edge('Hook', 'Ask')],
    } })).body
    const [{ hook_url: url }] = (await call('GET', `/agents/workflows/${flow.id}`)).body.triggers
    const post = async (init: RequestInit) => { const res = await fetch(String(url).replace(/^http:\/\/[^/]+/u, origin), { method: 'POST', ...init }); return { status: res.status, body: await res.json() as any } }
    const sent = await post({ body: PDF, headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="march.pdf"' } })
    expect((await settled(flow.id, sent.body.run_id)).steps.at(-1)).toMatchObject({ status: 'done', output: 'found march.pdf' })
    const form = new FormData()
    form.append('file', new Blob([PDF], { type: 'application/pdf' }), 'april.pdf')
    form.append('from', 'shop')
    const { steps } = await settled(flow.id, (await post({ body: form })).body.run_id)
    expect(JSON.parse(steps[0].output)).toMatchObject({ files: [{ name: 'april.pdf' }], fields: { from: 'shop' } })
    expect((await post({ body: Buffer.from([0, 1, 2]), headers: { 'content-type': 'application/octet-stream' } })).status).toBe(415)
  })
})
