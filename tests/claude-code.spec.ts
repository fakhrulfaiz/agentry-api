/** Claude Code sign-in: token sealing, the sign-in routes, the synthetic subagent record. */
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { setCodingHost, CLAUDE_CODE_SECRET } from '../src/coding/host.ts'
import { settleCodingCalls, type CodingStep, type ExternalRun } from '../src/coding/runs.ts'
import { ExternalRunRecorder } from '../src/coding/service.ts'
import { cleanCode, ClaudeSignIn, findCliError, findSignInLink, findToken, redactedTail, SignInError } from '../src/claude-code/signin.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import type { SessionIndexRow } from '../src/store/store.ts'
import type { OAISessionEvent } from '../src/types.ts'
import { openAuthenticator } from './open-auth.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const TOKEN = 'sk-ant-oat01-FAKE_TOKEN_FOR_TESTS_abcdefghijklmnop'

/** A stand-in for `claude setup-token`: prints a link, reads a code, prints a token for the right one. */
function fakeCli(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'fake-claude-')), 'claude')
  writeFileSync(file, `#!/usr/bin/env node
process.stdout.write('Opening browser to sign in...\\r\\n\\u001b[2mBrowser didn\\u2019t open? Use the url below to sign in\\u001b[0m\\r\\n\\r\\nhttps://claude.com/cai/oauth/authorize?code=true&client_id=fixture&state=abc\\r\\n\\r\\nPaste code here if prompted > ')
let buffered = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffered += chunk
  if (!buffered.includes('\\n')) return
  const code = buffered.split('\\n')[0].trim()
  if (code === 'GOODCODE#abc') {
    process.stdout.write('\\r\\nYour OAuth token (valid for 1 year):\\r\\n\\r\\n${TOKEN}\\r\\n\\r\\nStore this token securely.\\r\\n')
    process.exit(0)
  }
  process.stdout.write('\\r\\nOAuth error: Invalid code\\r\\n')
  process.exit(1)
})
`)
  chmodSync(file, 0o755)
  return file
}

describe('sign-in output parsing', () => {
  it('shows only Anthropic links and finds the token through terminal escapes', () => {
    expect(findSignInLink('\u001b[2mUse the url:\u001b[0m\r\nhttps://claude.com/cai/oauth/authorize?code=true&state=x\r\n')).toBe('https://claude.com/cai/oauth/authorize?code=true&state=x')
    expect(findSignInLink('visit https://evil.example/claude.com\r\n')).toBeNull()
    expect(findSignInLink('https://claude.com.evil.example/x\r\n')).toBeNull()
    expect(findToken(`\u001b[1mtoken:\u001b[0m\r\n${TOKEN}\r\nStore it`)).toBe(TOKEN)
    expect(findToken('nothing yet')).toBeNull()
    expect(cleanCode(' GOODCODE#abc ')).toBe('GOODCODE#abc')
    expect(cleanCode('no')).toBeNull()
  })
})

describe('ClaudeSignIn with a fake CLI', () => {
  it('returns the link, takes the code once and returns the printed token', async () => {
    const signIn = new ClaudeSignIn({ cli: fakeCli(), startTimeoutMs: 10_000, completeTimeoutMs: 10_000 })
    const started = await signIn.start('o1')
    expect(started.url).toContain('https://claude.com/cai/oauth/authorize')
    await expect(signIn.complete('someone-else', started.id, 'GOODCODE#abc')).rejects.toMatchObject({ code: 'unknown_flow' })
    expect(await signIn.complete('o1', started.id, 'GOODCODE#abc')).toBe(TOKEN)
    await expect(signIn.complete('o1', started.id, 'GOODCODE#abc')).rejects.toBeInstanceOf(SignInError)
  }, 30_000)

  it('refuses a malformed code and reports a rejected one', async () => {
    const signIn = new ClaudeSignIn({ cli: fakeCli(), startTimeoutMs: 10_000, completeTimeoutMs: 10_000 })
    const first = await signIn.start('o1')
    await expect(signIn.complete('o1', first.id, 'x')).rejects.toMatchObject({ code: 'bad_code' })
    await expect(signIn.complete('o1', first.id, 'WRONGCODE#abc')).rejects.toMatchObject({ code: 'rejected' })
    await signIn.dispose()
  }, 30_000)

  it('says so when there is no CLI', async () => {
    const signIn = new ClaudeSignIn({ cli: '/nonexistent/claude', startTimeoutMs: 5_000 })
    await expect(signIn.start('o1')).rejects.toMatchObject({ code: 'no_link' })
  }, 15_000)
})

