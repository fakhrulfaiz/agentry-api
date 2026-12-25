import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { VaultRoutes } from '../src/gateway/vault.ts'
import { takeSecretOutcome } from '../src/secrets/secret-outcomes.ts'
import { mountSecretRequest, runSecretRequest, secretRequestProblem, secretRequestReason } from '../src/mount-secret-request.ts'
import { OwnerSecrets } from '../src/secrets/owner-secrets.ts'
import { Vault, VaultError } from '../src/secrets/vault.ts'
import { envFile, invalidateSandbox, mountVaultSession, SecretMasker, secretFiles, setVaultSandboxRunner, writeScript } from '../src/secrets/vault-session.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('owner-a')
const B = ownerId('owner-b')
const KEY = 'k'.repeat(48)

async function setup(key: string | undefined = KEY) {
  const store = new MemoryStore()
  await store.ensureOwner(A)
  await store.ensureOwner(B)
  const secrets = new OwnerSecrets({ key, store: () => store, warn: () => undefined })
  const vault = new Vault(secrets, async (_owner, id) => id === 'agent-1' || id === 'agent-2')
  return { store, vault }
}

describe('Vault', () => {
  it('creates, lists without values, changes and deletes', async () => {
    const { vault } = await setup()
    await vault.put(A, 'GITHUB_TOKEN', { value: 'ghp_secret_value_1', note: 'repo access' })
    const listed = await vault.list(A)
    expect(listed).toEqual([expect.objectContaining({ name: 'GITHUB_TOKEN', note: 'repo access', agents: 'all', last4: 'ue_1' })])
    expect(JSON.stringify(listed)).not.toContain('ghp_secret_value_1')
    await vault.put(A, 'GITHUB_TOKEN', { agents: ['agent-1'] })
    expect((await vault.list(A))[0]).toMatchObject({ agents: ['agent-1'], note: 'repo access' })
    expect(await vault.granted(A, 'agent-1')).toEqual([{ name: 'GITHUB_TOKEN', note: 'repo access', value: 'ghp_secret_value_1' }])
    expect(await vault.granted(A, 'agent-2')).toEqual([])
    expect([await vault.grantedNames(A, 'agent-1'), await vault.grantedNames(A, 'agent-2')]).toEqual([['GITHUB_TOKEN'], []])
    expect(await vault.remove(A, 'GITHUB_TOKEN')).toBe(true)
    expect(await vault.list(A)).toEqual([])
  })

  it('keeps a login: site and username shown, password never, parts changeable alone', async () => {
    const { vault } = await setup()
    await vault.put(A, 'HN_LOGIN', { kind: 'login', site: 'https://News.YCombinator.com/login', username: 'fakhrul', password: 'hunter2-pass', note: 'hn' })
    const listed = await vault.list(A)
    expect(listed[0]).toMatchObject({ name: 'HN_LOGIN', kind: 'login', site: 'news.ycombinator.com', username: 'fakhrul', last4: '' })
    expect(JSON.stringify(listed)).not.toContain('hunter2')
    await vault.put(A, 'HN_LOGIN', { username: 'other' })
    expect(await vault.granted(A, 'agent-1')).toEqual([expect.objectContaining({ value: 'hunter2-pass', login: { site: 'news.ycombinator.com', username: 'other' } })])
    await vault.put(A, 'HN_LOGIN', { password: 'new-pass-123' })
    expect((await vault.granted(A, 'agent-1'))[0]).toMatchObject({ value: 'new-pass-123', login: { username: 'other' } })
    await expect(vault.put(A, 'NEW_LOGIN', { kind: 'login', site: 'a.com', username: 'x' })).rejects.toBeInstanceOf(VaultError)
    await expect(vault.put(A, 'NEW_LOGIN', { kind: 'login', site: '', username: 'x', password: 'abcdef' })).rejects.toMatchObject({ code: 'invalid_site' })
    await expect(vault.put(A, 'HN_LOGIN', { value: 'abcdef' })).rejects.toMatchObject({ code: 'invalid_value' })
  })

  it('refuses bad input without echoing the value', async () => {
    const { vault } = await setup()
    const value = 'sk-THE-VALUE-123'
    const attempts = [
      vault.put(A, 'bad-name', { value }),
      vault.put(A, 'GOOD', { value: 'ab' }),
      vault.put(A, 'GOOD', { value: '***' }),
      vault.put(A, 'GOOD', { value, agents: ['nobody'] }),
      vault.put(A, 'NEW_ONE', { note: 'no value' }),
    ]
    for (const attempt of attempts) {
      const error = await attempt.catch((e: unknown) => e)
      expect(error).toBeInstanceOf(VaultError)
      expect(String((error as Error).message)).not.toContain(value)
    }
  })

  it('is owner scoped', async () => {
    const { vault } = await setup()
    await vault.put(A, 'TOKEN', { value: 'value-of-a' })
    expect(await vault.list(B)).toEqual([])
    expect(await vault.granted(B, 'agent-1')).toEqual([])
    expect(await vault.remove(B, 'TOKEN')).toBe(false)
    expect(await vault.list(A)).toHaveLength(1)
  })

  it('answers secrets_disabled without a key', async () => {
    const { vault } = await setup('')
    expect(vault.enabled).toBe(false)
    await expect(vault.put(A, 'TOKEN', { value: 'value' })).rejects.toMatchObject({ code: 'secrets_disabled', status: 501 })
  })

  it('bumps the version on change', async () => {
    const { vault } = await setup()
    const seen = vi.fn()
    vault.onChange(seen)
    await vault.put(A, 'TOKEN', { value: 'value' })
    expect(vault.version(A)).toBe(1)
    expect(seen).toHaveBeenCalledWith(A)
  })
})

