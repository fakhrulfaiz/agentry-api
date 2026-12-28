/** The Notifier: one message per request, owner-checked buttons, quiet hours and batching, settings. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ApprovalAction, ApprovalBridge } from '../src/approvals/approval-bridge.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import type { PushMessage } from '../src/notify/push.ts'
import type { NotifyTransport } from '../src/notify/service.ts'
import type { NotifyMessage } from '../src/notify/types.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { openAuthenticator } from './open-auth.ts'
import { fakeLlm, fakeModel } from './support/fake-model.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const servers: Server[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

const owner = ownerId('test')
const other = ownerId('someone-else')

function approvalsFake() {
  const pending = new Map<string, { sessionId: string; action: ApprovalAction }>()
  const answered: Array<{ sessionId: string; id: string; decision: string; payload?: unknown }> = []
  const bridge: ApprovalBridge = {
    pending: sessionId => [...pending.values()].filter(row => row.sessionId === sessionId).map(row => row.action),
    answer: (sessionId, id, decision, payload) => { answered.push({ sessionId, id, decision, payload }); pending.delete(id); return 'resolved' },
    cancelAll: () => undefined,
    ask: async () => 'cancelled',
    find: id => { const row = pending.get(id); return row === undefined ? undefined : { sessionId: row.sessionId, source: row.sessionId, action: row.action } },
  }
  return { bridge, pending, answered }
}

const action = (id: string, extra: Partial<ApprovalAction> = {}): ApprovalAction => ({ type: 'approval', id, kind: 'tool_approval', prompt: 'Run git push', options: ['approve', 'deny'], tool_name: 'bash', ...extra })

async function fixture(clock = { now: Date.UTC(2026, 11, 5, 12, 0, 0) }, pushed: PushMessage[] = []) {
  const approvals = approvalsFake()
  const ctx = {
    agents: { create: ({ sessionId }: { sessionId: string }) => Promise.resolve({ agent: { id: sessionId, followup: vi.fn(), steer: vi.fn(), cancel: vi.fn(), model: fakeModel() }, dispose: vi.fn(() => Promise.resolve()) }), get: () => undefined },
    sessions: { get: () => undefined },
    tools: { getAll: () => [] },
    llm: fakeLlm(),
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const store = new MemoryStore()
  const api = new AgentsGateway(ctx, openAuthenticator, '/v1', store, new SessionRegistry(), {
    ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-notifier-spec')), new FakeSessionQuery(), approvals.bridge),
    clock: () => clock.now,
    push: { publicKey: () => Promise.resolve('key'), send: (_device, message) => { pushed.push(message); return Promise.resolve('sent' as const) } },
    webUrl: 'https://agentry.example',
  })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const root = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${root}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  const sent: Array<{ binding: string; message: NotifyMessage }> = []
  const transport: NotifyTransport = {
    canSend: provider => provider === 'telegram',
    send: (binding, message) => { sent.push({ binding: binding.id, message }); return Promise.resolve({ messageId: `m${String(sent.length)}` }) },
  }
  api.notifier.attach(transport)
  await store.ensureOwner(owner)
  await store.ensureOwner(other)
  const mine = await store.channelBindings.bind(owner, 'telegram', '1001', null)
  const theirs = await store.channelBindings.bind(other, 'telegram', '2002', null)
  const newSession = async () => (await call('POST', '/agents/sessions', { agent: { model: 'm', name: 'Wren' }, environment: { type: 'none' } })).body.id as string
  return { api, store, call, sent, approvals, mine, theirs, newSession, clock }
}

describe('Notifier', () => {
  it('tells an enabled binding about an approval in a web chat once', async () => {
    const f = await fixture()
    const id = await f.newSession()
    const a = action('appr_1')
    f.approvals.pending.set('appr_1', { sessionId: id, action: a })
    f.api.setInteractionActions(id, [a])
    f.api.setInteractionActions(id, [a])
    await f.api.notifier.settled()
    await new Promise(resolve => setTimeout(resolve, 20))
    await f.api.notifier.settled()
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]!.binding).toBe(f.mine.id)
    expect(f.sent[0]!.message.title).toBe('Wren is waiting for your approval')
    expect(f.sent[0]!.message.buttons.map(button => button.value)).toEqual(['approve:appr_1', 'deny:appr_1'])
    expect(f.sent[0]!.message.open).toEqual({ label: 'Open', url: `https://agentry.example/c/${id}` })
  })

  it('refuses a button pressed by another owner\'s binding and answers it for the owner\'s own', async () => {
    const f = await fixture()
    const id = await f.newSession()
    f.approvals.pending.set('appr_2', { sessionId: id, action: action('appr_2') })
    expect(await f.api.notifier.press(other, 'approve:appr_2')).toEqual({ done: false, message: 'That request is no longer waiting.' })
    expect(f.approvals.answered).toEqual([])
    expect(await f.api.notifier.press(owner, 'approve:appr_2')).toEqual({ done: true, message: 'Approved.' })
    expect(f.approvals.answered).toEqual([{ sessionId: id, id: 'appr_2', decision: 'approve', payload: undefined }])
  })

  it('answers a question from a choice button or a reply to its message', async () => {
    const f = await fixture()
    const id = await f.newSession()
    const choice = action('q_1', { kind: 'user_question', prompt: 'Which branch?', options: ['main', 'dev'] })
    f.approvals.pending.set('q_1', { sessionId: id, action: choice })
    expect(await f.api.notifier.press(owner, 'answer:q_1:1')).toEqual({ done: true, message: 'Answered: dev.' })
    expect(f.approvals.answered[0]).toMatchObject({ id: 'q_1', decision: 'answer', payload: { selected: ['dev'] } })
    const free = action('q_2', { kind: 'user_question', prompt: 'What name?', options: [] })
    f.approvals.pending.set('q_2', { sessionId: id, action: free })
    await f.api.notifier.notify(owner, f.api.notifier.interactionItem({ name: 'Wren', sessionId: id, botId: null }, free))
    expect(f.sent[0]!.message.footer).toBe('Reply to this message to answer.')
    expect(await f.api.notifier.reply(f.theirs, 'm1', 'Nova')).toBeUndefined()
    expect(await f.api.notifier.reply(f.mine, 'm1', 'Nova')).toBe('Answered.')
    expect(f.approvals.answered.at(-1)).toMatchObject({ id: 'q_2', payload: { selected: [], custom: 'Nova' } })
  })

  it('holds messages in quiet hours and sends one summary when they end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const f = await fixture({ now: Date.UTC(2026, 11, 5, 23, 0, 0) })
    expect((await f.call('PUT', '/agents/notifications', { quiet_hours: { start: '22:00', end: '07:00', tz: 'UTC' } })).status).toBe(200)
    for (const key of ['a', 'b']) await f.api.notifier.notify(owner, { kind: 'problem', key, title: `Problem ${key}`, buttons: [] })
    expect(f.sent).toHaveLength(0)
    f.clock.now = Date.UTC(2026, 11, 6, 7, 0, 5)
    await vi.advanceTimersByTimeAsync(9 * 3_600_000)
    await f.api.notifier.settled()
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]!.message.title).toBe('2 things need you')
  })

  it('sends a summary for more than 3 messages within a minute', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const f = await fixture()
    for (const key of ['1', '2', '3', '4', '5']) await f.api.notifier.notify(owner, { kind: 'problem', key, title: `Problem ${key}`, buttons: [] })
    expect(f.sent).toHaveLength(3)
    f.clock.now += 61_000
    await vi.advanceTimersByTimeAsync(61_000)
    await f.api.notifier.settled()
    expect(f.sent).toHaveLength(4)
    expect(f.sent[3]!.message.title).toBe('2 things need you')
  })

  it('gives a browser buttons only for what it can read whole', async () => {
    const pushed: PushMessage[] = []
    const f = await fixture(undefined, pushed)
    const id = await f.newSession()
    await f.store.notifications.put(owner, { devices: [{ id: 'd', name: 'Chrome', endpoint: 'https://fcm.googleapis.com/x', p256dh: '', auth: '', added_at: 1 }] })
    const actions = async (asked: ApprovalAction) => {
      await f.api.notifier.notify(owner, f.api.notifier.interactionItem({ name: 'Wren', sessionId: id, botId: null }, asked))
      // Past the three-a-minute rule.
      f.clock.now += 61_000
      return pushed.at(-1)!.actions?.map(({ action: value, title }) => [value, title])
    }
    expect(await actions(action('a1', { can_remember: true }))).toEqual([['approve:a1', 'Approve'], ['deny:a1', 'Deny']])
    expect(await actions(action('a2', { prompt: `Run: ${'x'.repeat(300)}` }))).toEqual([['deny:a2', 'Deny']])
    expect(await actions(action('a4', { prompt: 'Run on your behalf? {"to":…' }))).toEqual([['deny:a4', 'Deny']])
    expect(await actions(action('a5', { kind: 'sandbox_escalation' }))).toEqual([['deny:a5', 'Deny']])
    const question = (key: string, extra: Partial<ApprovalAction>) => action(key, { kind: 'user_question', tool_name: 'ask_user_question', prompt: 'Which?', ...extra })
    expect(await actions(question('q1', { options: ['main', 'dev'] }))).toEqual([['answer:q1:0', 'main'], ['answer:q1:1', 'dev']])
    expect(await actions(question('q2', { options: ['a', 'b', 'c'] }))).toBeUndefined()
    expect(await actions(question('q3', { options: ['yes', 'x'.repeat(25)] }))).toBeUndefined()
    expect(await actions(question('q4', { options: ['yes', 'no'], prompt: 'y'.repeat(301) }))).toBeUndefined()
    expect(await actions(action('s1', { tool_name: 'secret_request' }))).toBeUndefined()
    expect((await f.call('PUT', '/agents/notifications', { buttons: false })).body.buttons).toBe(false)
    expect(await actions(action('a3'))).toBeUndefined()
  })

  it('presses a button for the signed-in owner, once', async () => {
    const f = await fixture()
    const id = await f.newSession()
    f.approvals.pending.set('appr_3', { sessionId: id, action: action('appr_3') })
    expect((await f.call('POST', '/agents/notifications/press', {})).status).toBe(400)
    expect((await f.call('POST', '/agents/notifications/press', { value: 'deny:appr_3' })).body).toEqual({ object: 'agent.notification_press', done: true, message: 'Denied.' })
    expect((await f.call('POST', '/agents/notifications/press', { value: 'approve:appr_3' })).body).toEqual({ object: 'agent.notification_press', done: false, message: 'That request is no longer waiting.' })
    expect(f.approvals.answered).toEqual([{ sessionId: id, id: 'appr_3', decision: 'deny', payload: undefined }])
  })

  it('round-trips settings, skips off kinds and disabled destinations, and tests', async () => {
    const f = await fixture()
    const first = await f.call('GET', '/agents/notifications')
    expect(first.body).toMatchObject({ kinds: { needs_you: true, problems: true, schedule_done: true, usage: true, workflow: true }, quiet_hours: null })
    expect(first.body.destinations).toEqual([{ binding_id: f.mine.id, provider: 'telegram', label: 'Telegram · 1001', enabled: true }])
    const put = await f.call('PUT', '/agents/notifications', { kinds: { problems: false } })
    expect(put.body.kinds).toEqual({ needs_you: true, problems: false, schedule_done: true, usage: true, workflow: true, finished: true })
    await f.api.notifier.notify(owner, { kind: 'problem', key: 'x', title: 'off', buttons: [] })
    expect(f.sent).toHaveLength(0)
    expect((await f.call('PUT', '/agents/notifications', { destinations: [{ binding_id: f.theirs.id, enabled: false }] })).status).toBe(400)
    expect((await f.call('PUT', '/agents/notifications', { quiet_hours: { start: '25:00', end: '07:00', tz: 'UTC' } })).status).toBe(400)
    expect((await f.call('POST', '/agents/notifications/test')).body).toEqual({ sent: 1 })
    await f.call('PUT', '/agents/notifications', { destinations: [{ binding_id: f.mine.id, enabled: false }] })
    expect((await f.call('POST', '/agents/notifications/test')).body).toEqual({ sent: 0 })
    expect((await f.call('GET', '/agents/notifications')).body.destinations[0].enabled).toBe(false)
  })
})
