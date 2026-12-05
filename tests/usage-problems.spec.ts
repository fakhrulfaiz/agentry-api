/** Usage ledger, spending limits and Problems, driven through the gateway's session event seam. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { FakeSessionQuery, logEvent, testGatewayOptions } from './support/fake-session-query.ts'
import { fakeLlm, fakeModel } from './support/fake-model.ts'
import { MemoryStore } from './support/memory-store.ts'
import { openAuthenticator } from './open-auth.ts'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })))
})

const owner = ownerId('test')

async function fixture(clock = { now: Date.UTC(2026, 11, 5, 12, 0, 0) }) {
  const agents = new Map<string, { cancel: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn>; steer: ReturnType<typeof vi.fn> }>()
  const ctx = {
    agents: {
      create: ({ sessionId }: { sessionId: string }) => {
        const agent = { id: sessionId, followup: vi.fn(), steer: vi.fn(), cancel: vi.fn(), model: fakeModel() }
        agents.set(sessionId, agent)
        return Promise.resolve({ agent, dispose: vi.fn(() => Promise.resolve()) })
      },
      get: (id: string) => agents.get(id),
    },
    sessions: { get: (id: string) => agents.has(id) ? { id } : undefined },
    tools: { schemas: () => [] },
    llm: fakeLlm(),
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as Context
  const store = new MemoryStore()
  const prices: Record<string, { input: number; output: number; cachedInput: number }> = { 'priced-model': { input: 1, output: 2, cachedInput: 0.5 } }
  const api = new AgentsGateway(ctx, openAuthenticator, '/v1', store, new SessionRegistry(), {
    ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-usage-spec')), new FakeSessionQuery()),
    clock: () => clock.now,
    stallMinutes: 10,
    catalogPrice: () => Promise.resolve((_provider: string, model: string) => prices[model]),
  })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const root = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${root}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, body: await res.json() as any }
  }
  const newSession = async (model = 'priced-model', agent: Record<string, unknown> = {}) => {
    const res = await call('POST', '/agents/sessions', { agent: { model, name: 'Wren', ...agent }, environment: { type: 'none' } })
    expect(res.status).toBe(200)
    return res.body.id as string
  }
  let seq = 1
  /** One turn: user message, one assistant step with usage, then the end. */
  const turn = async (sessionId: string, opts: { input?: number; output?: number; cached?: number; fail?: string; scheduleId?: string } = {}) => {
    api.applySessionEvent(sessionId, logEvent('turn/start', { turn: seq }, seq++))
    api.applySessionEvent(sessionId, logEvent('user/message', opts.scheduleId === undefined
      ? { content: [{ type: 'text', text: 'summarise the news' }], source: { kind: 'user' } }
      : { content: [{ type: 'text', text: `[SCHEDULE REMINDER]\nreminder_prompt_json: "nightly report"\nschedule_id_json: "${opts.scheduleId}"` }], source: { kind: 'schedule' } }, seq++))
    api.applySessionEvent(sessionId, logEvent('assistant/message', {
      message: { content: [{ type: 'text', text: 'ok' }] },
      usage: { inputTokens: opts.input ?? 1_000_000, cacheReadTokens: opts.cached ?? 0, outputTokens: opts.output ?? 500_000 },
    }, seq++))
    api.applySessionEvent(sessionId, logEvent('turn/end', opts.fail === undefined ? { reason: { kind: 'completed' } } : { reason: { kind: 'error', error: { code: 'E', message: opts.fail } } }, seq++))
    await api.statusWritesSettled()
    await usageSettled(api)
  }
  return { api, store, call, newSession, turn, clock }
}

async function usageSettled(api: AgentsGateway): Promise<void> {
  const internals = api as unknown as { usage: { settled(): Promise<void> }; problems: { settled(): Promise<void> } }
  await internals.usage.settled()
  await internals.problems.settled()
  await internals.usage.settled()
}