describe('secret files and masking', () => {
  it('env file round-trips awkward values', () => {
    const values = { A_ONE: `it's "quoted"`, B_TWO: '$HOME and `ticks`', C_THREE: 'line1\nline2', D_FOUR: 'back\\slash\\' }
    const dir = mkdtempSync(join(tmpdir(), 'vault-'))
    const file = join(dir, 'env')
    writeFileSync(file, envFile(Object.entries(values).map(([name, value]) => ({ name, value }))))
    for (const [name, value] of Object.entries(values)) {
      expect(execFileSync('bash', ['-c', `set -a; . "$1"; set +a; printf %s "$${name}"`, 'x', file]).toString()).toBe(value)
    }
  })

  it('the write script makes the folder with private files from the environment only', () => {
    const root = mkdtempSync(join(tmpdir(), 'vault-run-'))
    const script = writeScript('sess-1', ['TOKEN']).replaceAll('/tmp/.agentry-secrets', root)
    expect(script).not.toContain('top-secret-value')
    execFileSync('sh', ['-c', script], { env: { ...process.env, AGENTRY_VAULT_0: 'top-secret-value', AGENTRY_VAULT_ENV: envFile([{ name: 'TOKEN', value: 'top-secret-value' }]) } })
    expect(readFileSync(join(root, 'sess-1', 'TOKEN'), 'utf8')).toBe('top-secret-value')
    expect(execFileSync('stat', ['-c', '%a', join(root, 'sess-1')]).toString().trim()).toBe('700')
    expect(execFileSync('stat', ['-c', '%a', join(root, 'sess-1', 'TOKEN')]).toString().trim()).toBe('600')
  })

  it('masks longest values first and keeps old ones', () => {
    const masker = new SecretMasker()
    masker.add('SHORT', 'abcd')
    masker.add('LONG', 'abcdefgh')
    expect(masker.mask('x abcdefgh y abcd')).toBe('x [secret LONG] y [secret SHORT]')
    masker.add('SHORT', 'zzzz')
    expect(masker.mask('abcd zzzz')).toBe('[secret SHORT] [secret SHORT]')
  })
})

