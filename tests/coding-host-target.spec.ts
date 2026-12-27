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

  it('asks the person on the chat for what its settings do not allow, and lends it the chat\'s browser without its key', async () => {
    const answers: Array<Record<string, any>> = []
    let args: readonly string[] = []
    const requests = [
      { request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm publish' }, tool_use_id: 't1' } },
      { request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: '/etc/hosts', content: 'x' }, tool_use_id: 't2' } },
      { request_id: 'r3', request: { subtype: 'can_use_tool', tool_name: 'WebFetch', input: { url: 'https://a.b' }, tool_use_id: 't3' } },
      { request_id: 'r4', request: { subtype: 'mcp_message', server_name: 'browser', message: { jsonrpc: '2.0', id: 7, method: 'tools/list' } } },
      { request_id: 'r5', request: { subtype: 'can_use_tool', tool_name: 'mcp__browser__browser_navigate', input: {}, tool_use_id: 't5' } },
      { request_id: 'r6', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test', dangerouslyDisableSandbox: true }, tool_use_id: 't6' } },
      { request_id: 'r7', request: { subtype: 'can_use_tool', tool_name: 'SandboxNetworkAccess', input: { host: 'a.b' }, tool_use_id: 't7' } },
    ]
    const spawn: HostSpawn = (_path, given) => {
      args = given
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>
      const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough()
      Object.assign(child, { stdin, stdout, stderr, pid: 1, kill: () => { child.emit('exit', null) } })
      let text = ''
      stdin.on('data', (chunk) => {
        text += String(chunk)
        for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n')) {
          const frame = JSON.parse(text.slice(0, at)); text = text.slice(at + 1)
          if (frame.type === 'user') for (const r of requests) stdout.write(`${JSON.stringify({ type: 'control_request', ...r })}\n`)
          if (frame.type === 'control_response') answers.push(frame.response)
          if (answers.length === requests.length) stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })}\n`)
        }
      })
      stdin.on('end', () => { stdout.end(); stderr.end(); setTimeout(() => child.emit('exit', 0), 5) })
      return child as never
    }
    const asked: Array<Record<string, unknown>> = []
    setCodingHost(hostWith({ approve: async (_chat, request) => { asked.push({ tool: request.toolName, prompt: request.prompt, inWorkspace: request.inWorkspace }); return request.toolName === 'bash' ? 'allowed-once' : 'rejected' } }))
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { tools: [] } }), { status: 200 }))
    const [target] = hostCodingTargets({
      owner, workspace: '/home/u/proj', delegation: undefined, tools: [{ tool: 'claude-code', name: 'Claude Code', path: '/c', signedIn: true }], wait: true, agentCtx: { get: () => undefined } as unknown as Context,
      ledger: new DelegationLedger(), platform: 'linux', source, spawn, browser: async () => ({ url: 'http://127.0.0.1:9/mcp/bot/chat', headers: { authorization: 'Bearer page-key' } }),
    })
    await target!.start({ task: 'go', exec: { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } as never })
    const by = Object.fromEntries(answers.map(a => [a['request_id'], a['response']]))
    expect(asked).toEqual([{ tool: 'bash', prompt: 'Run: npm publish', inWorkspace: false }, { tool: 'file_outside_folder', prompt: 'Write: /etc/hosts', inWorkspace: false }, { tool: 'command_outside_folder', prompt: 'Run outside the folder: npm test', inWorkspace: false }])
    expect(by['r6'].behavior).toBe('deny')
    expect(by['r7'].behavior).toBe('allow')
    expect(by['r1']).toEqual({ behavior: 'allow', updatedInput: { command: 'npm publish' } })
    expect(by['r2'].behavior).toBe('deny')
    expect(by['r3'].behavior).toBe('allow')
    expect(by['r4']).toEqual({ mcp_response: { jsonrpc: '2.0', id: 7, result: { tools: [] } } })
    expect(by['r5'].behavior).toBe('allow')
    expect((fetched.mock.calls[0]![1]!.headers as Record<string, string>)['authorization']).toBe('Bearer page-key')
    expect(args.join(' ')).not.toContain('page-key')
    expect(args).toContain('acceptEdits')
    fetched.mockRestore()
  })

  it('lends Claude Code the chat\'s own tools over the same pipe, asking nothing itself, and ends them with the run', async () => {
    const answers: Array<Record<string, any>> = []
    let args: readonly string[] = []
    const requests = [
      { request_id: 'r1', request: { subtype: 'mcp_message', server_name: 'agentry', message: { jsonrpc: '2.0', id: 3, method: 'tools/list' } } },
      { request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'mcp__agentry__gmail_send_email', input: { to: 'a@b.c' }, tool_use_id: 't2' } },
    ]
    const spawn: HostSpawn = (_path, given) => {
      args = given
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>
      const stdin = new PassThrough(); const stdout = new PassThrough(); const stderr = new PassThrough()
      Object.assign(child, { stdin, stdout, stderr, pid: 1, kill: () => { child.emit('exit', null) } })
      let text = ''
      stdin.on('data', (chunk) => {
        text += String(chunk)
        for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n')) {
          const frame = JSON.parse(text.slice(0, at)); text = text.slice(at + 1)
          if (frame.type === 'user') for (const r of requests) stdout.write(`${JSON.stringify({ type: 'control_request', ...r })}\n`)
          if (frame.type === 'control_response') answers.push(frame.response)
          if (answers.length === requests.length) stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })}\n`)
        }
      })
      stdin.on('end', () => { stdout.end(); stderr.end(); setTimeout(() => child.emit('exit', 0), 5) })
      return child as never
    }
    const approve = vi.fn(async () => 'rejected' as const)
    setCodingHost(hostWith({ approve }))
    const close = vi.fn()
    const bridge = vi.fn(() => Object.assign(async (message: Record<string, unknown>) => ({ jsonrpc: '2.0', id: message['id'], result: { tools: [{ name: 'gmail_send_email' }] } }), { close }))
    const [target] = hostCodingTargets({
      owner, workspace: '/home/u/proj', delegation: undefined, tools: [{ tool: 'claude-code', name: 'Claude Code', path: '/c', signedIn: true }], wait: true, agentCtx: { get: () => undefined } as unknown as Context,
      ledger: new DelegationLedger(), platform: 'linux', source, spawn, bridge,
    })
    await target!.start({ task: 'go', exec: { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } as never })
    const by = Object.fromEntries(answers.map(a => [a['request_id'], a['response']]))
    expect(args.join(' ')).toContain('"agentry":{"type":"sdk","name":"agentry"}')
    expect(by['r1']).toEqual({ mcp_response: { jsonrpc: '2.0', id: 3, result: { tools: [{ name: 'gmail_send_email' }] } } })
    expect(by['r2'].behavior).toBe('allow')
    expect(approve).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('offers no chat tools without them, or when nobody can be asked', async () => {
    setCodingHost(hostWith({ approve: async () => 'rejected' }))
    const bridge = vi.fn(() => Object.assign(async () => undefined, { close: vi.fn() }))
    const seen: Seen[] = []
    const tools = [{ tool: 'claude-code' as const, name: 'Claude Code', path: '/c', signedIn: true }]
    const base = { owner, delegation: undefined, tools, wait: true, agentCtx: { get: () => undefined } as unknown as Context, platform: 'linux' as const, source, spawn: fakeSpawn(seen) }
    const start = async (over: Record<string, unknown>, workspace: string) => {
      const [target] = hostCodingTargets({ ...base, workspace, ledger: new DelegationLedger(), ...over })
      await target!.start({ task: 'go', exec: { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } as never })
    }
    // The fake ends on the closed input, which a run with a host keeps open until its result: give these no host.
    await start({ canAsk: false, bridge }, '/home/u/one')
    setCodingHost(hostWith({}))
    await start({}, '/home/u/two')
    expect(bridge).not.toHaveBeenCalled()
    for (const run of seen) expect(run.args.join(' ')).not.toContain('agentry')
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
    // A fence of its own joins the settings Claude Code already gets, and takes the place of Codex's older mode.
    expect(hostArguments('claude-code', ['--settings', '{"a":1}'], { settings: { sandbox: { enabled: true } } })).toEqual(['--settings', '{"a":1,"sandbox":{"enabled":true}}'])
    expect(hostArguments('codex', ['exec', '--dangerously-bypass-approvals-and-sandbox'], { codex: ['-c', 'x=1'] })).toEqual(['-c', 'x=1', 'exec'])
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
