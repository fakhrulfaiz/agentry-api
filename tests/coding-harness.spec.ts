/**
 * `GET /agents/harnesses` and the owner's own ACP agents: list, CRUD on the memory and SQLite stores (the secrets
 * contract covers Postgres), sealed environment, and the check against the fake ACP agent.
 */
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { checkAcpCommand, type AcpCheckInput, type AcpCheckResult } from '../src/coding/acp-check.ts'
import { realAcpSpawn } from '../src/coding/acp.ts'
import { CustomAgents } from '../src/coding/custom-agents.ts'
import { isCliTool, readCliModels, type CliModelsInput } from '../src/coding/cli-models.ts'
import { HarnessApi, type HarnessDeps } from '../src/coding/harness-routes.ts'
import { buildHarnesses } from '../src/coding/harness.ts'
import type { CodingTool } from '../src/coding/routes.ts'
import { matchRoute } from '../src/http.ts'
import { OwnerSecrets } from '../src/secrets/owner-secrets.ts'
import type { Store } from '../src/store/store.ts'
import { openSqliteStore } from '../src/store/sqlite/open.ts'
import { MemoryStore } from './support/memory-store.ts'
import { SpecValidator } from './support/openapi.ts'

const FAKE = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url))
const spec = new SpecValidator()
const matches = (method: string, template: string, response: { status: number; body: unknown }): void => { expect(spec.response(method, template, response.status, response.body), `${method} ${template} -> ${String(response.status)}`).toEqual([]) }
const SECRET_VALUE = 'sk-live-ENV_VALUE_MUST_NOT_LEAK'

/** A sandbox that adds no fence (its real behaviour is tested in coding-acp-confine.spec.ts). */
const passthrough = { confine: async (argv: readonly string[]) => ({ argv: [...argv] }) }

const servers: Server[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))) })

const tools: CodingTool[] = [
  { id: 'claude-code', name: 'Claude Code', signed_in: true, sign_in: 'code', updated_at: 1, model: null, plan: [], plan_seen_at: null },
  { id: 'codex', name: 'Codex', signed_in: false, sign_in: 'device', updated_at: null, model: null, plan: [], plan_seen_at: null },
  { id: 'gemini', name: 'Gemini CLI', signed_in: false, sign_in: 'terminal', updated_at: null, model: null, plan: [], plan_seen_at: null, protocol: 'acp', installed: false, command: 'gemini', install_command: 'npm install -g @google/gemini-cli' },
]