describe('login files and masking', () => {
  it('writes password, username and site files; env has NAME_USERNAME; only the password is masked', async () => {
    const secrets = [{ name: 'HN_LOGIN', note: null, value: 'pw-secret-1', login: { site: 'news.ycombinator.com', username: 'fakhrul' } }]
    const files = secretFiles(secrets)
    expect(files.map(f => f.file)).toEqual(['HN_LOGIN', 'HN_LOGIN.username', 'HN_LOGIN.site'])
    const root = mkdtempSync(join(tmpdir(), 'vault-login-'))
    const env: Record<string, string> = { ...process.env as Record<string, string>, AGENTRY_VAULT_ENV: envFile(secrets) }
    files.forEach((f, i) => { env[`AGENTRY_VAULT_${String(i)}`] = f.value })
    execFileSync('sh', ['-c', writeScript('s', files.map(f => f.file)).replaceAll('/tmp/.agentry-secrets', root)], { env })
    expect(readFileSync(join(root, 's', 'HN_LOGIN'), 'utf8')).toBe('pw-secret-1')
    expect(readFileSync(join(root, 's', 'HN_LOGIN.username'), 'utf8')).toBe('fakhrul')
    expect(readFileSync(join(root, 's', 'HN_LOGIN.site'), 'utf8')).toBe('news.ycombinator.com')
    expect(execFileSync('bash', ['-c', 'set -a; . "$1"; printf %s "$HN_LOGIN_USERNAME"', 'x', join(root, 's', 'env')]).toString()).toBe('fakhrul')
  })

  it('the session prompt lists the login and masks only the password', async () => {
    const { vault } = await setup()
    await vault.put(A, 'HN_LOGIN', { kind: 'login', site: 'news.ycombinator.com', username: 'fakhrul', password: 'pw-secret-1', note: 'my account' })
    setVaultSandboxRunner(async () => ({ code: 0, stderr: '' }))
    const listeners: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    const sections: Array<{ text: () => string }> = []
    const ctx = { get: (n: string) => (n === 'systemPrompt' ? {} : undefined), on: (e: string, l: (...args: unknown[]) => Promise<unknown>) => { listeners[e] = l }, systemPrompt: { section: (s: { text: () => string }) => { sections.push(s) } } }
    await mountVaultSession(ctx as never, { vault, owner: A, agentId: 'agent-1', sessionId: 'sess-l', sandbox: { sandboxId: 'sbx-l', user: 'agent' } })
    expect(sections[0]!.text()).toContain('- HN_LOGIN: login for news.ycombinator.com as fakhrul (type_secret with field username or password)')
    expect(sections[0]!.text()).toContain('my account')
    expect(sections[0]!.text()).not.toContain('pw-secret-1')
    const decision = await listeners['tools/post-execute']!({}, { content: [] }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'logged in as fakhrul with pw-secret-1' }] }))
    expect(decision).toEqual({ kind: 'accept', content: [{ type: 'text', text: 'logged in as fakhrul with [secret HN_LOGIN]' }] })
    setVaultSandboxRunner(undefined)
  })
})

describe('a sandbox session', () => {
  type Listener = (...args: unknown[]) => Promise<unknown>
  function fakeCtx() {
    const listeners: Record<string, Listener> = {}
    const sections: Array<{ text: () => string }> = []
    const registered: Array<{ resolve: (exec: unknown) => Record<string, string> }> = []
    const registry = { register: (c: { resolve: (exec: unknown) => Record<string, string> }) => { registered.push(c) } }
    const ctx = {
      get: (name: string) => (name === 'shellEnv' ? registry : name === 'systemPrompt' ? {} : undefined),
      on: (event: string, listener: Listener) => { listeners[event] = listener },
      systemPrompt: { section: (s: { text: () => string }) => { sections.push(s) } },
    }
    return { ctx, listeners, sections, registered }
  }

  it('writes before a tool, masks results, rewrites after changes and restarts', async () => {
    const { vault } = await setup()
    await vault.put(A, 'TOKEN', { value: 'first-value-123' })
    const runs: Array<{ script: string; env: Record<string, string> }> = []
    setVaultSandboxRunner(async (_o, _s, _u, script, env) => { runs.push({ script, env }); return { code: 0, stderr: '' } })
    const { ctx, listeners, sections, registered } = fakeCtx()
    await mountVaultSession(ctx as never, { vault, owner: A, agentId: 'agent-1', sessionId: 'sess-9', sandbox: { sandboxId: 'sbx-1', user: 'agent' } })
    expect(sections[0]!.text()).toContain('TOKEN')
    expect(sections[0]!.text()).not.toContain('first-value-123')
    expect(registered[0]!.resolve({ agent: { session: { header: { id: 'sess-9' } } } })).toEqual({ DSH_SECRETS_DIR: '/tmp/.agentry-secrets/sess-9' })

    const next = async () => 'ran'
    await listeners['tools/execute']!({}, next)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.script).not.toContain('first-value-123')
    expect(runs[0]!.env['AGENTRY_VAULT_0']).toBe('first-value-123')
    await listeners['tools/execute']!({}, next)
    expect(runs).toHaveLength(1)

    await vault.put(A, 'TOKEN', { value: 'second-value-456' })
    await listeners['tools/execute']!({}, next)
    expect(runs).toHaveLength(2)
    invalidateSandbox('sbx-1')
    await listeners['tools/execute']!({}, next)
    expect(runs).toHaveLength(3)

    const decision = await listeners['tools/post-execute']!({}, { content: [] }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'got first-value-123 and second-value-456' }] }))
    expect(decision).toEqual({ kind: 'accept', content: [{ type: 'text', text: 'got [secret TOKEN] and [secret TOKEN]' }] })
    setVaultSandboxRunner(undefined)
  })

  it('a second sandbox session registers nothing again (each session sees its own view of the registry)', async () => {
    const { vault } = await setup()
    const names = new Set<string>()
    // Like the real registry: one table behind every view, and a duplicate name throws.
    const view = () => ({
      list: () => [...names].map(contributor => ({ contributor })),
      register: (c: { name: string }) => { if (names.has(c.name)) throw new Error(`bash env contributor "${c.name}" is already registered`); names.add(c.name) },
    })
    const session = (id: string) => {
      const registry = view()
      const ctx = { get: (name: string) => (name === 'shellEnv' ? registry : undefined), on: () => undefined }
      return mountVaultSession(ctx as never, { vault, owner: A, agentId: 'agent-1', sessionId: id, sandbox: { sandboxId: `sbx-${id}`, user: 'agent' } })
    }
    await session('s-1')
    await expect(session('s-2')).resolves.toBeUndefined()
    expect([...names]).toEqual(['agentry-vault'])
  })

  it('a server chat gets only the prompt note', async () => {
    const { vault } = await setup()
    await vault.put(A, 'TOKEN', { value: 'value-1234' })
    const { ctx, sections, registered } = fakeCtx()
    await mountVaultSession(ctx as never, { vault, owner: A, agentId: 'agent-1', sessionId: 'sess-local', sandbox: undefined })
    expect(sections[0]!.text()).toContain('only in sandbox chats')
    expect(registered).toHaveLength(0)
  })
})

