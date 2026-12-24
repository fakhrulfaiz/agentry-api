/** Logs, tracing, metrics and who may see them, over the real gateway routes. */
import { mkdtempSync, readdirSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { LogBook, maskSecrets } from '../src/ops/logs.ts'
import { spansOf, Tracer, type TurnTrace } from '../src/ops/tracing.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const servers: Server[] = []
afterEach(() => { for (const server of servers.splice(0)) server.close() })
const listen = async (server: Server): Promise<string> => {
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
}

const byHeader: Authenticator = {
  authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'] ?? 'root')), roles: new Set(['agentry-user' as const]) } }),
}

async function start(store = new MemoryStore()) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-monitoring-'))
  const logs = new LogBook(join(dir, 'logs'))
  const api = new AgentsGateway({ logger: { warn() {}, info() {}, error() {}, debug() {} } } as unknown as Context, byHeader, '/v1', store, new SessionRegistry(), {
    ...testGatewayOptions(createLocalProvider(join(dir, 'work')), new FakeSessionQuery()), workspacesRoot: dir, admins: ['root'], logs, secretsKey: 's'.repeat(40),
  })
  const base = await listen(createServer((req, res) => { void api.handle(req, res) }))
  const call = async (method: string, path: string, body?: unknown, owner = 'root') => {
    const res = await fetch(`${base}/v1/agents${path}`, { method, headers: { 'x-owner': owner, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const text = await res.text()
    return { status: res.status, text, json: () => JSON.parse(text) as Record<string, unknown> }
  }
  return { api, store, logs, call, dir }
}

/** An OTLP receiver that keeps what it got. */
async function receiver(status = 200) {
  const got: Array<{ url: string; key: string | undefined; body: string }> = []
  const url = await listen(createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => { body += chunk.toString() })
    req.on('end', () => { got.push({ url: req.url!, key: req.headers['x-key'] as string | undefined, body }); res.writeHead(status, status === 307 ? { location: '/other' } : {}).end() })
  }))
  return { url, got }
}

describe('who may see it', () => {
  it('monitoring is for admins; storage is each person\'s own, without the server\'s numbers', async () => {
    const { call } = await start()
    for (const [method, path] of [['GET', '/health'], ['GET', '/logs'], ['GET', '/logs/download'], ['GET', '/logs/settings'], ['PUT', '/logs/settings'], ['DELETE', '/logs'], ['GET', '/tracing'], ['PUT', '/tracing'], ['POST', '/tracing/test'], ['GET', '/metrics'], ['POST', '/metrics']] as const) {
      expect((await call(method, `/monitoring${path}`, method === 'GET' ? undefined : {}, 'bob')).status, `${method} ${path}`).toBe(403)
    }
    expect((await call('GET', '/storage', undefined, 'bob')).json()['server']).toBeNull()
    expect((await call('GET', '/storage')).json()['server']).toMatchObject({ log_bytes: 0 })
    expect((await call('GET', '/monitoring/health')).json()).toMatchObject({ object: 'health', turns: { day: { total: 0 } }, checks: expect.arrayContaining([{ id: 'answers', status: 'ok', detail: '0 of 0 failed in the last hour' }]) })
  })
})