describe('usage ledger', () => {
  it('writes one priced row per finished turn, once, and groups by day and model', async () => {
    const f = await fixture()
    const id = await f.newSession()
    await f.turn(id, { input: 1_000_000, cached: 200_000, output: 500_000 })
    const rows = await f.store.usage.list(owner, 0, Infinity)
    expect(rows).toHaveLength(1)
    // 1M fresh at $1, 200k cached at $0.50, 500k output at $2 per million (DSH counts cache reads on top of fresh input).
    expect(rows[0]).toMatchObject({ model: 'priced-model', source: 'chat', inputTokens: 1_200_000, cachedTokens: 200_000, outputTokens: 500_000 })
    expect(rows[0]!.costUsd).toBeCloseTo(1 + 0.1 + 1, 6)
    const day = await f.call('GET', '/agents/usage?group=day')
    expect(day.body.total).toMatchObject({ turns: 1, unpriced_turns: 0 })
    expect(day.body.data.find((row: { key: string }) => row.key === '2026-12-05')).toMatchObject({ turns: 1 })
    expect(day.body.data[0].key).toBe('2026-12-01')
    const model = await f.call('GET', '/agents/usage?group=model')
    expect(model.body.data).toEqual([expect.objectContaining({ key: 'priced-model', turns: 1 })])
  })

  it('prices by override, then catalog, else leaves the turn unpriced', async () => {
    const f = await fixture()
    const unknown = await f.newSession('mystery-model')
    await f.turn(unknown, { input: 1000, output: 1000 })
    expect((await f.store.usage.list(owner, 0, Infinity))[0]!.costUsd).toBeNull()
    const report = await f.call('GET', '/agents/usage?group=model')
    expect(report.body.total.unpriced_turns).toBe(1)
    expect(report.body.data[0].cost_usd).toBeNull()
    expect((await f.call('GET', '/agents/usage/prices')).body.data).toContainEqual(expect.objectContaining({ model: 'mystery-model', source: 'none', input: null }))
    expect((await f.call('PUT', '/agents/usage/prices', { model: 'mystery-model', input: 3, output: 6, cached_input: null })).status).toBe(200)
    await f.turn(unknown, { input: 1_000_000, output: 1_000_000 })
    const rows = await f.store.usage.list(owner, 0, Infinity)
    expect(rows[1]!.costUsd).toBeCloseTo(9, 6)
    expect((await f.call('GET', '/agents/usage/prices')).body.data).toContainEqual(expect.objectContaining({ model: 'mystery-model', source: 'custom', input: 3, output: 6, cached_input: 3 }))
  })
})

describe('spending limits', () => {
  it('refuses a new message with 429 usage_limit_reached once the daily limit is spent, and lifts when raised', async () => {
    const f = await fixture()
    const id = await f.newSession()
    await f.turn(id) // $1 + $1 = $2
    expect((await f.call('PUT', '/agents/usage/limits', { daily_usd: 2 })).body.daily_usd).toBe(2)
    const refused = await f.call('POST', `/agents/sessions/${id}/events`, { input: 'again' })
    expect(refused.status).toBe(429)
    expect(refused.body.error).toMatchObject({ code: 'usage_limit_reached', message: 'Daily limit of $2.00 reached; resets at midnight (UTC)' })
    expect((await f.call('POST', '/agents/sessions', { agent: { model: 'priced-model' }, environment: { type: 'none' }, input: 'hello' })).status).toBe(429)
    await f.call('PUT', '/agents/usage/limits', { daily_usd: 10 })
    expect((await f.call('POST', `/agents/sessions/${id}/events`, { input: 'again' })).status).toBe(200)
  })

  it('warns once per period at warn_at', async () => {
    const f = await fixture()
    await f.call('PUT', '/agents/usage/limits', { daily_usd: 5 })
    const id = await f.newSession()
    await f.turn(id) // $2 of $5: below 80%
    expect((await f.call('GET', '/agents/problems')).body.data).toHaveLength(0)
    await f.turn(id) // $4 of $5: 80%
    await f.turn(id) // $6: still the same period
    const warnings = (await f.call('GET', '/agents/problems')).body.data
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({ kind: 'limit_warning', title: "You've used 80% of today's limit", actions: ['change_limit', 'dismiss'] })
  })
})