async function harness(store: Store, options: { key?: string | undefined; checkOptions?: object; noSandbox?: boolean; tools?: CodingTool[]; check?: (input: AcpCheckInput) => Promise<AcpCheckResult> } & Pick<HarnessDeps, 'cli' | 'cliModels'> = {}) {
  for (const who of ['test', 'other']) await store.ensureOwner(ownerId(who))
  const secrets = new OwnerSecrets({ key: 'key' in options ? options.key : 'k'.repeat(32), store: () => store, warn: () => undefined })
  const customAgents = new CustomAgents(secrets)
  const api = new HarnessApi({
    customAgents,
    mayRunHere: owner => owner !== 'other',
    tools: async () => options.tools ?? tools,
    ...(options.check === undefined ? {} : { check: options.check }),
    ...(options.cli === undefined ? {} : { cli: options.cli }),
    ...(options.cliModels === undefined ? {} : { cliModels: options.cliModels }),
    models: async () => [{ id: 'deepseek-chat', label: 'deepseek-chat', available: true }, { id: 'gpt-x', label: 'gpt-x', available: false, reason: 'No API key for OpenAI' }],
    confine: () => options.noSandbox === true ? undefined : passthrough,
    checkOptions: { timeoutMs: 5000, ...options.checkOptions },
  })
  const routes = api.routes()
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://x')
      const who = String(req.headers['x-owner'] ?? 'test')
      for (const route of routes) {
        if (route.method !== req.method) continue
        const params = matchRoute(route.pattern, url.pathname)
        if (params !== null) { await route.handler(req, res, url, params, { owner: ownerId(who), roles: new Set() }); return }
      }
      res.statusCode = 404
      res.end('no route')
    })()
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  const seen: string[] = []
  const call = async (method: string, path: string, body?: unknown, who = 'test') => {
    const res = await fetch(origin + path, { method, headers: { 'x-owner': who, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const text = await res.text()
    seen.push(text)
    return { status: res.status, body: text === '' ? undefined : JSON.parse(text) as any }
  }
  return { call, seen, store }
}

const stores: Array<[string, () => Promise<Store>]> = [
  ['memory', () => Promise.resolve(new MemoryStore())],
  ['sqlite', () => openSqliteStore(':memory:')],
]

describe.each(stores)('custom ACP agents on the %s store', (_name, open) => {
  it('adds, lists, changes and removes an agent, and never returns an environment value', async () => {
    const h = await harness(await open())
    const created = await h.call('POST', '/agents/coding-agents', { name: ' Mine ', command: 'my-agent', args: ['--acp'], env: { MY_API_KEY: SECRET_VALUE } })
    expect(created).toMatchObject({ status: 200, body: { name: 'Mine', command: 'my-agent', args: ['--acp'], env_names: ['MY_API_KEY'], check: null } })
    matches('POST', '/v1/agents/coding-agents', created)
    const id = created.body.id as string
    const listed = await h.call('GET', '/agents/coding-agents')
    expect(listed.body.data).toHaveLength(1)
    matches('GET', '/v1/agents/coding-agents', listed)
    // Only the signed-in owner sees it.
    expect((await h.call('GET', '/agents/coding-agents', undefined, 'other')).body.data).toEqual([])
    // A null value keeps the stored secret; a new name is added.
    const changed = await h.call('POST', `/agents/coding-agents/${id}`, { name: 'Renamed', env: { MY_API_KEY: null, OTHER: 'x' } })
    expect(changed).toMatchObject({ status: 200, body: { name: 'Renamed', env_names: ['MY_API_KEY', 'OTHER'] } })
    matches('POST', '/v1/agents/coding-agents/{agent_id}', changed)
    expect((await h.call('POST', `/agents/coding-agents/${id}`, { name: 'x' }, 'other')).status).toBe(404)
    const removed = await h.call('DELETE', `/agents/coding-agents/${id}`)
    expect(removed.status).toBe(200)
    matches('DELETE', '/v1/agents/coding-agents/{agent_id}', removed)
    expect((await h.call('DELETE', `/agents/coding-agents/${id}`)).status).toBe(404)
    expect((await h.call('GET', '/agents/coding-agents')).body.data).toEqual([])
    expect(h.seen.join('\n')).not.toContain(SECRET_VALUE)
  })

  it('checks a saved agent with the fake ACP agent, keeps the answer, and feeds the harness list', async () => {
    const h = await harness(await open())
    const created = await h.call('POST', '/agents/coding-agents', { name: 'Fake', command: process.execPath, args: [FAKE, 'config'], env: { MY_API_KEY: SECRET_VALUE } })
    const id = created.body.id as string
    const checked = await h.call('POST', `/agents/coding-agents/${id}/check`)
    expect(checked).toMatchObject({ status: 200, body: { ok: true, models_state: 'confirmed', models: [{ id: 'fast', label: 'Fast' }, { id: 'smart', label: 'Smart One' }] } })
    matches('POST', '/v1/agents/coding-agents/{agent_id}/check', checked)
    const stored = (await h.call('GET', '/agents/coding-agents')).body.data[0]
    expect(stored.check).toMatchObject({ ok: true, models_state: 'confirmed' })
    const harnesses = await h.call('GET', '/agents/harnesses')
    const mine = harnesses.body.data.find((entry: { id: string }) => entry.id === `coding:custom:${id}`)
    expect(mine).toMatchObject({ kind: 'coding', available: true, where: ['desktop'], source: 'custom', models_state: 'confirmed', models: [{ id: 'fast' }, { id: 'smart' }] })
    // Changing the program forgets the check.
    await h.call('POST', `/agents/coding-agents/${id}`, { args: [FAKE, 'ok'] })
    expect((await h.call('GET', '/agents/coding-agents')).body.data[0].check).toBeNull()
    expect(h.seen.join('\n')).not.toContain(SECRET_VALUE)
  })
})

describe('harness list', () => {
  it('counts the person\'s own sign-in on this computer, and tells not installed from not signed in', () => {
    const tool = (over: Partial<CodingTool>): CodingTool => ({ id: 'codex', name: 'Codex', signed_in: false, sign_in: 'device', updated_at: null, model: null, plan: [], plan_seen_at: null, ...over })
    const entry = (over: Partial<CodingTool>) => buildHarnesses([], [tool(over)], [])[1]
    expect(entry({ installed: true, signed_in_here: true })).toMatchObject({ available: true })
    expect(entry({ installed: true, signed_in_here: false })).toMatchObject({ available: false, reason: 'Codex is not signed in' })
    expect(entry({ installed: false, signed_in_here: false })).toMatchObject({ available: false, reason: 'Codex is not installed on this computer' })
  })

  it('lists Agentry first, then the coding tools with where they run, then custom agents', async () => {
    const h = await harness(new MemoryStore())
    const res = await h.call('GET', '/agents/harnesses')
    expect(res.status).toBe(200)
    matches('GET', '/v1/agents/harnesses', res)
    const ids = res.body.data.map((entry: { id: string }) => entry.id)
    expect(ids).toEqual(['api', 'coding:claude-code', 'coding:codex', 'coding:gemini'])
    const [api, claude, codex, gemini] = res.body.data
    expect(api).toMatchObject({ kind: 'api', available: true, where: ['desktop', 'sandbox'], models: [{ id: 'deepseek-chat', label: 'deepseek-chat' }, { id: 'gpt-x', blocked: true, reason: 'No API key for OpenAI' }] })
    expect(claude).toMatchObject({ available: true, where: ['desktop', 'sandbox'], source: 'preset' })
    expect(codex).toMatchObject({ available: false, reason: 'Codex is not signed in' })
    expect(gemini).toMatchObject({ available: false, where: ['desktop'], install: { command: 'npm install -g @google/gemini-cli' }, reason: 'Gemini CLI is not installed on this computer' })
  })
})

describe('check', () => {
  it('refuses shell strings, an empty command, bad arguments and blocked variable names', async () => {
    const h = await harness(new MemoryStore())
    for (const body of [
      { name: 'a', command: '' },
      { name: 'a', command: 'agent --acp' },
      { name: 'a', command: 'agent; rm -rf /' },
      { name: 'a', command: 'agent', args: 'x' },
      { name: 'a', command: 'agent', args: [1] },
      { name: 'a', command: 'agent', env: { AGENTRY_API_KEY: 'x' } },
      { name: 'a', command: 'agent', env: { 'BAD NAME': 'x' } },
      { name: '', command: 'agent' },
    ]) {
      const res = await h.call('POST', '/agents/coding-agents', body)
      expect(res, JSON.stringify(body)).toMatchObject({ status: 400 })
      matches('POST', '/v1/agents/coding-agents', res)
    }
    expect((await h.call('POST', '/agents/coding-agents/check', { command: 'a b' })).status).toBe(400)
  })

  it('says the program was not found, needs a sign-in, failed, or timed out', async () => {
    const h = await harness(new MemoryStore(), { checkOptions: { timeoutMs: 600 } })
    // Someone who may not start programs on this machine: nothing is started, saved or not.
    const refused = await h.call('POST', '/agents/coding-agents/check', { command: process.execPath, args: [FAKE] }, 'other')
    expect(refused).toMatchObject({ status: 200, body: { ok: false, error: 'Only an admin can start a program on this server.' } })
    matches('POST', '/v1/agents/coding-agents/check', refused)
    const missing = await h.call('POST', '/agents/coding-agents/check', { command: '/no/such/program-xyz' })
    expect(missing).toMatchObject({ status: 200, body: { ok: false, error: expect.stringContaining('not found') } })
    matches('POST', '/v1/agents/coding-agents/check', missing)
    const auth = await h.call('POST', '/agents/coding-agents/check', { command: process.execPath, args: [FAKE, 'auth'] })
    expect(auth.body).toMatchObject({ ok: false, needs_sign_in: true, models_state: 'signedOut' })
    const crash = await h.call('POST', '/agents/coding-agents/check', { command: process.execPath, args: ['-e', 'process.stderr.write("boom\\n"); process.exit(2)'] })
    expect(crash.body).toMatchObject({ ok: false, models_state: 'failed' })
    expect(crash.body.error).toContain('exit code 2')
    const hang = await h.call('POST', '/agents/coding-agents/check', { command: process.execPath, args: ['-e', 'setInterval(() => undefined, 1000)'] })
    expect(hang.body).toMatchObject({ ok: false, models_state: 'timedOut' })
  })

  it('gives the agent the person\'s own variables but no Agentry setting from the API', async () => {
    const h = await harness(new MemoryStore(), { checkOptions: { source: { PATH: process.env['PATH'], AGENTRY_SECRETS_KEY: 'api-secret' } } })
    const res = await h.call('POST', '/agents/coding-agents/check', { command: process.execPath, args: [FAKE, 'ok'], env: { MY_API_KEY: SECRET_VALUE } })
    expect(res.body.ok).toBe(true)
    expect(JSON.stringify(res.body)).not.toContain(SECRET_VALUE)
  })

  it('says so, and starts nothing, when the write-fence sandbox is not available', async () => {
    const h = await harness(new MemoryStore(), { noSandbox: true })
    const res = await h.call('POST', '/agents/coding-agents/check', { command: process.execPath, args: [FAKE, 'ok'] })
    expect(res.body).toMatchObject({ ok: false, error: expect.stringContaining('not started') })
    expect(res.body.error).toContain('sandbox')
  })

  it('answers 501 for saving without secrets.key but still checks', async () => {
    const h = await harness(new MemoryStore(), { key: undefined })
    expect((await h.call('POST', '/agents/coding-agents', { name: 'a', command: 'agent' })).status).toBe(501)
    expect((await h.call('GET', '/agents/coding-agents')).body).toMatchObject({ data: [], secrets_enabled: false })
    expect((await h.call('POST', '/agents/coding-agents/check', { command: process.execPath, args: [FAKE, 'ok'] })).body.ok).toBe(true)
  })
})

describe('models of a preset ACP tool', () => {
  const opencode = (installed: boolean): CodingTool => ({ id: 'opencode', name: 'OpenCode', signed_in: installed, sign_in: 'terminal', updated_at: null, model: null, plan: [], plan_seen_at: null, protocol: 'acp', installed, command: 'opencode' })

  it('finds, keeps and refreshes the models, and feeds the harness list', async () => {
    let starts = 0
    const check = async (input: AcpCheckInput): Promise<AcpCheckResult> => { starts += 1; expect(input.command).toBe('opencode'); return await checkAcpCommand({ ...input, command: process.execPath, args: [FAKE, 'config'] }) }
    const h = await harness(new MemoryStore(), { tools: [opencode(true)], check })
    const first = await h.call('POST', '/agents/coding-tools/opencode/models')
    expect(first).toMatchObject({ status: 200, body: { ok: true, models_state: 'confirmed', models: [{ id: 'fast', label: 'Fast' }, { id: 'smart', label: 'Smart One' }] } })
    matches('POST', '/v1/agents/coding-tools/{tool}/models', first)
    await h.call('POST', '/agents/coding-tools/opencode/models')
    expect(starts).toBe(1)
    await h.call('POST', '/agents/coding-tools/opencode/models?refresh=1')
    expect(starts).toBe(2)
    const listed = await h.call('GET', '/agents/harnesses')
    expect(listed.body.data.find((entry: { id: string }) => entry.id === 'coding:opencode')).toMatchObject({ models_state: 'confirmed', default_model: 'Fast', models: [{ id: 'fast' }, { id: 'smart' }] })
  })

  it('answers ok false when not installed or signed out, and 404 for another tool', async () => {
    const missing = await (await harness(new MemoryStore(), { tools: [opencode(false)] })).call('POST', '/agents/coding-tools/opencode/models')
    expect(missing).toMatchObject({ status: 200, body: { ok: false, models: [], error: expect.stringContaining('not installed') } })
    const check = async (input: AcpCheckInput): Promise<AcpCheckResult> => await checkAcpCommand({ ...input, command: process.execPath, args: [FAKE, 'auth'] })
    const h = await harness(new MemoryStore(), { tools: [opencode(true)], check })
    expect((await h.call('POST', '/agents/coding-tools/opencode/models')).body).toMatchObject({ ok: false, needs_sign_in: true, models_state: 'signedOut', models: [] })
    expect((await h.call('POST', '/agents/coding-tools/nothing/models')).status).toBe(404)
  })
})

const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-model-cli.mjs', import.meta.url))
/** The real look, at a stand-in program that speaks both protocols (`mode` is its first argument). */
const fakeCli = (mode: string, seen: CliModelsInput[] = []) => async (input: CliModelsInput): Promise<AcpCheckResult> => {
  seen.push(input)
  return await readCliModels({ timeoutMs: 1500, ...input, path: process.execPath, spawn: (path, args, options) => realAcpSpawn(path, [FAKE_CLI, mode, ...args], options) })
}

describe('models of Claude Code and Codex', () => {
  const signedInHere = tools.filter(tool => isCliTool(tool.id)).map((tool): CodingTool => ({ ...tool, installed: true, signed_in_here: true }))
  const cli: HarnessDeps['cli'] = async () => ({ path: 'the-program' })

  it('lists them with the default in words, looks once, and feeds the harness list', async () => {
    const seen: CliModelsInput[] = []
    const h = await harness(new MemoryStore(), { tools: signedInHere, cli, cliModels: fakeCli('ok', seen) })
    const [claude] = await Promise.all([h.call('POST', '/agents/coding-tools/claude-code/models'), h.call('POST', '/agents/coding-tools/claude-code/models')])
    expect(claude.body).toEqual({ ok: true, models_state: 'confirmed', default_model: 'Haiku 9', models: [{ id: 'opus', label: 'Opus 9' }, { id: 'claude-haiku-9[1m]', label: 'Haiku 9' }] })
    matches('POST', '/v1/agents/coding-tools/{tool}/models', claude)
    const codex = await h.call('POST', '/agents/coding-tools/codex/models')
    expect(codex.body).toMatchObject({ ok: true, default_model: 'GPT-9', models: [{ id: 'gpt-9', label: 'GPT-9' }, { id: 'gpt-9-mini', label: 'GPT-9 mini' }] })
    expect(seen.map(input => [input.tool, input.credential])).toEqual([['claude-code', undefined], ['codex', undefined]])
    const listed = await h.call('GET', '/agents/harnesses')
    matches('GET', '/v1/agents/harnesses', listed)
    expect(listed.body.data.find((entry: { id: string }) => entry.id === 'coding:claude-code')).toMatchObject({ default_model: 'Haiku 9', models: [{ id: 'opus' }, { id: 'claude-haiku-9[1m]' }] })
  })

  it('lists the commands of the program from the same look, without those Agentry has its own way for', async () => {
    const seen: CliModelsInput[] = []
    const h = await harness(new MemoryStore(), { tools: signedInHere, cli, cliModels: fakeCli('ok', seen) })
    const [commands] = await Promise.all([h.call('GET', '/agents/coding-tools/claude-code/commands'), h.call('POST', '/agents/coding-tools/claude-code/models')])
    matches('GET', '/v1/agents/coding-tools/{tool}/commands', commands)
    expect(commands.body.data).toEqual([
      expect.objectContaining({ name: 'plan', input_hint: 'task', source: 'builtin' }),
      { name: 'compact', description: 'Free up context', input_hint: '<instructions>', source: 'builtin' },
      { name: 'my-notes', description: 'Tidies notes', source: 'user' },
    ])
    expect(seen).toHaveLength(1)
    expect((await h.call('GET', '/agents/coding-tools/codex/commands')).body).toEqual({ object: 'list', data: [] })
    expect((await h.call('GET', '/agents/coding-tools/nothing/commands')).status).toBe(404)
  })

  it('uses the stored sign-in on a server, in a home that is gone afterwards, and never gives Codex its refresh token', async () => {
    const stored = [{ ...tools[0]! }, { ...tools[1]!, signed_in: true, updated_at: 5 }]
    const credential = JSON.stringify({ tokens: { access_token: 'access', refresh_token: 'REFRESH_MUST_STAY' } })
    const h = await harness(new MemoryStore(), { tools: stored, cli: async (_owner, tool) => ({ path: 'the-program', credential: tool === 'codex' ? credential : 'claude-token' }), cliModels: fakeCli('home') })
    // The stand-in answers with what it was given: the token's variable, the sign-in file, and its home as the default model.
    const claude = (await h.call('POST', '/agents/coding-tools/claude-code/models')).body
    expect(claude.models.map((model: { id: string }) => model.id)).toContain('claude-token')
    const codex = (await h.call('POST', '/agents/coding-tools/codex/models')).body
    expect(codex.models[0].label).toBe(JSON.stringify({ tokens: { access_token: 'access', refresh_token: '' } }))
    for (const home of [claude.default_model, codex.default_model]) {
      expect(home).toContain('agentry-models-')
      expect(existsSync(home)).toBe(false)
    }
  })

  it('says signed out, failed and timed out, and looks again next time', async () => {
    const seen: CliModelsInput[] = []
    let mode = 'ended'
    const h = await harness(new MemoryStore(), { tools: signedInHere, cli, cliModels: input => fakeCli(mode, seen)(input) })
    const ended = await h.call('POST', '/agents/coding-tools/codex/models')
    expect(ended.body).toMatchObject({ ok: false, needs_sign_in: true, models_state: 'signedOut', models: [{ id: 'gpt-9' }, { id: 'gpt-9-mini' }] })
    mode = 'crash'
    expect((await h.call('POST', '/agents/coding-tools/codex/models')).body).toMatchObject({ ok: false, models_state: 'failed', models: [] })
    mode = 'hang'
    expect((await h.call('POST', '/agents/coding-tools/codex/models')).body).toMatchObject({ ok: false, models_state: 'timedOut' })
    expect(seen).toHaveLength(3)
    const out = await harness(new MemoryStore(), { tools: [tools[1]!], cli, cliModels: fakeCli('ok', seen) })
    expect((await out.call('POST', '/agents/coding-tools/codex/models')).body).toMatchObject({ ok: false, models_state: 'signedOut', needs_sign_in: true })
    expect(seen).toHaveLength(3)
  })
})