describe('logs', () => {
  it('masks keys before writing', () => {
    for (const secret of ['Authorization: Bearer abcdef1234567890', 'key sk-abcdefghijklmnop', '{"api_key":"hunter2hunter2"}', 'postgres://me:pa55word@db/x', 'https://x.test/?token=abcdef123', 'eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl']) {
      expect(maskSecrets(secret)).toContain('***')
      expect(maskSecrets(secret)).not.toMatch(/abcdef1|hunter2|pa55word|c2lnbmF0/u)
    }
    expect(maskSecrets('12 tokens used by the agent')).toBe('12 tokens used by the agent')
  })

  it('reads newest first by level and words, page by page, and keeps the files private', async () => {
    const { logs, call, dir } = await start()
    for (let n = 0; n < 3000; n += 1) logs.write({ at_ms: Date.now(), level: n % 3 === 0 ? 'error' : 'info', source: 'test', text: `line ${String(n)} ${'é'.repeat(100)}` })
    const seen: string[] = []
    let before = ''
    do {
      const page = (await call('GET', `/monitoring/logs?level=warn&limit=300${before === '' ? '' : `&before=${encodeURIComponent(before)}`}`)).json() as { data: Array<{ text: string }>; next: string | null }
      seen.push(...page.data.map(line => line.text.split(' ')[1]!))
      before = page.next ?? ''
    } while (before !== '')
    expect(seen).toEqual(Array.from({ length: 1000 }, (_, n) => String(2997 - n * 3)))
    expect((await call('GET', '/monitoring/logs?q=LINE%2042%20')).json()['data']).toHaveLength(1)
    expect((await call('GET', '/monitoring/logs/download')).text.trim().split('\n')).toHaveLength(3000)
    const [file] = readdirSync(join(dir, 'logs'))
    if (process.platform !== 'win32') expect(statSync(join(dir, 'logs', file!)).mode & 0o777).toBe(0o600)
    expect((await call('DELETE', '/monitoring/logs')).json()['freed_bytes']).toBeGreaterThan(0)
    expect((await call('GET', '/monitoring/logs')).json()['data']).toEqual([])
    logs.write({ at_ms: Date.now(), level: 'info', source: 'test', text: 'after' })
    expect((await call('GET', '/monitoring/logs')).json()['data']).toHaveLength(1)
  })

  it('removes files past the days and the size', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-logs-'))
    const today = Date.UTC(2026, 11, 24)
    const logs = new LogBook(dir, () => today)
    for (const days of [30, 10, 0]) logs.write({ at_ms: today - days * 86_400_000, level: 'info', source: 't', text: 'x' })
    await logs.flushed()
    await logs.prune()
    expect(readdirSync(dir).sort()).toEqual(['agentry-2026-12-14-001.jsonl', 'agentry-2026-12-24-001.jsonl'])
    await logs.close()
  })

  it('saves its settings, and a restart reads them', async () => {
    const { store, call } = await start()
    expect((await call('PUT', '/monitoring/logs/settings', { level: 'warn', keep_days: 3 })).json()).toMatchObject({ level: 'warn', keep_days: 3, max_mb: 100 })
    expect((await call('PUT', '/monitoring/logs/settings', { max_mb: 1 })).status).toBe(400)
    const again = await start(store)
    await again.api.ops.load()
    expect(again.logs.levels.default).toBe(1)
  })
})

const turn: TurnTrace = {
  sessionId: 'sess_1', agentId: 'agent_1', agentName: 'Helper', model: 'm', provider: 'p', usage: { input: 10, cached: 4, output: 2 },
  turn: { id: 'turn_1', status: 'completed', created_at: 100, started_at: 100, completed_at: 103 } as never,
  items: [
    { id: 'u', type: 'message', role: 'user', turn_id: 'turn_1', content: [{ type: 'input_text', text: 'my private question' }] },
    { id: 'c', type: 'function_call', call_id: 'k', name: 'read', arguments: '{"path":"private.txt"}', status: 'completed', turn_id: 'turn_1', timing: { started_at_ms: 100_200, completed_at_ms: 100_500 } },
    { id: 'o', type: 'function_call_output', call_id: 'k', output: 'private words', status: 'failed', turn_id: 'turn_1' },
    { id: 'a', type: 'message', role: 'assistant', turn_id: 'turn_1', content: [{ type: 'output_text', text: 'private answer' }], timing: { started_at_ms: 100_600, first_token_at_ms: 100_700, completed_at_ms: 102_900 } },
  ] as never,
}

