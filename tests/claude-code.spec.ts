/** Claude Code as a helper: sign-in, token sealing, per-run env, the synthetic subagent record, failure wording, the editor choice. */
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { setClaudeCodeHost, CLAUDE_CODE_SECRET } from '../src/claude-code/host.ts'
import { settleClaudeCodeCalls, type ClaudeCodeStep, type ExternalRun } from '../src/claude-code/runs.ts'
import { agentUsesClaudeCode, ExternalRunRecorder } from '../src/claude-code/service.ts'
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
  setClaudeCodeHost(undefined)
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
    ...(options.claudeCode ? { claudeCode: { settings: { command: 'claude', version: '2.1.332', timeoutMs: 60_000 }, loginCli: fakeCli() } } : {}),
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
    const steps: ClaudeCodeStep[] = [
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
    expect(settleClaudeCodeCalls(items).map(i => (i as { status?: string }).status)).toEqual(['completed', undefined, 'in_progress', 'in_progress'])
  })
})

describe('choosing it per agent', () => {
  it('needs the subagents switch; then Any includes it, Choose only when picked, Off never', () => {
    const on = { multi_agent: { enabled: true } }
    expect(agentUsesClaudeCode({})).toBe(false)
    expect(agentUsesClaudeCode({ delegation: { mode: 'any', agent_ids: [] } })).toBe(false)
    expect(agentUsesClaudeCode(on)).toBe(true)
    expect(agentUsesClaudeCode({ ...on, delegation: { mode: 'any', agent_ids: [] } })).toBe(true)
    expect(agentUsesClaudeCode({ ...on, delegation: { mode: 'choose', agent_ids: ['a'] } })).toBe(false)
    expect(agentUsesClaudeCode({ ...on, delegation: { mode: 'choose', agent_ids: ['claude-code'] } })).toBe(true)
    expect(agentUsesClaudeCode({ ...on, delegation: { mode: 'off', agent_ids: [] } })).toBe(false)
  })
})

