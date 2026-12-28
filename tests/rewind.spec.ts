/**
 * Rewinding a chat on DSH's real agent loop, Session log and surface, through the Agents API routes: only the model is
 * scripted. It records what it was sent, and changes a file when a message asks. DSH's built files are loaded by Node
 * itself, as in `delegation-engine.spec.ts`.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { createSessionHistory } from '../src/history/session-history.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { openAuthenticator } from './open-auth.ts'
import { botsEnabled } from './support/features.ts'
import { testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const dsh = (path: string): any => createRequire(import.meta.url)(resolve(process.env['DSH_ROOT']!, path, 'lib/index.js'))

interface Item { id: string; type: string; role?: string; turn_id: string; taken_back?: true; content?: Array<{ text?: string }> }

/** What the model was sent, as `role: text` lines. */
const said = (options: GenerateOptions): string[] => options.messages.map(message => `${message.role}: ${message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ')}`)

async function chat() {
  const root = mkdtempSync(join(tmpdir(), 'rewind-'))
  const ctx = new (dsh('vendor/cordis').Context)() as Context
  const servers: Array<ReturnType<typeof createServer>> = []
  onTestFinished(async () => {
    for (const server of servers) { server.closeAllConnections(); server.close() }
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const kit = dsh('packages/test-support/agent-loop-testkit')
  await kit.mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(dsh('packages/session/session-persistence-jsonl'), { root: join(root, 'log') })
  await ctx.plugin(dsh('packages/session-query/session-query-sqlite').default, { path: join(root, 'query.db') })
  await ctx.plugin(dsh('packages/core/agent-loop').default, {})

  const asked: string[][] = []
  const model = { wait: undefined as Promise<void> | undefined, folder: '' }
  const { LlmAdapter } = dsh('packages/llm/llm')
  const adapter = new class extends LlmAdapter {
    async listModels() { return [{ provider: 'one', id: 'm1', name: 'm1' }] }
    async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
      const lines = said(options)
      asked.push(lines)
      await model.wait
      // "write a.txt one": the answer changes that file.
      const unanswered = lines.slice(lines.findLastIndex(line => line.startsWith('assistant:')) + 1)
      const write = unanswered.map(line => /^user: write (\S+) (\S+)$/u.exec(line)).find(match => match !== null) ?? null
      if (write !== null) writeFileSync(join(model.folder, write[1]!), `${write[2]!}\n`)
      const text = `answer ${String(asked.length)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }()
  ctx.llm.registerAdapter(['one'], adapter as never)
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'one', model: 'm1' }) } as never)

  // The gateway knows "no log yet" by the error class of DSH's sources, which the built service is not an instance of.
  const query = (ctx as unknown as { sessionQuery: { readSession: (id: never) => Promise<never> } }).sessionQuery
  const history = createSessionHistory({
    readSession: (id: never) => query.readSession(id).catch((error: { code?: string; message: string }) => {
      throw error.code === 'SESSION_QUERY_SESSION_NOT_FOUND' ? new SessionQueryError(error.message, error.code) : error
    }),
  } as never)
  const store = new MemoryStore()
  const registry = new SessionRegistry()
  const api = new AgentsGateway(ctx, openAuthenticator, '/v1', store, registry, {
    ...testGatewayOptions(createLocalProvider(join(root, 'environments'))),
    history,
    workspacesRoot: join(root, 'workspaces'),
    undoDir: join(root, 'undo'),
  })
  ctx.on('session/event', (session, event) => { api.applySessionEvent(session.id, event) })
  ctx.on('agent/request', (async (payload: { agent: { session: { id: unknown } } }, next: () => Promise<unknown>) => {
    await api.changesSettled(String(payload.agent.session.id))
    return next()
  }) as never, { global: true })

  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`
  const request = async (path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${origin}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  const call = (path: string, body?: unknown) => request(`/agents/sessions${path}`, body)
  const created = await call('', { agent: { model: 'one/m1' } })
  expect(created.status, JSON.stringify(created.body)).toBe(200)
  const id = created.body.id as string

  const items = async (): Promise<Item[]> => (await call(`/${id}/items?limit=100`)).body.data
  const idle = async (): Promise<void> => {
    await vi.waitFor(() => { expect(registry.get(id)!.projector.status).toBe('idle') })
    await api.changesSettled(id)
  }
  const message = (text: string, rewind?: unknown) => call(`/${id}/events`, { type: 'agent.session.input.message', input: [{ role: 'user', content: [{ type: 'input_text', text }] }], ...(rewind === undefined ? {} : { rewind }) })
  const send = async (text: string, rewind?: unknown): Promise<void> => {
    const before = asked.length
    const res = await message(text, rewind)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    await vi.waitFor(() => { expect(asked.length).toBeGreaterThan(before) })
    await idle()
  }
  model.folder = registry.get(id)!.workspace!
  const mine = async (text: string): Promise<string> => (await items()).find(item => item.role === 'user' && item.taken_back !== true && item.content![0]!.text === text)!.id
  const shown = async (): Promise<string[]> => (await items()).filter(item => item.type === 'message' && item.taken_back !== true).map(item => item.content![0]!.text!)
  const file = (name: string): string | undefined => { try { return readFileSync(join(model.folder, name), 'utf8').trim() } catch { return undefined } }
  /** The last request's conversation, without what the harness adds of its own. */
  const sent = (): string[] => asked.at(-1)!.filter(line => !line.startsWith('system:'))
  return { ctx, api, history, id, call, request, items, send, message, mine, shown, file, sent, asked, model, registry, idle }
}

it('goes back to the last, a middle and the first message, and again', { timeout: 60_000 }, async () => {
  const { send, mine, shown, sent, call, id, items, api, registry, ctx, history } = await chat()
  await send('first')
  await send('second')
  await send('third')

  expect((await call(`/${id}/rewind?item_id=${await mine('third')}`)).body).toMatchObject({ messages: 2, total: 0, reason: null })
  // What a brain was last given is gone from the chat: `dsh-cli-agents` then starts it a fresh session with what is left.
  const lastGiven = ctx.agents.get(id as never)!.session.deriveMessages().findLast(message => message.role === 'user' && message.source?.kind === 'user')!.id
  await send('third again', { item_id: await mine('third') })
  expect(ctx.agents.get(id as never)!.session.deriveMessages().map(message => message.id)).not.toContain(lastGiven)
  expect(sent().join('\n')).not.toContain('answer 3')
  expect(sent().join('\n')).toContain('third again')
  expect(await shown()).toEqual(['first', 'answer 1', 'second', 'answer 2', 'third again', 'answer 4'])

  await send('second again', { item_id: await mine('second') })
  expect(sent().join('\n')).toContain('first')
  expect(sent().join('\n')).not.toContain('third')
  expect(await shown()).toEqual(['first', 'answer 1', 'second again', 'answer 5'])
  // What was taken back stays listed, marked, and its turns too.
  expect((await items()).filter(item => item.taken_back === true).length).toBe(6)
  expect((await call(`/${id}/turns?limit=20`)).body.data.filter((turn: { taken_back?: true }) => turn.taken_back === true)).toHaveLength(3)

  const first = await mine('first')
  await send('anew', { item_id: first })
  expect(sent().filter(line => /first|second|third|answer/u.test(line))).toEqual([])
  expect(await shown()).toEqual(['anew', 'answer 6'])
  // A message that was taken back cannot be gone back to.
  expect((await call(`/${id}/rewind?item_id=${first}`)).status).toBe(404)
  // The log folded again gives the same items.
  const live = registry.get(id)!.projector
  await (ctx as unknown as { sessions: { flush: (session: unknown) => Promise<unknown> } }).sessions.flush(ctx.sessions.get(id as never))
  const folded = await history.fold(live.base)
  const marks = (list: ReadonlyArray<{ id: string; taken_back?: true }>) => list.map(item => [item.id, item.taken_back === true])
  expect(marks(folded.items)).toEqual(marks(live.items))
  expect(marks(folded.turns)).toEqual(marks(live.turns))
  await api.changesSettled(id)
})

it('refuses while the chat works, and where a summary stands', { timeout: 60_000 }, async () => {
  const { send, message, mine, call, id, model, idle, ctx, shown, asked } = await chat()
  await send('first')
  await send('second')
  let release!: () => void
  model.wait = new Promise<void>((done) => { release = done })
  expect((await message('slow')).status).toBe(200)
  await vi.waitFor(() => { expect(asked).toHaveLength(3) })
  const refused = await message('instead', { item_id: await mine('first') })
  expect(refused).toMatchObject({ status: 409, body: { error: { code: 'turn_running' } } })
  expect((await call(`/${id}/rewind?item_id=${await mine('first')}`)).body.reason).toBe('turn_running')
  release()
  model.wait = undefined
  await idle()

  // A compaction puts a summary where the first two exchanges were.
  const session = ctx.agents.get(id as never)!.session
  const nodes = session.surface.nodes
  const from = nodes.indexOf(Number((await mine('first')).slice('item_msg_'.length)) as never)
  const to = nodes.indexOf(Number((await mine('slow')).slice('item_msg_'.length)) as never)
  const replaced = nodes.slice(from, to)
  session.append('user/message', dsh('packages/llm/llm').createUserMessage({ content: [{ type: 'text', text: 'summary' }], source: { kind: 'compaction' } }), {
    surfaceOp: { op: 'replace', startSeq: replaced[0]!, endSeq: replaced.at(-1)! }, sourceEventSeqs: [...replaced],
  })
  expect(await message('instead', { item_id: await mine('second') })).toMatchObject({ status: 409, body: { error: { code: 'message_summarised' } } })
  expect((await call(`/${id}/rewind?item_id=${await mine('second')}`)).body.reason).toBe('summarised')
  expect(await shown()).toContain('second')
  // What came after the summary can still be gone back to.
  await send('slow again', { item_id: await mine('slow') })
  expect(await shown()).not.toContain('slow')
})

it('puts the files of the taken-back answers back, or leaves them and says so', { timeout: 60_000 }, async () => {
  const { send, message, mine, file, sent, call, id, model, shown, items } = await chat()
  writeFileSync(join(model.folder, 'a.txt'), 'start\n')
  await send('write a.txt one')
  await send('write a.txt two')
  await send('write b.txt new')

  expect((await call(`/${id}/rewind?item_id=${await mine('write a.txt one')}`)).body).toMatchObject({ messages: 6, total: 2, can_restore: true, files: [{ path: 'a.txt' }, { path: 'b.txt' }] })

  // Left as they are: the agent is told.
  await send('leave them', { item_id: await mine('write b.txt new') })
  expect(file('b.txt')).toBe('new')
  expect(sent().filter(line => line.includes('may still hold changes'))).toHaveLength(1)
  expect(await items().then(list => list.at(-2)!.content![0]!.text)).toBe('leave them')

  // Changed by the person since: nothing happens without force.
  await new Promise(done => setTimeout(done, 20))
  writeFileSync(join(model.folder, 'a.txt'), 'mine\n')
  const refused = await message('put back', { item_id: await mine('write a.txt two'), restore_files: true })
  expect(refused).toMatchObject({ status: 409, body: { error: { code: 'files_changed', files: ['a.txt'] } } })
  expect(await shown()).toContain('write a.txt two')

  await send('put back', { item_id: await mine('write a.txt two'), restore_files: true, force: true })
  expect(file('a.txt')).toBe('one')
  // b.txt is still as the first taken-back answer left it, so what the agent was told then comes along, once.
  expect(sent().filter(line => line.includes('may still hold changes'))).toHaveLength(1)

  // Two answers on the same file, one Undo of both.
  await send('write a.txt three')
  await send('write a.txt four')
  await send('all back', { item_id: await mine('write a.txt one'), restore_files: true })
  expect(file('a.txt')).toBe('start')
})

it('asks before it takes away what the person saved right after an answer', { timeout: 60_000 }, async () => {
  const { send, message, mine, file, model } = await chat()
  writeFileSync(join(model.folder, 'a.txt'), 'start\n')
  await send('write a.txt one')
  await new Promise(done => setTimeout(done, 20)) // the times of files are a few ms behind; the folder may not be recorded yet
  writeFileSync(join(model.folder, 'a.txt'), 'mine\n')
  expect(await message('back', { item_id: await mine('write a.txt one'), restore_files: true })).toMatchObject({ status: 409, body: { error: { code: 'files_changed', files: ['a.txt'] } } })
  expect(file('a.txt')).toBe('mine')
})

it('offers one Undo of the later answers when only they changed the files again', { timeout: 60_000 }, async () => {
  const { send, file, call, id, model, items } = await chat()
  writeFileSync(join(model.folder, 'a.txt'), 'start\n')
  await send('write a.txt one')
  await send('write a.txt two')
  const turn = (await items())[0]!.turn_id
  const refused = await call(`/${id}/turns/${turn}/changes/undo`, {})
  expect(refused).toMatchObject({ status: 409, body: { error: { code: 'files_changed', answers: 2 } } })
  expect(file('a.txt')).toBe('two')
  expect((await call(`/${id}/turns/${turn}/changes/undo`, { later: true })).status).toBe(200)
  expect(file('a.txt')).toBe('start')
})

it.skipIf(!botsEnabled)('goes back in a bot\'s chat: its session forgets and its lines are marked', { timeout: 60_000 }, async () => {
  const { request, call, asked } = await chat()
  const bot = (await request('/bots', { name: 'Ada' })).body.id as string
  const room = (await request('/rooms', { member_bot_ids: [bot] })).body.id as string
  const lines = async (): Promise<Array<{ id: string; role: string; text: string; taken_back?: true }>> => (await request(`/rooms/${room}/messages`)).body.data
  const post = async (text: string, rewind?: unknown): Promise<void> => {
    const answered = (await lines()).filter(line => line.role === 'assistant').length
    const res = await request(`/rooms/${room}/messages`, { text, ...(rewind === undefined ? {} : { rewind }) })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    await vi.waitFor(async () => {
      expect((await lines()).filter(line => line.role === 'assistant').length).toBeGreaterThan(answered)
      expect((await request(`/rooms/${room}`)).body.busy).toBe(false)
    }, { timeout: 10_000 })
  }
  await post('apples')
  await post('pears')
  await post('plums')
  const pears = (await lines()).find(line => line.text === 'pears')!.id
  expect((await request(`/rooms/${room}/rewind?message_id=${pears}`)).body).toMatchObject({ object: 'room.rewind', messages: 4, total: 0, reason: null })

  // The bot's session itself refuses: the room's lines would stay.
  const own = (await lines()).map(line => (line as { session_id?: string }).session_id).find(Boolean)!
  const item = ((await call(`/${own}/items?limit=100`)).body.data as Item[]).find(one => one.role === 'user')!.id
  expect((await call(`/${own}/rewind?item_id=${item}`)).body.reason).toBe('not_supported')
  const direct = await call(`/${own}/events`, { type: 'agent.session.input.message', input: [{ role: 'user', content: [{ type: 'input_text', text: 'kiwis' }] }], rewind: { item_id: item } })
  expect(direct.body.error.code).toBe('rewind_unsupported')

  await post('figs', { message_id: pears })
  const sent = asked.at(-1)!.filter(line => !line.startsWith('system:')).join('\n')
  expect(sent).toContain('apples')
  expect(sent).not.toMatch(/pears|plums/u)
  expect((await lines()).map(line => [line.text.startsWith('answer') ? 'answer' : line.text, line.taken_back === true])).toEqual([
    ['apples', false], ['answer', false], ['pears', true], ['answer', true], ['plums', true], ['answer', true], ['figs', false], ['answer', false],
  ])
})