describe('tracing', () => {
  it('has the turn, its tools and model steps, and no chat text unless that is on', () => {
    const spans = spansOf(turn, false)
    expect(spans.map(span => span.name)).toEqual(['invoke_agent Helper', 'execute_tool read', 'chat m'])
    expect(spans.slice(1).every(span => span.parentSpanId === spans[0]!.spanId && span.traceId === spans[0]!.traceId)).toBe(true)
    expect(spans[1]!.status).toEqual({ code: 2 })
    expect(JSON.stringify(spans)).not.toContain('private')
    expect(JSON.stringify(spansOf(turn, true))).toContain('private answer')
  })

  it('keeps the headers sealed, sends them, and drops them when the address moves', async () => {
    const { store, api, call } = await start()
    const one = await receiver()
    const saved = await call('PUT', '/monitoring/tracing', { enabled: true, url: `${one.url}/v1/traces`, headers: { 'x-key': 'very-secret-value' } })
    expect(saved.json()).toMatchObject({ enabled: true, header_names: ['x-key'], include_text: false })
    expect(saved.text + JSON.stringify(await store.opsSettings.get('tracing'))).not.toContain('very-secret-value')
    api.ops.tracer.add(turn)
    await api.ops.tracer.settled()
    expect(one.got).toEqual([expect.objectContaining({ url: '/v1/traces', key: 'very-secret-value' })])
    expect((await call('PUT', '/monitoring/tracing', { include_text: true })).json()['header_names']).toEqual(['x-key'])
    const two = await receiver()
    expect((await call('POST', '/monitoring/tracing/test', { url: two.url })).json()).toEqual({ ok: true, status: 200, error: null })
    expect(two.got).toEqual([expect.objectContaining({ url: '/v1/traces', key: undefined })])
    expect((await call('PUT', '/monitoring/tracing', { url: two.url })).json()['header_names']).toEqual([])
    expect((await call('PUT', '/monitoring/tracing', { url: 'http://example.com' })).status).toBe(400)
  })

  it('does not follow a redirect, and says once that sending fails', async () => {
    const away = await receiver(307)
    const warn = vi.fn()
    const tracer = new Tracer({ version: '1', warn })
    tracer.use({ url: `${away.url}/v1/traces`, headers: { 'x-key': 'k' }, withText: false })
    tracer.add(turn)
    await tracer.settled()
    tracer.add(turn)
    await tracer.settled()
    expect(away.got.map(item => item.url)).toEqual(['/v1/traces', '/v1/traces'])
    expect(tracer.lastError).toContain('307')
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('metrics', () => {
  it('are off until turned on, need the newest token, and name nobody', async () => {
    const { api, store, call } = await start()
    expect((await api.ops.scrape('Bearer x')).status).toBe(404)
    const first = (await call('POST', '/monitoring/metrics', { enabled: true })).json()['token'] as string
    const token = (await call('POST', '/monitoring/metrics', { enabled: true })).json()['token'] as string
    expect((await call('GET', '/monitoring/metrics')).json()).toEqual({ enabled: true, path: '/metrics' })
    expect(JSON.stringify(await store.opsSettings.get('metrics'))).not.toContain(token)
    for (const wrong of [undefined, 'Bearer x', `Bearer ${first}`]) expect((await api.ops.scrape(wrong)).status).toBe(401)
    await call('GET', '/sessions/sess_private_name', undefined, 'bob')
    api.ops.turnEnded('sess_1', { id: 'agent_1', name: 'Helper', model: 'm' }, turn.turn, turn.items, Promise.resolve(undefined))
    await vi.waitFor(async () => { expect((await api.ops.scrape(`Bearer ${token}`)).text).toContain('agentry_turns_total{result="completed"} 1') })
    const { text } = await api.ops.scrape(`Bearer ${token}`)
    expect(text).toContain('agentry_http_requests_total{method="GET",route="/agents/sessions/:session_id",status="404"} 1')
    expect(text).toContain('agentry_tool_calls_total{result="failed"} 1')
    expect(text).toContain('agentry_turn_duration_seconds_bucket{le="5"} 1')
    expect(text).not.toMatch(/sess_|bob|Helper|agent_1/u)
    await call('POST', '/monitoring/metrics', { enabled: false })
    expect((await api.ops.scrape(`Bearer ${token}`)).status).toBe(404)
  })
})