describe('problems', () => {
  it('raises turn_failed on a failed turn, resolves it when a later turn succeeds, and retries the input', async () => {
    const f = await fixture()
    const id = await f.newSession()
    await f.turn(id, { fail: 'model provider returned 503' })
    const open = (await f.call('GET', '/agents/problems')).body.data
    expect(open).toEqual([expect.objectContaining({ kind: 'turn_failed', title: "Wren's turn failed: model provider returned 503", session_id: id, actions: ['retry', 'open', 'dismiss'] })])
    const retried = await f.call('POST', `/agents/problems/${open[0].id}/retry`)
    expect(retried.status).toBe(200)
    expect(retried.body.state).toBe('resolved')
    await f.turn(id, { fail: 'model provider returned 503' })
    await f.turn(id)
    expect((await f.call('GET', '/agents/problems')).body.data).toEqual([])
    expect((await f.call('GET', '/agents/problems?state=all')).body.data.length).toBeGreaterThan(0)
  })

  it('updates one open problem instead of adding, and a dismissed one stays gone', async () => {
    const f = await fixture()
    const id = await f.newSession()
    await f.turn(id, { fail: 'first' })
    await f.turn(id, { fail: 'second' })
    const open = (await f.call('GET', '/agents/problems')).body.data
    expect(open).toHaveLength(1)
    expect(open[0].title).toContain('second')
    expect((await f.call('POST', `/agents/problems/${open[0].id}/dismiss`)).body.state).toBe('dismissed')
    expect((await f.call('GET', '/agents/problems')).body.data).toEqual([])
    expect((await f.call('POST', '/agents/problems/prb_missing/dismiss')).status).toBe(404)
  })

  it('makes a failed scheduled run a schedule_failed problem for its task', async () => {
    const f = await fixture()
    const id = await f.newSession()
    await f.turn(id, { fail: 'environment is not running', scheduleId: 'sch_1' })
    expect((await f.call('GET', '/agents/problems')).body.data).toEqual([expect.objectContaining({ kind: 'schedule_failed', task_id: 'sch_1', actions: ['run_now', 'open', 'dismiss'] })])
  })

  it('flags a running session with no event for the stall time, and clears it on the next event', async () => {
    const f = await fixture()
    const id = await f.newSession()
    f.api.applySessionEvent(id, logEvent('turn/start', { turn: 1 }, 1))
    f.clock.now += 11 * 60_000
    await f.api.sweepProblems()
    const stalled = (await f.call('GET', '/agents/problems')).body.data
    expect(stalled).toEqual([expect.objectContaining({ kind: 'stalled', title: 'Wren has been working with no progress for 11 minutes', actions: ['open', 'stop', 'dismiss'] })])
    f.api.applySessionEvent(id, logEvent('assistant/message', { message: { content: [{ type: 'text', text: 'still here' }] } }, 2))
    await usageSettled(f.api)
    expect((await f.call('GET', '/agents/problems')).body.data).toEqual([])
  })

  it('turns a refused scheduled delivery into a limit_reached problem', async () => {
    const f = await fixture()
    const id = await f.newSession()
    await f.turn(id)
    await f.call('PUT', '/agents/usage/limits', { daily_usd: 1 })
    await expect(f.api.agentForSchedule(id)).rejects.toMatchObject({ code: 'usage_limit_reached' })
    expect((await f.call('GET', '/agents/problems')).body.data).toEqual([expect.objectContaining({ kind: 'limit_reached', session_id: id, actions: ['change_limit', 'dismiss'] })])
  })
})