describe('secret_request', () => {
  it('checks arguments and words the card', () => {
    expect(secretRequestProblem({ name: 'github-token', reason: 'x' })).toContain('capital letters')
    expect(secretRequestProblem({ name: 'GITHUB_TOKEN', reason: '' })).toContain('reason')
    expect(secretRequestReason({ name: 'GITHUB_TOKEN', reason: ' push the branch ' })).toBe('Wants a secret named GITHUB_TOKEN: push the branch')
  })

  it('reports ready, not saved, and server chats', async () => {
    const { vault } = await setup()
    const deps = { vault, owner: A, agentId: 'agent-1', sandbox: true }
    expect(await runSecretRequest(deps, { name: 'GITHUB_TOKEN', reason: 'push' })).toBe('The person did not save GITHUB_TOKEN.')
    await vault.put(A, 'GITHUB_TOKEN', { value: 'ghp_value_1', agents: ['agent-1'] })
    expect(await runSecretRequest(deps, { name: 'GITHUB_TOKEN', reason: 'push' })).toContain('is ready in $DSH_SECRETS_DIR')
    expect(await runSecretRequest({ ...deps, sandbox: false }, { name: 'GITHUB_TOKEN', reason: 'push' })).toContain('only in sandbox chats')
    expect(await runSecretRequest({ ...deps, agentId: 'agent-2' }, { name: 'GITHUB_TOKEN', reason: 'push' })).toContain('is ready')
    expect((await vault.list(A))[0]!.agents).toEqual(['agent-1', 'agent-2'])
  })
})