function row(id: string): SessionIndexRow {
  const now = new Date()
  return { id, ownerId: ownerId('test'), agentId: null, environmentId: null, projectId: null, dshSessionId: id, status: 'idle', lastError: null, model: 'm', reasoningEffort: null, body: null, createdAt: now, updatedAt: now }
}

const servers: Server[] = []
afterEach(async () => {
  setCodingHost(undefined)
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

async function gateway(options: { claudeCode: boolean; secretsKey?: string }) {
  const store = new MemoryStore()
  await store.ensureOwner(ownerId('test'))
  await store.sessions.insert(row('sess_a'))
  const ctx = { logger: { warn: vi.fn(), info: vi.fn() }, get: () => undefined } as unknown as Context
  const api = new AgentsGateway(ctx, openAuthenticator, '/v1', store, new SessionRegistry(), {
    ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-claude-code-spec')), new FakeSessionQuery()),
    ...(options.secretsKey === undefined ? {} : { secretsKey: options.secretsKey }),
    ...(options.claudeCode ? { coding: { tools: ['claude-code' as const], timeoutMs: 60_000, loginCli: fakeCli() } } : {}),
  })
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/agents`
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(origin + path, { method, headers: { 'openai-beta': 'agents=v1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, text: await res.text() }
  }
  return { call, store }
}

describe('Claude Code routes', () => {
  it('seals the token, never returns it, and signs out', async () => {
    const { call, store } = await gateway({ claudeCode: true, secretsKey: 'k'.repeat(48) })
    expect(JSON.parse((await call('GET', '/connectors/claude-code')).text)).toMatchObject({ enabled: true, configured: false })
    const started = JSON.parse((await call('POST', '/connectors/claude-code/sign-in')).text) as { id: string; url: string }
    expect(started.url).toContain('claude.com')
    const done = await call('POST', '/connectors/claude-code/sign-in/complete', { id: started.id, code: 'GOODCODE#abc' })
    expect(done.status).toBe(200)
    expect(done.text).not.toContain(TOKEN)
    expect(JSON.parse(done.text)).toMatchObject({ configured: true, updated_at: expect.any(Number) })
    expect((await call('GET', '/connectors/claude-code')).text).not.toContain(TOKEN)
    const row = await store.secrets.get(ownerId('test'), CLAUDE_CODE_SECRET)
    expect(JSON.stringify(row)).not.toContain(TOKEN)
    expect(JSON.parse((await call('DELETE', '/connectors/claude-code')).text)).toMatchObject({ configured: false })
    expect(await store.secrets.get(ownerId('test'), CLAUDE_CODE_SECRET)).toBeUndefined()
  }, 30_000)

  it('is off without the deployment switch and needs the secrets key', async () => {
    const off = await gateway({ claudeCode: false, secretsKey: 'k'.repeat(48) })
    expect(JSON.parse((await off.call('GET', '/connectors/claude-code')).text)).toMatchObject({ enabled: false, configured: false })
    expect((await off.call('POST', '/connectors/claude-code/sign-in')).status).toBe(404)
    const noKey = await gateway({ claudeCode: true })
    expect((await noKey.call('POST', '/connectors/claude-code/sign-in')).status).toBe(501)
  })
})

const run = (over: Partial<ExternalRun> = {}): ExternalRun => ({ id: 'run-1', object: 'external_run', session_id: 'sess_a', name: 'Claude Code', provider: 'claude-code', prompt: 'make HELLO2.md', status: 'running', created_at: 100, ...over })

describe('the helper as a synthetic subagent', () => {
  it('is recorded running then completed, served by /subagents and announced on the stream', async () => {
    const { call, store } = await gateway({ claudeCode: true, secretsKey: 'k'.repeat(48) })
    const registry = new SessionRegistry()
    const events: OAISessionEvent[] = []
    registry.subscribe('sess_a', event => { events.push(event) })
    const recorder = new ExternalRunRecorder({ store: () => store, registry, agentId: () => 'agent_x' })
    await recorder.record(ownerId('test'), run())
    await recorder.record(ownerId('test'), run({ status: 'completed', closed_at: 110, answer: 'Done: created HELLO2.md' }))
    expect(events.map(e => e.type)).toEqual([
      'agent.session.subagent.created', 'agent.session.subagent.updated', 'agent.session.subagent.item.done',
      'agent.session.subagent.item.done', 'agent.session.subagent.updated', 'agent.session.subagent.closed',
    ])
    const list = JSON.parse((await call('GET', '/sessions/sess_a/subagents')).text) as { data: Array<Record<string, unknown>> }
    expect(list.data).toHaveLength(1)
    expect(list.data[0]).toMatchObject({ id: 'run-1', name: 'Claude Code', provider: 'claude-code', status: 'closed', closed_at: 110 })
    const turns = JSON.parse((await call('GET', '/sessions/sess_a/subagents/run-1/turns')).text) as { data: Array<Record<string, unknown>> }
    expect(turns.data[0]).toMatchObject({ status: 'completed', subagent_id: 'run-1' })
    const items = JSON.parse((await call('GET', '/sessions/sess_a/subagents/run-1/items')).text) as { data: Array<{ role: string; content: Array<{ text: string }> }> }
    expect(items.data.map(i => i.content[0]!.text)).toEqual(['make HELLO2.md', 'Done: created HELLO2.md'])
  })

  it('emits each saved item once as steps arrive', async () => {
    const { call, store } = await gateway({ claudeCode: true, secretsKey: 'k'.repeat(48) })
    const registry = new SessionRegistry()
    const events: OAISessionEvent[] = []
    registry.subscribe('sess_a', event => { events.push(event) })
    const recorder = new ExternalRunRecorder({ store: () => store, registry, agentId: () => 'agent_x' })
    const steps: CodingStep[] = [
      { id: 'item_run-1_step_1', kind: 'tool_call', call_id: 'item_run-1_step_1', name: 'Bash', arguments: '{"command":"ls"}', at: 101 },
      { id: 'item_run-1_step_2', kind: 'tool_output', call_id: 'item_run-1_step_1', output: 'a.txt\n', at: 102 },
      { id: 'item_run-1_step_3', kind: 'message', text: 'working', at: 103 },
    ]
    await recorder.record(ownerId('test'), run())
    await recorder.record(ownerId('test'), run({ steps: steps.slice(0, 2) }))
    await recorder.record(ownerId('test'), run({ status: 'completed', closed_at: 110, answer: 'All done', steps }))
    const itemIds = events.flatMap(event => event.type === 'agent.session.subagent.item.done' ? [event.item.id] : [])
    expect(itemIds).toEqual(['item_run-1_user', 'item_run-1_step_1', 'item_run-1_step_2', 'item_run-1_step_3', 'item_run-1_answer'])
    expect(events.filter(event => event.type === 'agent.session.subagent.created')).toHaveLength(1)
    expect(events.map(event => event.type)).toEqual([
      'agent.session.subagent.created', 'agent.session.subagent.updated',
      'agent.session.subagent.item.done', 'agent.session.subagent.item.done', 'agent.session.subagent.item.done', 'agent.session.subagent.item.done', 'agent.session.subagent.item.done',
      'agent.session.subagent.updated', 'agent.session.subagent.closed',
    ])
    const items = JSON.parse((await call('GET', '/sessions/sess_a/subagents/run-1/items')).text) as { data: Array<{ id: string }> }
    expect(items.data.map(item => item.id)).toEqual(itemIds)
  })

  it('completes the call that started it once the call was answered', () => {
    const items = [
      { type: 'function_call', name: 'subagent_claude_code', call_id: 'c1', status: 'in_progress' },
      { type: 'function_call_output', call_id: 'c1' },
      { type: 'function_call', name: 'bash', call_id: 'c2', status: 'in_progress' },
      { type: 'function_call', name: 'subagent_claude_code', call_id: 'c3', status: 'in_progress' },
    ]
    expect(settleCodingCalls(items).map(i => (i as { status?: string }).status)).toEqual(['completed', undefined, 'in_progress', 'in_progress'])
  })
})

describe('Claude sign-in output', () => {
  it("reads the CLI's own OAuth error and never logs a token", () => {
    const out = "\u001b[2G\u2718 OAuth error: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.\r\r\n\r\r\n Press Enter to retry"
    expect(findCliError(out)).toBe("That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.")
    expect(redactedTail('token sk-ant-oat01-abcdefghijklmnopqrstuvwxyz done')).toBe('token sk-ant-[removed] done')
  })
})