describe('the sandbox wrapper', () => {
  beforeEach(() => { vi.resetModules() })

  /** A class instance like the SSH sandbox handle: prototype methods must survive the stdout tap. */
  class FakeHandle {
    terminate = vi.fn()
    waitForExit = vi.fn(async () => true)
    constructor(
      readonly stdout: NodeJS.ReadableStream,
      readonly stderr: NodeJS.ReadableStream,
      readonly done: Promise<{ exitCode: number | null }>,
    ) {}
  }

  const STEP_STDOUT = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt\n', is_error: false }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Final answer' }] } }),
  ].join('\n') + '\n'

  /** Loads the wrapper with DSH's provider replaced by one that spawns `claude` once and answers. */
  async function wrapper(stopReason: string, diagnostic?: string, opts: { stdout?: string; answer?: string; preflightFail?: boolean; classHandle?: boolean } = {}) {
    const spawns: Array<{ argv: readonly string[]; env?: NodeJS.ProcessEnv; cwd: string }> = []
    const out: Array<NodeJS.ReadableStream | undefined> = []
    const handles: unknown[] = []
    const warn = vi.fn()
    let provider: { start(request: unknown): Promise<{ id: string; result: Promise<unknown> }> } | undefined
    vi.doMock('@deepseek-ai/dsh-subagent-claude-code', () => ({
      apply: (shim: { subprocess: { spawn(spec: unknown): unknown }; subagents: { registerProvider(p: unknown): void } }) => {
        shim.subagents.registerProvider({
          name: 'p',
          start: (request: { cwd: string }) => {
            const child = shim.subprocess.spawn({ argv: ['/host/claude', '--no-session-persistence', '--print'], cwd: request.cwd, env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' } }) as { stdout?: NodeJS.ReadableStream } | undefined
            handles.push(child)
            out.push(child?.stdout)
            return Promise.resolve({ id: 'run-9', result: Promise.resolve({ output: [{ type: 'text', text: opts.answer ?? 'All done' }], stopReason, ...(diagnostic === undefined ? {} : { diagnostic }) }) })
          },
        })
      },
    }))
    const { apply } = await import('../src/sandbox/claude-code.ts')
    const recorded: ExternalRun[] = []
    setClaudeCodeHost({
      settings: { command: 'claude', version: '2.1.332', timeoutMs: 60_000 },
      token: o => Promise.resolve(o === 'o1' ? TOKEN : undefined),
      record: (_owner, r) => { recorded.push(structuredClone(r)); return Promise.resolve() },
    })
    const ctx = {
      logger: { warn },
      subagents: { registerProvider: (p: typeof provider) => { provider = p; return () => undefined } },
      subprocess: {
        spawn: (spec: { argv: readonly string[]; env?: NodeJS.ProcessEnv; cwd: string }) => {
          spawns.push(spec)
          if (opts.preflightFail === true && spec.argv[0] === 'bash' && spec.argv[1] === '-lc') {
            return { stdout: Readable.from([]), stderr: Readable.from([]), done: Promise.resolve({ exitCode: 1 }) }
          }
          const stdout = opts.stdout === undefined ? Readable.from([]) : Readable.from([Buffer.from(opts.stdout, 'utf8')])
          const stderr = Readable.from([])
          const done = Promise.resolve({ exitCode: 0 })
          return opts.classHandle === true ? new FakeHandle(stdout, stderr, done) : { stdout, stderr, done }
        },
      },
    }
    return { apply: (owner: string) => { apply(ctx as unknown as Context, { providerName: 'p', owner }); return provider! }, spawns, recorded, out, handles, warn }
  }

  const request = { cwd: '/workspace', signal: new AbortController().signal, prompt: [{ type: 'text', text: 'make HELLO2.md' }], parent: { session: { id: 'sess_a' } } }

  it('gives the token to the Claude process only, and records running then completed', async () => {
    const w = await wrapper('completed')
    const provider = w.apply('o1')
    const handle = await provider.start(request)
    await handle.result
    await vi.waitFor(() => { expect(w.recorded.map(r => r.status)).toEqual(['running', 'completed']) })
    const claude = w.spawns.find(s => s.argv.join(' ').includes('exec claude'))!
    expect(claude.env?.['CLAUDE_CODE_OAUTH_TOKEN']).toBe(TOKEN)
    expect(claude.cwd).toBe('/workspace')
    // The preflight commands (CLI check) never carry it.
    expect(w.spawns.filter(s => s !== claude).every(s => s.env?.['CLAUDE_CODE_OAUTH_TOKEN'] === undefined)).toBe(true)
    expect(w.recorded[1]).toMatchObject({ id: 'run-9', session_id: 'sess_a', name: 'Claude Code', prompt: 'make HELLO2.md', answer: 'All done' })
    expect(JSON.stringify(w.recorded)).not.toContain(TOKEN)
  })

  it('taps stdout steps, removes persistence suppression, and records a resumable session id', async () => {
    const w = await wrapper('completed', undefined, { stdout: STEP_STDOUT, answer: 'Final answer' })
    const handle = await w.apply('o1').start(request)
    let forwarded = ''
    for await (const chunk of w.out[0]!) forwarded += String(chunk)
    expect(forwarded).toBe(STEP_STDOUT)
    await handle.result
    await vi.waitFor(() => { expect(w.recorded.at(-1)?.status).toBe('completed') })
    const claude = w.spawns.find(s => s.argv.join(' ').includes('exec claude'))!
    const sessionArgs = claude.argv.filter(a => String(a).startsWith('--session-id='))
    expect(claude.argv).not.toContain('--no-session-persistence')
    expect(sessionArgs).toHaveLength(1)
    const sessionArg = sessionArgs[0]!
    expect(sessionArg).toMatch(/^--session-id=[0-9a-f-]{36}$/u)
    const transcriptId = String(sessionArg).slice('--session-id='.length)
    expect(w.recorded[0]!.transcript_id).toBe(transcriptId)
    expect(w.recorded.at(-1)).toMatchObject({ transcript_id: transcriptId, status: 'completed' })
    expect(w.recorded.at(-1)?.answer).toBeUndefined()
    expect(w.recorded.at(-1)?.steps?.map(step => step.kind)).toEqual(['tool_call', 'tool_output', 'message'])
    expect(w.recorded.at(-1)?.steps?.at(-1)).toMatchObject({ text: 'Final answer' })
    expect(JSON.stringify(w.recorded)).not.toContain(TOKEN)
  })

  it('keeps the subprocess handle and its teardown methods when tapping stdout', async () => {
    const w = await wrapper('completed', undefined, { stdout: STEP_STDOUT, answer: 'All done', classHandle: true })
    const handle = await w.apply('o1').start(request)
    const spawned = w.handles[0] as FakeHandle
    expect(spawned).toBeInstanceOf(FakeHandle)
    expect(spawned.terminate).toBeTypeOf('function')
    expect(spawned.waitForExit).toBeTypeOf('function')
    await handle.result
    await vi.waitFor(() => { expect(w.recorded.at(-1)?.status).toBe('completed') })
  })

  it('logs malformed stdout and still completes the run', async () => {
    const w = await wrapper('completed', undefined, { stdout: `not json\n${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } })}\n`, answer: 'ok' })
    const handle = await w.apply('o1').start(request)
    await expect(handle.result).resolves.toMatchObject({ stopReason: 'completed' })
    await vi.waitFor(() => { expect(w.recorded.at(-1)?.status).toBe('completed') })
    expect(w.warn.mock.calls.some(call => String(call[0]).includes('malformed stdout'))).toBe(true)
    expect(w.warn.mock.calls.some(call => String(call[0]).includes('not json'))).toBe(false)
    expect(w.recorded.at(-1)?.steps?.map(step => step.kind)).toEqual(['message'])
  })

  it('records nothing and exposes no transcript id when preflight fails', async () => {
    const w = await wrapper('completed', undefined, { preflightFail: true })
    await expect(w.apply('o1').start(request)).rejects.toThrow(/installing it failed/u)
    expect(w.recorded).toEqual([])
    expect(w.spawns.some(s => s.argv.join(' ').includes('exec claude'))).toBe(false)
  })

  it('records a readable reason when the run fails', async () => {
    const w = await wrapper('error', 'Product subagent failure (product: Claude Code; stage: process; category: process; exit code: 1)')
    const handle = await w.apply('o2').start({ cwd: '/workspace', signal: new AbortController().signal, prompt: [{ type: 'text', text: 'x' }], parent: { session: { id: 'sess_a' } } })
    await handle.result
    await vi.waitFor(() => { expect(w.recorded.at(-1)?.status).toBe('failed') })
    expect(w.recorded.at(-1)?.error).toContain('sign in under Settings')
    expect(w.recorded.at(-1)?.answer).toBeUndefined()
  })

  it('explains the usual failures', async () => {
    const { explainFailure } = await import('../src/sandbox/claude-code.ts')
    const facts = { signedIn: true, timedOut: false, timeoutMs: 1_200_000 }
    expect(explainFailure('aborted', undefined, { ...facts, timedOut: true })).toBe('Claude Code timed out after 20 min and was stopped.')
    expect(explainFailure('error', 'x (exit code: 127)', facts)).toContain('not installed')
    expect(explainFailure('error', 'x (exit code: 1)', facts)).toContain('may have expired')
  })
})

describe('Claude sign-in output', () => {
  it("reads the CLI's own OAuth error and never logs a token", () => {
    const out = "\u001b[2G\u2718 OAuth error: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.\r\r\n\r\r\n Press Enter to retry"
    expect(findCliError(out)).toBe("That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.")
    expect(redactedTail('token sk-ant-oat01-abcdefghijklmnopqrstuvwxyz done')).toBe('token sk-ant-[removed] done')
  })
})
