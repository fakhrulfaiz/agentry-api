/** Coding tools on "This computer": detection, the folder rule, the safe mode, the scrubbed environment, a whole run. */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { ADAPTERS } from '../src/coding/adapter.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { detectHostTools, findOnPath, hostArguments, hostCodingTargets, hostCodingUnavailable, insideFolder, runOnHost, type HostSpawn } from '../src/coding/host-target.ts'
import { codingTargets } from '../src/coding/targets.ts'
import { CodingError, release } from '../src/coding/run.ts'
import { DelegationLedger } from '../src/delegation/ledger.ts'
import { hostWith } from './support/coding-host.ts'

const owner = ownerId('local')
afterEach(() => { setCodingHost(undefined); release('sbx_1') })

const SECRETS = { AGENTRY_LOCAL_KEY_HASH: 'sha256:x', AGENTRY_SECRETS_KEY: 'sealed', DEEPSEEK_API_KEY: 'sk-model', VAULT_SECRET_GITHUB: 'ghp_x', DSH_HOME: '/dsh', ANTHROPIC_API_KEY: 'sk-ant', OPENAI_API_KEY: 'sk-oai' }
const source = { ...SECRETS, PATH: '/usr/bin', AGENTRY_HOST_PATH: '/home/u/.local/bin:/usr/bin', AGENTRY_HOST_HOME: '/home/u' }

interface Seen { path: string; args: readonly string[]; cwd: string; env: Record<string, string> }

