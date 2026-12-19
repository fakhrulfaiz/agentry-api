/**
 * Hand edits of an app: `PUT /v1/agents/sessions/{id}/apps/{app_id}`, the listing, and `show_app` / `read_app`.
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
import { createSessionHistory } from '../src/history/session-history.ts'
import { storedDoc } from '../src/doc-model.ts'
import { DOC_STORED_MAX } from '../src/mount-show-app.ts'
import { mountShowApp, runShowApp, SHOW_APP_HTML_MAX } from '../src/mount-show-app.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { fakeLlm } from './support/fake-model.ts'
import { FakeSessionQuery, logEvent, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const environments = createLocalProvider(join(tmpdir(), 'agentry-app-edits-spec'))
const servers: Server[] = []

const ownerHeader: Authenticator = {
  authenticate: req => Promise.resolve({
    ok: true as const,
    principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'alice')), roles: new Set(['agentry-user' as const]) },
  }),
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })))
})

async function start() {
  const ctx = { llm: fakeLlm(), logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } } as unknown as Context
  const store = new MemoryStore()
  const query = new FakeSessionQuery()
  for (const owner of ['alice', 'bob']) await store.ensureOwner(ownerId(owner))
  const at = new Date()
  await store.sessions.insert({ id: 's1', ownerId: ownerId('alice'), agentId: null, environmentId: null, projectId: null, status: 'idle', lastError: null, model: 'm', reasoningEffort: null, createdAt: at, updatedAt: at, dshSessionId: 's1', body: null })
  let seq = 0
  const show = (callId: string, args: object, result: object, time: number) => {
    query.append('s1', logEvent('tool/call', { callId, name: 'show_app', arguments: JSON.stringify(args) }, ++seq, time))
    query.append('s1', logEvent('tool/result', { message: { source: { kind: 'tool', callId }, content: [{ toolCallId: callId, content: [{ type: 'text', text: JSON.stringify(result) }], isError: false }] } }, ++seq, time))
  }
  show('c1', { title: 'Deck', kind: 'slides', html: '<p>one</p>' }, { app_id: 'app_a', title: 'Deck', kind: 'slides' }, 10_000)
  const api = new AgentsGateway(ctx, ownerHeader, '/v1', store, new SessionRegistry(), testGatewayOptions(environments, query))
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const call = async (owner: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}/v1${path}`, { method, headers: { 'x-owner': owner }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  /** The saved sheet of one app, as the listing gives it. */
  const saved = async (appId: string): Promise<string> => (await call('alice', 'GET', '/agents/sessions/s1/apps')).body.data.find((app: any) => app.app_id === appId).html
  return { call, saved, store, query, show, history: createSessionHistory(query) }
}

describe('app edits', () => {
  it('saves an edit as the newest version and lists it as edited', async () => {
    const t = await start()
    const saved = await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>1 &lt; 2 &amp; <b>x</b></p>', base_updated_at: 10 })
    expect(saved).toMatchObject({ status: 200, body: { app_id: 'app_a', kind: 'slides', edited: true, versions: 2, html: '<p>1 &lt; 2 &amp; <b>x</b></p>' } })
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data).toEqual([saved.body])
  })

  it('answers 409 app_changed when the agent showed the app again meanwhile, and keeps nothing', async () => {
    const t = await start()
    t.show('c2', { title: 'Deck 2', app_id: 'app_a', html: '<p>two</p>' }, { app_id: 'app_a', title: 'Deck 2', kind: 'slides' }, 20_000)
    const stale = await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>mine</p>', base_updated_at: 10 })
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'app_changed' } } })
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data[0]).toMatchObject({ html: '<p>two</p>', edited: false, updated_at: 20 })
    // A second save on top of the first one needs the first one's updated_at.
    expect((await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>mine</p>', base_updated_at: 20 })).status).toBe(200)
  })

  it('is 404 for another owner, an unknown app and a missing session, 413 when too large', async () => {
    const t = await start()
    const put = (owner: string, session: string, app: string, html = '<p>x</p>') => t.call(owner, 'PUT', `/agents/sessions/${session}/apps/${app}`, { html, base_updated_at: 10 })
    expect((await put('bob', 's1', 'app_a')).status).toBe(404)
    expect(await put('alice', 's1', 'app_nope')).toMatchObject({ status: 404, body: { error: { code: 'app_not_found' } } })
    expect((await put('alice', 'nope', 'app_a')).status).toBe(404)
    expect(await put('alice', 's1', 'app_a', 'a'.repeat(SHOW_APP_HTML_MAX + 1))).toMatchObject({ status: 413, body: { error: { code: 'app_too_large' } } })
  })
})