describe('secret_request login card', () => {
  async function answer(vault: Vault, prompt: string, body: unknown, source = 'sess-c') {
    const approvals = { find: (id: string) => (id === 'act-1' ? { sessionId: 'sess-c', source, action: { id, tool_name: 'secret_request', prompt } } : undefined) }
    const routes = new VaultRoutes(vault, approvals as never, async (owner, id) => owner === A && id === 'sess-c')
    const res = { status: 0, body: '', writeHead(s: number) { this.status = s }, end(b: string) { this.body = b } }
    await routes.answerRequest(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} }) as never, res as never, A, 'act-1')
    return res
  }
  const prompt = 'Wants a login named HN_LOGIN for news.ycombinator.com: to post'

  it('words the card and the retry', () => {
    const args = { name: 'HN_LOGIN', reason: 'to post', kind: 'login', site: 'https://news.ycombinator.com/x' }
    expect(secretRequestReason(args)).toBe(prompt)
    expect(secretRequestReason({ ...args, retry: true }, 'fakhrul')).toBe('Wants a login named HN_LOGIN for news.ycombinator.com (retry, as fakhrul): to post')
    expect(secretRequestProblem({ ...args, site: '' })).toContain('site')
  })

  it('saves to the Vault, grants the asking agent on approval, and retry updates', async () => {
    const { vault } = await setup()
    const deps = { vault, owner: A, agentId: 'agent-1', sessionId: 'sess-c', sandbox: true }
    const args = { name: 'HN_LOGIN', reason: 'post', kind: 'login', site: 'news.ycombinator.com' }
    expect(await runSecretRequest(deps, args)).toBe('The person declined.')
    const res = await answer(vault, prompt, { scope: 'vault', username: 'fakhrul', password: 'pw-secret-1' })
    expect(res.status).toBe(200)
    expect(res.body).not.toContain('pw-secret-1')
    expect(takeSecretOutcome('act-1')).toBe('Saved to Vault')
    expect(await runSecretRequest(deps, args)).toBe('Saved HN_LOGIN (login for news.ycombinator.com). Use type_secret.')
    expect((await vault.list(A))[0]).toMatchObject({ kind: 'login', username: 'fakhrul', agents: ['agent-1'] })
    // retry: same name, new values, no duplicate error
    await answer(vault, 'Wants a login named HN_LOGIN for news.ycombinator.com (retry, as fakhrul): x', { scope: 'vault', username: 'fakhrul2', password: 'pw-secret-2' })
    expect(await vault.list(A)).toHaveLength(1)
    expect((await vault.granted(A, 'agent-1'))[0]).toMatchObject({ value: 'pw-secret-2', login: { username: 'fakhrul2' } })
  })

  it('this chat only: not in the Vault list, in the session files, gone after the chat is deleted', async () => {
    const { vault } = await setup()
    const deps = { vault, owner: A, agentId: 'agent-1', sessionId: 'sess-c', sandbox: true }
    expect((await answer(vault, prompt, { scope: 'chat', username: 'fakhrul', password: 'pw-secret-1' })).status).toBe(200)
    expect(takeSecretOutcome('act-1')).toBe('For this chat')
    expect(await vault.list(A)).toEqual([])
    expect(await runSecretRequest(deps, { name: 'HN_LOGIN', reason: 'x', kind: 'login', site: 'news.ycombinator.com' })).toBe('Saved HN_LOGIN (login for news.ycombinator.com) for this chat only. Use type_secret.')
    expect(await vault.granted(A, 'agent-1', 'sess-c')).toEqual([expect.objectContaining({ name: 'HN_LOGIN', value: 'pw-secret-1', login: { site: 'news.ycombinator.com', username: 'fakhrul' } })])
    expect(await vault.granted(A, 'agent-1', 'other-sess')).toEqual([])
    // retry updates it
    await answer(vault, prompt, { scope: 'chat', username: 'fakhrul', password: 'pw-secret-2' })
    expect((await vault.granted(A, 'agent-1', 'sess-c'))[0]!.value).toBe('pw-secret-2')
    vault.clearTemp('sess-c')
    expect(await vault.granted(A, 'agent-1', 'sess-c')).toEqual([])
  })

  it('refuses another owner, an unknown card and a bad scope', async () => {
    const { vault } = await setup()
    const approvals = { find: () => ({ sessionId: 'sess-c', source: 'sess-c', action: { id: 'act-1', tool_name: 'secret_request', prompt } }) }
    const routes = new VaultRoutes(vault, approvals as never, async () => false)
    const res = { status: 0, body: '', writeHead(s: number) { this.status = s }, end(b: string) { this.body = b } }
    await routes.answerRequest(Object.assign(Readable.from([Buffer.from('{}')]), { headers: {} }) as never, res as never, B, 'act-1')
    expect(res.status).toBe(404)
    expect((await answer(vault, prompt, { scope: 'x', username: 'u', password: 'abcdef' })).status).toBe(400)
  })

  it('the tool asks with the retry wording and the known username', async () => {
    const { vault } = await setup()
    await vault.put(A, 'HN_LOGIN', { kind: 'login', site: 'news.ycombinator.com', username: 'fakhrul', password: 'pw-secret-1' })
    const listeners: Record<string, (...a: unknown[]) => Promise<unknown>> = {}
    const ctx = { tools: { register: () => undefined }, on: (e: string, l: (...a: unknown[]) => Promise<unknown>) => { listeners[e] = l } }
    mountSecretRequest(ctx as never, { vault, owner: A, agentId: 'agent-1', sessionId: 'sess-c', sandbox: true })
    const ask = await listeners['tools/pre-execute']!({ name: 'secret_request', arguments: { name: 'HN_LOGIN', reason: 'post', kind: 'login', site: 'news.ycombinator.com', retry: true } }, async () => 'next')
    expect(ask).toMatchObject({ kind: 'ask', reason: expect.stringContaining('(retry, as fakhrul)') })
    expect(JSON.stringify(ask)).not.toContain('pw-secret-1')
  })
})