/** A fake program that reads the task, then answers the way Claude Code does and exits. */
function fakeSpawn(seen: Seen[], answer = 'All done'): HostSpawn {
  return (path, args, options) => {
    seen.push({ path, args, cwd: options.cwd, env: options.env })
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(): void; pid: number }
    Object.assign(child, { stdin, stdout, stderr, pid: 4242, kill: () => { child.emit('exit', null) } })
    stdin.on('end', () => {
      stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: answer })}\n`)
      stdout.end()
      stderr.end()
      setTimeout(() => child.emit('exit', 0), 5)
    })
    stdin.resume()
    return child as never
  }
}

describe('finding the person\'s tools', () => {
  it('searches their PATH, with Windows extensions', () => {
    expect(findOnPath('claude', '/a:/b', 'linux', p => p === '/b/claude')).toBe('/b/claude')
    expect(findOnPath('claude', 'C:\\x;C:\\npm', 'win32', p => p === 'C:\\npm\\claude.cmd')).toBe('C:\\npm\\claude.cmd')
    expect(findOnPath('claude', '/a', 'linux', () => false)).toBeUndefined()
  })

  it('a host chat gets a coding target for each installed and signed-in tool; none installed gives none and a reason', async () => {
    setCodingHost(hostWith({ tools: ['claude-code', 'codex'] }))
    const exists = (p: string): boolean => p === '/home/u/.local/bin/claude' || p === '/usr/bin/codex'
    const tools = await detectHostTools({ platform: 'linux', env: source, exists, probe: async path => (path.endsWith('claude') ? 0 : 1) })
    expect(tools).toEqual([
      { tool: 'claude-code', name: 'Claude Code', path: '/home/u/.local/bin/claude', signedIn: true },
      { tool: 'codex', name: 'Codex', path: '/usr/bin/codex', signedIn: false },
    ])
    const agentCtx = { get: () => undefined } as unknown as Context
    const base = { owner, workspace: '/home/u/proj', delegation: undefined, wait: false, agentCtx, ledger: new DelegationLedger(), platform: 'linux' as const }
    expect(hostCodingTargets({ ...base, tools }).map(t => t.label)).toEqual(['claude-code'])
    expect(hostCodingUnavailable(undefined, tools)).toEqual([{ label: 'codex', aliases: ['Codex'], reason: expect.stringMatching(/not signed in/u) }])
    const none = await detectHostTools({ platform: 'linux', env: source, exists: () => false, probe: async () => 0 })
    expect(hostCodingTargets({ ...base, tools: none })).toEqual([])
    expect(hostCodingUnavailable(undefined, none).map(u => u.reason)).toEqual(['Claude Code is not installed on this computer.', 'Codex is not installed on this computer.'])
    expect(hostCodingTargets({ ...base, tools, delegation: { mode: 'off', agent_ids: [] } })).toEqual([])
  })
})

describe('a run on this computer', () => {
  const adapter = ADAPTERS.get('claude-code')!
  const run = (over: Partial<Parameters<typeof runOnHost>[0]> = {}, seen: Seen[] = []) => runOnHost({
    adapter, path: '/home/u/.local/bin/claude', task: 'fix the bug', cwd: '/home/u/proj', workspace: '/home/u/proj', platform: 'linux', source,
    signal: new AbortController().signal, sink: { step: vi.fn(), session: vi.fn(), usage: vi.fn(), plan: vi.fn() }, spawn: fakeSpawn(seen), ...over,
  })

  it('starts in the chosen folder and refuses a cwd outside it', async () => {
    const seen: Seen[] = []
    const result = await run({}, seen)
    expect(result.outcome).toMatchObject({ ok: true, answer: 'All done' })
    expect(seen[0]!.cwd).toBe('/home/u/proj')
    await run({ cwd: '/home/u/proj/sub' }, seen)
    expect(seen[1]!.cwd).toBe('/home/u/proj/sub')
    for (const outside of ['/home/u', '/home/u/proj/../other', '/etc', 'proj']) {
      await expect(run({ cwd: outside }, seen)).rejects.toBeInstanceOf(CodingError)
    }
    expect(seen).toHaveLength(2)
    expect(insideFolder('C:\\Code\\App\\src', 'c:\\code\\app', 'win32')).toBe(true)
    expect(insideFolder('C:\\Code\\Other', 'C:\\Code\\App', 'win32')).toBe(false)
  })

  it('the run\'s environment excludes the Agentry keys, the vault secrets and the model keys', async () => {
    const seen: Seen[] = []
    await run({}, seen)
    const names = Object.keys(seen[0]!.env)
    expect(names.filter(name => /AGENTRY|DSH|VAULT|DEEPSEEK|ANTHROPIC|OPENAI|KEY|SECRET|TOKEN/iu.test(name))).toEqual([])
    expect(seen[0]!.env['PATH']).toBe('/home/u/.local/bin:/usr/bin')
    expect(seen[0]!.env['HOME']).toBe('/home/u')
  })

  it('never bypasses the tool\'s own permission checks', () => {
    for (const tool of ['claude-code', 'codex'] as const) {
      const raw = ADAPTERS.get(tool)!.argv({ task: 't', cwd: '/x', sessionId: 's' })
      const safe = hostArguments(tool, raw)
      expect(safe.join(' ')).not.toMatch(/bypass|dangerously/u)
      expect(safe.join(' ')).not.toMatch(/cli_auth_credentials_store/u)
    }
    expect(hostArguments('claude-code', ['--permission-mode', 'bypassPermissions'])).toEqual(['--permission-mode', 'acceptEdits'])
    expect(hostArguments('codex', ['exec', '--dangerously-bypass-approvals-and-sandbox'])).toEqual(['exec', '--sandbox', 'workspace-write'])
    expect(() => hostArguments('gemini', [])).toThrow(CodingError)
  })

  it('a target runs the tool, records the run and gives the chat its answer', async () => {
    const recorded: string[] = []
    setCodingHost(hostWith({ record: async (_owner, r) => { recorded.push(r.status) } }))
    const seen: Seen[] = []
    const ledger = new DelegationLedger()
    const tools = [{ tool: 'claude-code' as const, name: 'Claude Code', path: '/home/u/.local/bin/claude', signedIn: true }]
    const agentCtx = { get: () => undefined } as unknown as Context
    const [target] = hostCodingTargets({ owner, workspace: '/home/u/proj', delegation: undefined, tools, wait: true, agentCtx, ledger, platform: 'linux', source, spawn: fakeSpawn(seen, 'Fixed it') })
    const exec = { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } as never
    const done = await target!.start({ task: 'fix it', exec })
    expect(done.answer).toContain('Fixed it')
    expect(seen[0]!.cwd).toBe('/home/u/proj')
    expect(recorded[0]).toBe('running')
    expect(recorded.at(-1)).toBe('completed')
    expect(ledger.rows().map(row => row.state)).toEqual(['done'])
  })

  it('server edition: a sandbox chat still gets sandbox targets, and a chat with neither gets none', () => {
    setCodingHost(hostWith({}))
    const agentCtx = { get: () => undefined } as unknown as Context
    const input = { owner, delegation: undefined, signedIn: ['claude-code' as const], wait: false, agentCtx, ledger: new DelegationLedger() }
    expect(codingTargets({ ...input, sandboxId: 'sbx_1' }).map(t => t.label)).toEqual(['claude-code'])
    expect(codingTargets({ ...input, sandboxId: undefined })).toEqual([])
  })
})