describe('apps made by hand (POST) and edit_app', () => {
  it('creates a doc that lists as edited, saves, and answers the errors', async () => {
    const t = await start()
    const made = await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: ' Notes ', kind: 'doc', html: '<p></p>' })
    expect(made).toMatchObject({ status: 200, body: { title: 'Notes', kind: 'doc' } })
    expect(made.body.app_id).toMatch(/^app_[0-9a-f]{12}$/u)
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data.map((app: any) => app.app_id)).toEqual(['app_a', made.body.app_id])
    expect(list.body.data[1]).toMatchObject({ kind: 'doc', edited: true, html: storedDoc('<p></p>'), updated_at: made.body.updated_at, versions: 1 })
    const saved = await t.call('alice', 'PUT', `/agents/sessions/s1/apps/${String(made.body.app_id)}`, { html: '<p>hi</p>', base_updated_at: made.body.updated_at })
    expect(saved).toMatchObject({ status: 200, body: { kind: 'doc', html: storedDoc('<p>hi</p>'), edited: true } })
    expect((await t.call('alice', 'PUT', `/agents/sessions/s1/apps/${String(made.body.app_id)}`, { html: '<p>x</p>', base_updated_at: made.body.updated_at - 5 })).status).toBe(409)
    const post = (owner: string, session: string, body: object) => t.call(owner, 'POST', `/agents/sessions/${session}/apps`, body)
    expect((await post('alice', 's1', { title: '', kind: 'doc' })).status).toBe(400)
    expect((await post('alice', 's1', { title: 'x', kind: 'chart' })).status).toBe(400)
    expect((await post('alice', 's1', { title: 'x'.repeat(121), kind: 'doc' })).status).toBe(400)
    expect((await post('bob', 's1', { title: 'x', kind: 'doc' })).status).toBe(404)
    expect((await post('alice', 'nope', { title: 'x', kind: 'doc' })).status).toBe(404)
    expect(await post('alice', 's1', { title: 'x', kind: 'doc', html: 'a'.repeat(DOC_STORED_MAX + 1) })).toMatchObject({ status: 413, body: { error: { code: 'app_too_large' } } })
  })

  function tools(t: Awaited<ReturnType<typeof start>>) {
    const registered = new Map<string, (args: unknown) => Promise<any>>()
    mountShowApp({ tools: { register: (d: { name: string; execute: (a: unknown) => Promise<unknown> }) => { registered.set(d.name, d.execute) } } } as unknown as Context, {
      store: t.store, owner: ownerId('alice'), sessionId: 's1', apps: id => t.history.apps(id),
    })
    return { show: registered.get('show_app')!, read: registered.get('read_app')!, edit: registered.get('edit_app')!, editDoc: registered.get('edit_doc')! }
  }

  it('edit_app replaces text, refuses a missing or repeated find, and guards an unread hand edit', async () => {
    const t = await start()
    const { read, edit, editDoc, show } = tools(t)
    expect(await edit({ app_id: 'app_a', find: 'one', replace: 'uno' })).toEqual({ app_id: 'app_a', title: 'Deck', kind: 'slides', html: '<p>uno</p>' })
    await expect(edit({ app_id: 'app_a', find: 'zzz', replace: 'x' })).rejects.toThrow(/not found/u)
    await expect(edit({ app_id: 'nope', find: 'a', replace: 'b' })).rejects.toThrow(/No app/u)
    // The person made a doc by hand with a repeated word.
    const made = (await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'Doc', kind: 'doc', html: '<p>a b a</p>' })).body
    await expect(edit({ app_id: made.app_id, find: 'a', replace: 'c' })).rejects.toThrow(/change it with edit_doc/u)
    const ops = [{ op: 'replace', from: 1, markdown: 'c b c' }]
    await expect(editDoc({ app_id: made.app_id, ops })).rejects.toThrow(/Call read_app first/u)
    expect((await read({ app_id: made.app_id })).blocks).toBe('[1] a b a')
    expect(await editDoc({ app_id: made.app_id, ops })).toMatchObject({ kind: 'doc', saved: true, blocks: '[1] c b c' })
    // show_app on a hand-made app keeps its kind.
    expect(await show({ title: 'Doc', app_id: made.app_id, html: '<p>new</p>' })).toMatchObject({ kind: 'doc' })
  })

  it('the log counts an edit_app result as a new version of the app', async () => {
    const t = await start()
    t.query.append('s1', logEvent('tool/call', { callId: 'e1', name: 'edit_app', arguments: JSON.stringify({ app_id: 'app_a', find: 'one', replace: 'two' }) }, 90, 30_000))
    t.query.append('s1', logEvent('tool/result', { message: { source: { kind: 'tool', callId: 'e1' }, content: [{ toolCallId: 'e1', content: [{ type: 'text', text: JSON.stringify({ app_id: 'app_a', title: 'Deck', kind: 'slides', html: '<p>two</p>' }) }], isError: false }] } }, 91, 30_000))
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data[0]).toMatchObject({ html: '<p>two</p>', versions: 2, updated_at: 30, edited: false })
  })
})

