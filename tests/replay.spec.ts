/** Replay: a recording starts at the first desktop tool call of a turn only, stops at the turn's end; the routes list, range-read and delete. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { EnvdClient } from '@agentry/sandbox/client'
import { ownerId } from '../src/auth/authenticator.ts'
import { createBlankBot, updateBotProfile } from '../src/bot-records.ts'
import { parseRange, ReplayRoutes } from '../src/gateway/replays.ts'
import { ReplayRecorder } from '../src/replay/recorder.ts'
import { MemoryStore } from './support/memory-store.ts'

const scripts: string[] = []
vi.mock('@agentry/sandbox/client', async (original) => ({
  ...await original<typeof import('@agentry/sandbox/client')>(),
  runInEnvd: (_envd: unknown, _user: string, script: string) => {
    scripts.push(script)
    if (script.includes('/record/start')) return Promise.resolve({ code: 0, stdout: '{"id":"x"}\n200', stderr: '' })
    if (script.includes('/record/stop')) return Promise.resolve({ code: 0, stdout: '{"id":"x","duration_seconds":134.5,"size_bytes":9000}\n200', stderr: '' })
    return Promise.resolve({ code: 0, stdout: '', stderr: '' })
  },
}))

const owner = ownerId('alice')
const STEPS = '{"t":1,"kind":"click","text":"Clicked Sign in","x":10,"y":20}\n{"t":3.5,"kind":"type","text":"Typed 12 characters"}\n'
const VIDEO = new Uint8Array(Array.from({ length: 100 }, (_, i) => i))

async function fixture(options: { gone?: boolean } = {}) {
  scripts.length = 0
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  const bot = await createBlankBot(store, owner, { model: 'm', name: 'Wren' })
  const envd = { readFile: (path: string) => Promise.resolve(path.endsWith('.mp4') ? VIDEO : new TextEncoder().encode(STEPS)) } as unknown as EnvdClient
  const base = { sessionId: 'sess_1', ownerId: owner, agentId: bot.id, environmentId: 'env_1', projectId: null, dshSessionId: 'd1', status: 'idle' as const, lastError: null, model: 'm', reasoningEffort: null, createdAt: new Date(), updatedAt: new Date() }
  await store.sessions.insert({ id: 'sess_1', ...base, body: { agent: { id: bot.id } as never, environment: { type: 'sandbox' }, metadata: { bot_id: bot.id }, vault_ids: [] } })
  await store.sessions.insert({ id: 'sess_plain', ...base, body: { agent: { id: 'a' } as never, environment: { type: 'sandbox' }, metadata: {}, vault_ids: [] } })
  const recorder = new ReplayRecorder({
    store: () => store, envdFor: () => Promise.resolve(options.gone === true ? undefined : envd),
    turnOf: () => ({ turnId: 'turn_1', text: `  Check   the   inbox ${'x'.repeat(100)}` }), warn: vi.fn(),
  })
  const routes = new ReplayRoutes({ store: () => store, recorder, envdFor: () => Promise.resolve(options.gone === true ? undefined : envd) })
  return { store, bot, recorder, routes }
}

function response() {
  const out = { status: 0, headers: {} as Record<string, string>, body: undefined as Buffer | string | undefined }
  const res = { writeHead: (status: number, headers?: Record<string, string>) => { out.status = status; out.headers = headers ?? {} }, end: (body?: Buffer | string) => { out.body = body }, setHeader: () => undefined, statusCode: 200 } as unknown as ServerResponse
  return { out, res }
}
const json = (out: { body: Buffer | string | undefined }) => JSON.parse(String(out.body)) as any

describe('recording', () => {
  it('starts at the first desktop tool call of a turn only, and stops at the turn end', async () => {
    const f = await fixture()
    await f.recorder.desktopToolCalled('sess_1')
    await f.recorder.desktopToolCalled('sess_1')
    expect(scripts.filter(script => script.includes('/record/start'))).toHaveLength(1)
    expect(scripts[0]).toMatch(/curl .*'http:\/\/127\.0\.0\.1:6081\/record\/start\?id=rpl_[0-9a-f]{16}'/u)
    expect(await f.store.replays.list(owner, f.bot.id)).toEqual([])
    f.recorder.turnEnded('sess_1')
    await f.recorder.settled()
    const [row] = await f.store.replays.list(owner, f.bot.id)
    expect(row).toMatchObject({ sessionId: 'sess_1', turnId: 'turn_1', durationSeconds: 134.5, sizeBytes: 9000, stepsCount: 2, state: 'ready' })
    expect(row!.title).toHaveLength(80)
    expect(row!.title.startsWith('Check the inbox x')).toBe(true)
    // A turn that never touches the screen records nothing, and the next turn records again.
    f.recorder.turnEnded('sess_1')
    await f.recorder.desktopToolCalled('sess_1')
    expect(scripts.filter(script => script.includes('/record/start'))).toHaveLength(2)
  })

  it('does not record when the bot turned it off or the chat is not a bot\'s', async () => {
    const f = await fixture()
    await f.recorder.desktopToolCalled('sess_plain')
    await updateBotProfile(f.store, owner, f.bot.id, { record_screen: false })
    await f.recorder.desktopToolCalled('sess_1')
    expect(scripts).toEqual([])
  })
})

describe('replay routes', () => {
  async function withReplay(options?: { gone?: boolean }) {
    const f = await fixture()
    await f.recorder.desktopToolCalled('sess_1')
    f.recorder.turnEnded('sess_1')
    await f.recorder.settled()
    const [row] = await f.store.replays.list(owner, f.bot.id)
    const gone = options?.gone === true ? new ReplayRoutes({ store: () => f.store, recorder: f.recorder, envdFor: () => Promise.resolve(undefined) }) : undefined
    return { ...f, routes: gone ?? f.routes, id: row!.id, params: { bot_id: f.bot.id, replay_id: row!.id } }
  }

  it('lists replays and reads the steps', async () => {
    const f = await withReplay()
    const list = response()
    await f.routes.list(list.res, owner, { bot_id: f.bot.id })
    expect(json(list.out)).toMatchObject({ object: 'list', data: [{ id: f.id, session_id: 'sess_1', turn_id: 'turn_1', duration_seconds: 134.5, size_bytes: 9000, steps_count: 2 }] })
    const steps = response()
    await f.routes.steps(steps.res, owner, f.params)
    expect(json(steps.out).data).toEqual([{ t: 1, kind: 'click', text: 'Clicked Sign in', x: 10, y: 20 }, { t: 3.5, kind: 'type', text: 'Typed 12 characters' }])
    const other = response()
    await f.routes.list(other.res, ownerId('bob'), { bot_id: f.bot.id })
    expect(other.out.status).toBe(404)
  })

  it('serves the video whole and by range', async () => {
    const f = await withReplay()
    const whole = response()
    await f.routes.video({ headers: {}, method: 'GET' } as IncomingMessage, whole.res, owner, f.params)
    expect(whole.out).toMatchObject({ status: 200, headers: { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': '100' } })
    const part = response()
    await f.routes.video({ headers: { range: 'bytes=10-19' }, method: 'GET' } as unknown as IncomingMessage, part.res, owner, f.params)
    expect(part.out.status).toBe(206)
    expect(part.out.headers['Content-Range']).toBe('bytes 10-19/100')
    expect([...(part.out.body as Buffer)]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    const bad = response()
    await f.routes.video({ headers: { range: 'bytes=500-' }, method: 'GET' } as unknown as IncomingMessage, bad.res, owner, f.params)
    expect(bad.out.status).toBe(416)
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 })
  })

  it('answers 410 replay_gone when the computer is gone, and deletes', async () => {
    const f = await withReplay({ gone: true })
    const video = response()
    await f.routes.video({ headers: {}, method: 'GET' } as IncomingMessage, video.res, owner, f.params)
    expect(video.out.status).toBe(410)
    expect(json(video.out).error.code).toBe('replay_gone')
    const del = response()
    await f.routes.delete(del.res, owner, f.params)
    expect(json(del.out)).toMatchObject({ id: f.id, deleted: true })
    expect(await f.store.replays.list(owner, f.bot.id)).toEqual([])
  })
})