describe('the per-turn canvas note', () => {
  it('lists the chat\'s canvas items, asking for a read only while a hand edit is unread', async () => {
    const t = await start()
    let text: () => string = () => ''
    let order = 0
    const ctx = {
      tools: { register: () => {} },
      get: () => ({}),
      systemPrompt: { context: (c: { text: () => string; order: number }) => { text = c.text; order = c.order } },
    } as unknown as Context
    mountShowApp(ctx, { store: t.store, owner: ownerId('alice'), sessionId: 's1', apps: id => t.history.apps(id) })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(text()).toBe('')
    expect(order).toBeGreaterThan(0)
    const made = (await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'Plan', kind: 'doc', html: '<p>x</p>' })).body
    expect(text().split('\n')[1]).toBe(`- "Plan" (app_id ${String(made.app_id)}, kind doc, edited by hand: call read_app first)`)
    expect(text()).toContain('never draft in files or the shell')
    const blank = (await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'Empty', kind: 'doc', html: '<p></p>' })).body
    expect(text()).toContain(`- "Empty" (app_id ${String(blank.app_id)}, kind doc, blank: write it now)`)
    // Once the agent rewrites it, the note goes and a rewrite lists as the newest version.
    const registered = new Map<string, (args: unknown) => Promise<any>>()
    const full = { ...(ctx as object), tools: { register: (d: { name: string; execute: (a: unknown) => Promise<unknown> }) => { registered.set(d.name, d.execute) } } } as unknown as Context
    mountShowApp(full, { store: t.store, owner: ownerId('alice'), sessionId: 's1', apps: id => t.history.apps(id) })
    await registered.get('read_app')!({ app_id: made.app_id })
    const shown = await registered.get('show_app')!({ title: 'Plan', app_id: made.app_id, html: '<h1>Proposal</h1>' })
    expect(shown).toMatchObject({ app_id: made.app_id, kind: 'doc' })
    t.show('c9', { title: 'Plan', app_id: made.app_id, html: '# Proposal' }, shown, Date.now() + 1000)
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data.find((app: any) => app.app_id === made.app_id)).toMatchObject({ kind: 'doc', html: storedDoc('# Proposal'), edited: false })
  })
})

describe('show_app and read_app after an edit', () => {
  function tools(t: Awaited<ReturnType<typeof start>>) {
    const registered = new Map<string, (args: unknown) => Promise<any>>()
    mountShowApp({ tools: { register: (d: { name: string; execute: (a: unknown) => Promise<unknown> }) => { registered.set(d.name, d.execute) } } } as unknown as Context, {
      store: t.store, owner: ownerId('alice'), sessionId: 's1', apps: id => t.history.apps(id),
    })
    return { show: registered.get('show_app')!, read: registered.get('read_app')! }
  }

  it('refuses to replace an app with an unread edit, naming read_app, then allows it once read', async () => {
    const t = await start()
    await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>edited</p>', base_updated_at: 10 })
    const { show, read } = tools(t)
    await expect(show({ title: 'Deck', app_id: 'app_a', html: '<p>new</p>' })).rejects.toThrow(/Call read_app first/u)
    expect(await read({ app_id: 'app_a' })).toEqual({ app_id: 'app_a', title: 'Deck', kind: 'slides', html: '<p>edited</p>' })
    expect(await show({ title: 'Deck', app_id: 'app_a', html: '<p>new</p>' })).toMatchObject({ app_id: 'app_a', kind: 'slides' })
    // A new app, and an app nobody edited, never need a read.
    expect(await show({ title: 'Other', html: '<p/>' })).toMatchObject({ title: 'Other' })
  })

  it('does not ask again once the agent has shown a version after the edit', async () => {
    const t = await start()
    await t.call('alice', 'PUT', '/agents/sessions/s1/apps/app_a', { html: '<p>edited</p>', base_updated_at: 10 })
    t.show('c2', { title: 'Deck', app_id: 'app_a', html: '<p>built on it</p>' }, { app_id: 'app_a', title: 'Deck', kind: 'slides' }, Date.now() + 5000)
    expect(await tools(t).show({ title: 'Deck', app_id: 'app_a', html: '<p>again</p>' })).toMatchObject({ app_id: 'app_a' })
  })
})

describe('sheets', () => {
  const book = (cells: object) => JSON.stringify({ sheets: [{ name: 'Sheet1', cells }, { name: 'Two', cells: {} }] })
  const mount = (t: Awaited<ReturnType<typeof start>>) => {
    const registered = new Map<string, (args: unknown) => Promise<any>>()
    mountShowApp({ tools: { register: (d: { name: string; execute: (a: unknown) => Promise<unknown> }) => { registered.set(d.name, d.execute) } } } as unknown as Context, {
      store: t.store, owner: ownerId('alice'), sessionId: 's1', apps: id => t.history.apps(id),
    })
    return registered
  }

  it('show_app checks a sheet as a JSON workbook and says what is wrong', () => {
    const run = (html: string) => runShowApp({ title: 'S', kind: 'sheet', html })
    expect(run(book({ A1: 'Item', B2: 3.5, B3: '=SUM(B2:B2)', C1: true }))).toMatchObject({ kind: 'sheet' })
    expect(() => run('not json')).toThrow(/JSON workbook/u)
    expect(() => run('[]')).toThrow(/"sheets" list/u)
    expect(() => run('{"sheets":[]}')).toThrow(/1 to 5 sheets/u)
    expect(() => run(book({ A0: 1 }))).toThrow(/"A0" is not an A1 cell/u)
    expect(() => run(book({ AZ2001: 1 }))).toThrow(/rows 1-2000/u)
    expect(() => run(book({ BA1: 1 }))).toThrow(/columns A-AZ/u)
    expect(() => run(book({ A1: null }))).toThrow(/Cell A1: the value must be a text/u)
    expect(() => run(book({ A1: { x: 1 } }))).toThrow(/Cell A1/u)
    expect(() => run(JSON.stringify({ sheets: [{ name: 'A', cells: {} }, { name: 'a', cells: {} }] }))).toThrow(/names must differ/u)
    expect(() => run(JSON.stringify({ sheets: [{ name: 'A/B', cells: {} }] }))).toThrow(/name must be/u)
    expect(() => run(JSON.stringify({ sheets: Array.from({ length: 6 }, (_, i) => ({ name: `S${String(i)}`, cells: {} })) }))).toThrow(/1 to 5 sheets/u)
    expect(() => run(JSON.stringify({ sheets: [{ name: 'A', cells: {}, bold: ['A1:Z'] }] }))).toThrow(/bold range/u)
    expect(() => run(JSON.stringify({ sheets: [{ name: 'A', cells: {}, frozenRows: 1.5 }] }))).toThrow(/frozenRows/u)
    expect(() => run(JSON.stringify({ sheets: [{ name: 'A', cells: {}, colWidths: { A: 0 } }] }))).toThrow(/colWidths/u)
    expect(run(JSON.stringify({ sheets: [{ name: 'A', cells: {}, bold: ['A1:B1', 'C3'], frozenRows: 1, colWidths: { A: 160 } }] }))).toMatchObject({ kind: 'sheet' })
  })

  it('POST makes a blank sheet, PUT validates, publish is refused', async () => {
    const t = await start()
    const made = await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'Untitled spreadsheet', kind: 'sheet' })
    expect(made.status).toBe(200)
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data[1]).toMatchObject({ kind: 'sheet', html: '{"sheets":[{"name":"Sheet1","cells":{}}]}', edited: true })
    expect(await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'x', kind: 'sheet', html: 'nope' })).toMatchObject({ status: 400, body: { error: { code: 'invalid_sheet' } } })
    const bad = await t.call('alice', 'PUT', `/agents/sessions/s1/apps/${String(made.body.app_id)}`, { html: '<p>x</p>', base_updated_at: made.body.updated_at })
    expect(bad).toMatchObject({ status: 400, body: { error: { code: 'invalid_sheet' } } })
    const ok = await t.call('alice', 'PUT', `/agents/sessions/s1/apps/${String(made.body.app_id)}`, { html: book({ A1: 1 }), base_updated_at: made.body.updated_at })
    expect(ok.status).toBe(200)
    const published = await t.call('alice', 'POST', `/agents/sessions/s1/apps/${String(made.body.app_id)}/publish`, { html: book({ A1: 1 }) })
    expect(published).toMatchObject({ status: 400, body: { error: { code: 'kind_not_publishable' } } })
  })

  it('edit_cells sets, clears and reports errors; the result does not carry the sheet', async () => {
    const t = await start()
    const made = (await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'Budget', kind: 'sheet' })).body
    const tools = mount(t)
    const cells = tools.get('edit_cells')!
    // A sheet with the person's cells in it is read before it is changed; a blank one is written at once.
    const typed = (await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'Typed', kind: 'sheet', html: '{"sheets":[{"name":"Sheet1","cells":{"A1":"mine"}}]}' })).body
    await expect(cells({ app_id: typed.app_id, cells: { A1: 'x' } })).rejects.toThrow(/Call read_app first/u)
    const first = await cells({ app_id: made.app_id, cells: { A1: 'Item', B1: 3.5, B2: '=B1*2', C1: false } })
    expect(first).toEqual({ app_id: made.app_id, title: 'Budget', kind: 'sheet', saved: true })
    const written = '{"sheets":[{"name":"Sheet1","cells":{"A1":"Item","B1":3.5,"B2":"=B1*2","C1":false}}]}'
    t.query.append('s1', logEvent('tool/call', { callId: 'k1', name: 'edit_cells', arguments: JSON.stringify({ app_id: made.app_id, cells: {} }) }, 200, Date.now() + 1000))
    t.query.append('s1', logEvent('tool/result', { message: { source: { kind: 'tool', callId: 'k1' }, content: [{ toolCallId: 'k1', content: [{ type: 'text', text: JSON.stringify(first) }], isError: false }] } }, 201, Date.now() + 1000))
    const list = await t.call('alice', 'GET', '/agents/sessions/s1/apps')
    expect(list.body.data.find((app: any) => app.app_id === made.app_id)).toMatchObject({ kind: 'sheet', versions: 1, edited: true, html: written })
    await expect(cells({ app_id: made.app_id, sheet: 'Nope', cells: { A1: 1 } })).rejects.toThrow(/No sheet "Nope" in this app \(sheets: Sheet1\)/u)
    await expect(cells({ app_id: made.app_id, cells: { ZZ9: 1 } })).rejects.toThrow(/"ZZ9" is not an A1 cell/u)
    await expect(cells({ app_id: made.app_id, cells: { A1: [1] } })).rejects.toThrow(/Cell A1: the value must be a text/u)
    await expect(cells({ app_id: made.app_id, cells: {} })).rejects.toThrow(/cells must be an object/u)
    await expect(cells({ app_id: 'app_a', cells: { A1: 1 } })).rejects.toThrow(/is not a sheet/u)
    await expect(cells({ app_id: 'nope', cells: { A1: 1 } })).rejects.toThrow(/No app/u)
    await expect(cells({ cells: { A1: 1 } })).rejects.toThrow(/app_id is required/u)
    await expect(cells({ app_id: made.app_id, cells: { A1: 'x'.repeat(SHOW_APP_HTML_MAX) } })).rejects.toThrow(/too long|too large/u)
    // The hand-made sheet's later edit_app result must stay a valid workbook.
    await cells({ app_id: made.app_id, cells: { A1: null, C1: null } })
    expect(JSON.parse(await t.saved(made.app_id)).sheets[0].cells).toEqual({ B1: 3.5, B2: '=B1*2' })
  })

  it('validates charts on a sheet and says what is wrong', () => {
    const run = (charts: unknown) => runShowApp({ title: 'S', kind: 'sheet', html: JSON.stringify({ sheets: [{ name: 'A', cells: {}, charts }] }) })
    const ok = { type: 'bar', title: 'Spending', range: 'A1:C6' }
    expect(run([ok, { ...ok, type: 'pie' }])).toMatchObject({ kind: 'sheet' })
    expect(() => run('x')).toThrow(/charts must be a list/u)
    expect(() => run(Array.from({ length: 7 }, () => ok))).toThrow(/at most 6 charts/u)
    expect(() => run([1])).toThrow(/charts\[0\] must be an object/u)
    expect(() => run([{ ...ok, color: 'red' }])).toThrow(/unknown field "color"/u)
    expect(() => run([{ ...ok, type: 'scatter' }])).toThrow(/type must be one of bar, line, area, pie/u)
    expect(() => run([{ ...ok, title: '' }])).toThrow(/title must be 1-80/u)
    expect(() => run([{ ...ok, title: 'x'.repeat(81) }])).toThrow(/title must be 1-80/u)
    expect(() => run([{ ...ok, range: 'A1' }])).toThrow(/range must be a range such as A1:C6/u)
    expect(() => run([{ ...ok, range: 'A1:AZ2001' }])).toThrow(/range must be a range/u)
    expect(() => run([{ ...ok, range: 'C6:A1' }])).toThrow(/at least 2 rows and 2 columns/u)
    expect(() => run([{ ...ok, range: 'A1:A6' }])).toThrow(/at least 2 rows and 2 columns/u)
  })

  it('edit_cells replaces charts, with or without cells', async () => {
    const t = await start()
    const made = (await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'Budget', kind: 'sheet' })).body
    const tools = mount(t)
    const cells = tools.get('edit_cells')!
    await tools.get('read_app')!({ app_id: made.app_id })
    const chart = { type: 'line', title: 'Trend', range: 'A1:B3' }
    const sheet = async () => JSON.parse(await t.saved(made.app_id)).sheets[0]
    await cells({ app_id: made.app_id, cells: { A1: 'Day', B1: 'Sales', A2: 'Mon', B2: 3 }, charts: [chart] })
    expect(await sheet()).toEqual({ name: 'Sheet1', cells: { A1: 'Day', B1: 'Sales', A2: 'Mon', B2: 3 }, charts: [chart] })
    await cells({ app_id: made.app_id, charts: [chart, { ...chart, type: 'area' }] })
    expect((await sheet()).charts).toHaveLength(2)
    await cells({ app_id: made.app_id, cells: {}, charts: [] })
    expect(await sheet()).not.toHaveProperty('charts')
    await expect(cells({ app_id: made.app_id })).rejects.toThrow(/cells or charts is required/u)
    await expect(cells({ app_id: made.app_id, charts: [{ ...chart, range: 'B2' }] })).rejects.toThrow(/Sheet "Sheet1": charts\[0\]: range must be a range/u)
    await expect(cells({ app_id: made.app_id, charts: 'x' })).rejects.toThrow(/charts must be a list/u)
  })

  it('the per-turn note points to edit_cells when a sheet is waiting', async () => {
    const t = await start()
    let text: () => string = () => ''
    const ctx = { tools: { register: () => {} }, get: () => ({}), systemPrompt: { context: (c: { text: () => string }) => { text = c.text } } } as unknown as Context
    mountShowApp(ctx, { store: t.store, owner: ownerId('alice'), sessionId: 's1', apps: id => t.history.apps(id) })
    await t.call('alice', 'POST', '/agents/sessions/s1/apps', { title: 'Budget', kind: 'sheet' })
    expect(text()).toContain('kind sheet, blank: write it now)')
    expect(text()).toContain('For a sheet, change cells with edit_cells.')
  })
})
