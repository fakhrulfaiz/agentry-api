/** Coding tools over ACP on This computer: a fake ACP agent over stdio, the steps it streams, permissions, stop, a crash, a missing command. */
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { ACP_AGENTS, acpAgent, type AcpAgent } from '../src/coding/acp-agents.ts'
import { acpMcpServers, callShape, pickModelOption, pickOption, realAcpSpawn, runAcp, stopDetail, type AcpRunInput, type AcpSpawn } from '../src/coding/acp.ts'
import { codingConfig } from '../src/coding/service.ts'
import { CODING_TOOL_IDS } from '../src/coding/adapter.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { detectHostTools, hostCodingTargets, hostCodingUnavailable } from '../src/coding/host-target.ts'
import { CodingToolsApi } from '../src/coding/routes.ts'
import type { CodingStep, ExternalRun } from '../src/coding/runs.ts'
import { DelegationLedger } from '../src/delegation/ledger.ts'
import { bridgeHarness } from './support/bridge-harness.ts'
import { hostWith } from './support/coding-host.ts'

const FAKE = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url))
const owner = ownerId('local')
const source = { PATH: '/usr/bin', AGENTRY_HOST_PATH: '/usr/bin', AGENTRY_HOST_HOME: '/home/u', DEEPSEEK_API_KEY: 'sk-model', AGENTRY_LOCAL_KEY_HASH: 'sha256:x', VAULT_SECRET_GITHUB: 'ghp_x', DSH_HOME: '/dsh', ANTHROPIC_API_KEY: 'sk-ant' }

const agentOf = (mode: string): AcpAgent => ({ id: 'gemini', name: 'Gemini CLI', command: process.execPath, args: [FAKE, mode] })

/** Starts the fake agent whatever program the run names, and remembers the process ids. */
function fakeSpawn(mode: string, pids: number[] = []): AcpSpawn {
  return (_path, _args, options) => {
    const child = realAcpSpawn(process.execPath, [FAKE, mode], options)
    if (child.pid !== undefined) pids.push(child.pid)
    return child
  }
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

function run(mode: string, over: Partial<AcpRunInput> = {}) {
  const steps: CodingStep[] = []
  const sessions: string[] = []
  const pids: number[] = []
  const input: AcpRunInput = {
    agent: agentOf(mode), path: process.execPath, runId: 'run1', task: 'fix the bug', cwd: process.cwd(), platform: process.platform, source,
    signal: new AbortController().signal, sink: { step: (step) => { steps.push(step) }, session: (id) => { sessions.push(id) } },
    spawn: fakeSpawn(mode, pids), graceMs: 300, ...over,
  }
  return { steps, sessions, pids, done: runAcp(input) }
}

describe('the ACP agent table', () => {
  it('adds gemini and opencode as coding tool ids that an operator can switch on', () => {
    expect(ACP_AGENTS.map(agent => agent.id)).toEqual(['gemini', 'opencode', 'hermes', 'pi'])
    expect(acpAgent('gemini')).toMatchObject({ command: 'gemini', args: ['--acp'] })
    expect(acpAgent('opencode')).toMatchObject({ command: 'opencode', args: ['acp'] })
    expect(acpAgent('claude-code')).toBeUndefined()
    expect(CODING_TOOL_IDS).toEqual(['claude-code', 'codex', 'gemini', 'opencode', 'hermes', 'pi'])
    expect(codingConfig({ AGENTRY_CODING_TOOLS: 'claude-code,gemini' })?.tools).toEqual(['claude-code', 'gemini'])
  })

  it('looks for an ACP command on the person\'s PATH only when the operator named it', async () => {
    const deps = { platform: 'linux' as const, env: { AGENTRY_HOST_PATH: '/home/u/bin:/usr/bin' }, exists: (path: string) => path === '/home/u/bin/gemini', probe: async () => 0 }
    expect(await detectHostTools(deps)).toEqual([expect.objectContaining({ tool: 'claude-code' }), expect.objectContaining({ tool: 'codex' })])
    const found = await detectHostTools(deps, ['gemini', 'opencode'])
    expect(found).toEqual([
      { tool: 'gemini', name: 'Gemini CLI', path: '/home/u/bin/gemini', signedIn: true, protocol: 'acp' },
      { tool: 'opencode', name: 'OpenCode', signedIn: false, protocol: 'acp' },
    ])
    expect(hostCodingUnavailable(undefined, found).map(row => row.reason)).toEqual(['OpenCode is not installed on this computer.'])
  })

  it('reads a tool call as the other coding tools show it, and picks the permission option that fits', () => {
    expect(callShape('execute', 'ls', { command: 'ls -la' }, null)).toEqual({ name: 'Bash', args: { command: 'ls -la' } })
    expect(callShape('edit', 'Edit a.ts', {}, [{ path: '/p/a.ts' }])).toEqual({ name: 'Edit', args: { file_path: '/p/a.ts', change: 'Edit a.ts' } })
    expect(callShape('other', 'Thinking hard', { x: 1 }, null)).toEqual({ name: 'Thinking hard', args: { x: 1 } })
    const options = [{ optionId: 'a', name: 'A', kind: 'allow_always' }, { optionId: 'o', name: 'O', kind: 'allow_once' }, { optionId: 'r', name: 'R', kind: 'reject_once' }] as const
    expect(pickOption(options, 'allowed')).toEqual({ outcome: 'selected', optionId: 'o' })
    expect(pickOption(options, 'rejected')).toEqual({ outcome: 'selected', optionId: 'r' })
    expect(pickOption(options, 'cancelled')).toEqual({ outcome: 'cancelled' })
    expect(pickOption([], 'rejected')).toEqual({ outcome: 'cancelled' })
    expect(stopDetail('X', 'end_turn')).toBeUndefined()
    expect(stopDetail('X', 'max_tokens')).toMatch(/tokens/u)
  })
})

describe('a run on an ACP agent', () => {
  it('streams messages, the tool call and its output into steps, asks before the command, and answers with the last message', async () => {
    const approve = vi.fn(async () => 'allowed' as const)
    const { steps, sessions, pids, done } = run('ok', { approve })
    const result = await done
    expect(result.outcome).toMatchObject({ ok: true })
    expect(result.stopReason).toBe('end_turn')
    expect(result.outcome.answer).toBe('Done: permission=yes session=fake-session-1 task=fix the bug')
    expect(sessions).toEqual(['fake-session-1'])
    expect(steps.map(step => step.kind)).toEqual(['message', 'tool_call', 'tool_output', 'message', 'message'])
    expect(steps[0]).toMatchObject({ kind: 'message', text: 'Looking at it.' })
    expect(steps[1]).toMatchObject({ kind: 'tool_call', name: 'Bash', arguments: JSON.stringify({ command: 'ls -la' }) })
    expect(steps[2]).toMatchObject({ kind: 'tool_output', call_id: steps[1]!.id, output: 'file-a\nfile-b', failed: false })
    expect(steps[3]).toMatchObject({ kind: 'message', text: '[x] list files' })
    expect(new Set(steps.map(step => step.id)).size).toBe(steps.length)
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ kind: 'execute', title: 'ls -la', callId: 'call_1', rawInput: { command: 'ls -la' } }))
    expect(alive(pids[0]!)).toBe(false)
  })

  it('a rejected permission reaches the agent as its reject option, and so does having nobody to ask', async () => {
    const rejected = await run('ok', { approve: async () => 'rejected' }).done
    expect(rejected.outcome.answer).toContain('permission=no')
    const unasked = run('ok')
    const result = await unasked.done
    expect(result.outcome.answer).toContain('permission=no')
    expect(unasked.steps.find(step => step.kind === 'tool_output')).toMatchObject({ failed: true })
    const cancelled = await run('ok', { approve: async () => 'cancelled' }).done
    expect(cancelled.outcome.answer).toContain('permission=cancelled')
  })

  it('gives the agent no secret and the chat\'s folder as its working directory', async () => {
    const { steps, done } = run('env', { cwd: '/tmp' })
    await done
    expect(steps).toEqual([expect.objectContaining({ kind: 'message', text: 'secrets=[] cwd=/tmp' })])
  })

  it('continues an earlier session with session/load and hides the history it replays; an unknown session starts a new one and says so', async () => {
    const again = run('ok', { resume: 'fake-session-7', approve: async () => 'allowed' })
    const result = await again.done
    expect(result.outcome).toMatchObject({ ok: true, answer: expect.stringContaining('session=fake-session-7') })
    expect(result.outcome.detail).toBeUndefined()
    expect(again.sessions).toEqual(['fake-session-7'])
    expect(again.steps.some(step => step.kind === 'message' && step.text.includes('OLD HISTORY'))).toBe(false)
    const lost = await run('ok', { resume: 'gone', approve: async () => 'allowed' }).done
    expect(lost.outcome).toMatchObject({ ok: true, detail: expect.stringMatching(/could not continue its earlier session/u), answer: expect.stringContaining('session=fake-session-1') })
  })

  it('stop sends session/cancel and the agent ends; the process group is gone', async () => {
    const abort = new AbortController()
    const { steps, sessions, pids, done } = run('wait', { signal: abort.signal })
    await vi.waitFor(() => { expect(sessions).toHaveLength(1) }, { timeout: 10_000 })
    await new Promise(resolve => setTimeout(resolve, 200))
    abort.abort()
    const result = await done
    expect(result.outcome).toMatchObject({ ok: false, detail: 'Gemini CLI was stopped.' })
    expect(result.stopReason).toBe('cancelled')
    expect(steps.some(step => step.kind === 'message' && step.text === 'started')).toBe(true)
    expect(alive(pids[0]!)).toBe(false)
  })

  it('an agent that ignores the cancel is killed after the grace period', async () => {
    const abort = new AbortController()
    const { sessions, pids, done } = run('stubborn', { signal: abort.signal, graceMs: 200 })
    await vi.waitFor(() => { expect(sessions).toHaveLength(1) }, { timeout: 10_000 })
    await new Promise(resolve => setTimeout(resolve, 200))
    abort.abort()
    const started = Date.now()
    const result = await done
    expect(result.outcome.ok).toBe(false)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(alive(pids[0]!)).toBe(false)
  })

  it('a crash is a failed outcome that says so, with the exit code and the agent\'s last stderr line', async () => {
    const { steps, done } = run('crash')
    const result = await done
    expect(result.outcome.ok).toBe(false)
    expect(result.outcome.detail).toMatch(/stopped unexpectedly \(exit code 3\)\. boom: the agent fell over/u)
    expect(result.exitCode).toBe(3)
    expect(steps.some(step => step.kind === 'message' && step.text === 'about to fail')).toBe(true)
  })

  it('a command that is not there is a failed outcome, not a throw', async () => {
    const steps: CodingStep[] = []
    const result = await runAcp({ agent: { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'] }, path: '/nonexistent/dir/gemini', runId: 'r', task: 't', cwd: process.cwd(), platform: process.platform, source, signal: new AbortController().signal, sink: { step: (step) => { steps.push(step) }, session: () => undefined }, graceMs: 200 })
    expect(result.outcome).toMatchObject({ ok: false, detail: expect.stringMatching(/not installed on this computer/u) })
  })
})

describe('an ACP tool as a delegation target on This computer', () => {
  afterEach(() => { setCodingHost(undefined) })

  it('runs in the chat\'s folder, records the steps and the session, and asks through the chat\'s approvals', async () => {
    const recorded: ExternalRun[] = []
    const asked: Array<{ session: string; request: Record<string, unknown> }> = []
    setCodingHost(hostWith({
      tools: ['gemini'],
      record: async (_owner, row) => { recorded.push(row) },
      approve: async (session, request) => { asked.push({ session, request: request as never }); return 'allowed-once' },
    }))
    const tools = await detectHostTools({ platform: 'linux', env: source, exists: path => path === '/usr/bin/gemini', probe: async () => 0 }, ['gemini'])
    const agentCtx = { get: () => undefined } as unknown as Context
    const ledger = new DelegationLedger()
    const targets = hostCodingTargets({ owner, workspace: process.cwd(), delegation: undefined, tools, wait: true, agentCtx, ledger, platform: process.platform, source, acpSpawn: fakeSpawn('ok') })
    expect(targets.map(target => target.label)).toEqual(['gemini'])
    const exec = { agent: { session: { id: 'sess_a' } }, signal: new AbortController().signal } as never
    const done = await targets[0]!.start({ task: 'fix it', exec })
    expect(done.answer).toContain('Done: permission=yes')
    expect(asked).toHaveLength(1)
    expect(asked[0]!.session).toBe('sess_a')
    expect(asked[0]!.request).toMatchObject({ toolName: 'bash', prompt: 'ls -la', input: { command: 'ls -la' }, inWorkspace: false, source: expect.stringMatching(/^acp:/u) })
    const last = recorded.at(-1)!
    expect(last).toMatchObject({ status: 'completed', provider: 'gemini', name: 'Gemini CLI', transcript_id: 'fake-session-1' })
    expect(last.steps?.map(step => step.kind)).toContain('tool_call')
    expect(ledger.rows().map(row => row.state)).toEqual(['done'])
  })
})

describe('listing ACP tools', () => {
  it('shows an ACP tool beside the others with protocol acp and whether it is installed', async () => {
    const api = new CodingToolsApi({
      tools: ['claude-code', 'gemini', 'opencode'],
      secrets: { enabled: true, status: async () => ({ configured: false, updated_at: null }) } as never,
      settings: { read: async () => ({ models: {}, preferred: null, git: null, plan: {} }) } as never,
      signIns: new Map() as never,
      direct: {} as never,
      requireSession: async () => undefined,
      subagentOf: async () => undefined,
      hostTools: async () => [],
      detectAcp: async tools => tools.map(tool => ({ tool, name: tool, signedIn: tool === 'gemini', ...(tool === 'gemini' ? { path: '/usr/bin/gemini' } : {}), protocol: 'acp' as const })),
    })
    let body: { data: Array<Record<string, unknown>>; preferred: unknown } | undefined
    await api.list({ writeHead: () => undefined, end: (text: string) => { body = JSON.parse(text) as never }, setHeader: () => undefined } as never, owner)
    expect(body!.data.filter(tool => tool['protocol'] === 'acp').map(tool => [tool['id'], tool['install_command'], tool['command']])).toEqual([['gemini', 'npm install -g @google/gemini-cli', 'gemini'], ['opencode', 'npm install -g opencode-ai', 'opencode']])
    expect(body!.data.map(tool => [tool['id'], tool['protocol'], tool['installed'], tool['signed_in']])).toEqual([['claude-code', undefined, undefined, false], ['gemini', 'acp', true, true], ['opencode', 'acp', false, false]])
    expect(body!.preferred).toBeNull()
  })
})

describe('the approval bridge asking for a process of ours', () => {
  it('shows a card that survives the end of a turn, settles from the answer, and obeys the chat\'s level', async () => {
    const h = bridgeHarness(['sess_1'], { policy: async () => ({ level: 'ask', alwaysAllow: ['cmd:ls -la'] }), onAuto: vi.fn() })
    const unlisted = h.bridge.ask('sess_1', { source: 'acp:run1', toolName: 'bash', callId: 'c1', prompt: 'rm -rf build', input: { command: 'rm -rf build' } })
    await vi.waitFor(() => { expect(h.bridge.pending('sess_1')).toHaveLength(1) })
    const [action] = h.bridge.pending('sess_1')
    expect(action).toMatchObject({ type: 'approval', kind: 'tool_approval', prompt: 'rm -rf build', tool_name: 'bash', call_id: 'c1', can_remember: true })
    h.log('sess_1', 'turn/end', {})
    expect(h.bridge.pending('sess_1')).toHaveLength(1)
    h.bridge.answer('sess_1', (action as { id: string }).id, 'deny')
    await expect(unlisted).resolves.toBe('rejected')
    await expect(h.bridge.ask('sess_1', { source: 'acp:run1', toolName: 'bash', prompt: 'ls -la', input: { command: 'ls -la' } })).resolves.toBe('allowed-once')
    const abort = new AbortController()
    const pending = h.bridge.ask('sess_1', { source: 'acp:run1', toolName: 'acp_fetch', prompt: 'fetch x', signal: abort.signal })
    await vi.waitFor(() => { expect(h.bridge.pending('sess_1')).toHaveLength(1) })
    abort.abort()
    await expect(pending).resolves.toBe('cancelled')
    expect(h.bridge.pending('sess_1')).toEqual([])
  })
})

describe('MCP servers, model choice, thoughts and sign-in', () => {
  const stdio = { name: 'files', command: 'node', args: ['s.js'], env: { SCOPE: 'x' } }
  const http = { name: 'apps', url: 'https://relay.test/mcp', headers: { Authorization: 'Bearer scoped' } }

  it('passes stdio servers always and HTTP ones only to an agent that advertises HTTP', async () => {
    expect(acpMcpServers([stdio, http], { http: false })).toEqual([{ name: 'files', command: 'node', args: ['s.js'], env: [{ name: 'SCOPE', value: 'x' }] }])
    expect(acpMcpServers([stdio, http], { http: true })).toHaveLength(2)
    expect(acpMcpServers(undefined, undefined)).toEqual([])
    const without = await run('config', { mcpServers: [stdio, http] }).done
    expect(without.outcome.answer).toBe('mcp=[files] model=default')
    const withHttp = await run('mcp', { mcpServers: [stdio, http] }).done
    expect(withHttp.outcome.answer).toBe('mcp=[files,apps] model=default')
  })

  it('sets the model through the agent\'s model option by value or name, and ignores one it does not offer', async () => {
    expect((await run('config', { model: 'smart' }).done).outcome.answer).toBe('mcp=[] model=smart')
    expect((await run('config', { model: 'Smart One' }).done).outcome.answer).toBe('mcp=[] model=smart')
    expect((await run('config', { model: 'gpt-9' }).done).outcome.answer).toBe('mcp=[] model=default')
    expect((await run('ok', { model: 'smart' }).done).outcome).toMatchObject({ ok: true })
  })

  it('keeps thought chunks out of the steps', async () => {
    const { steps, done } = run('config')
    await done
    expect(steps.map(step => step.kind === 'message' ? step.text : '')).toEqual(['mcp=[] model=default'])
  })

  it('says to sign in, with the command, when the agent answers auth required', async () => {
    const result = await run('auth').done
    expect(result.outcome).toMatchObject({ ok: false, failure: 'signed_out', detail: expect.stringContaining('Gemini CLI needs you to sign in: run `' + process.execPath + '` in a terminal.') })
    expect(pickModelOption(undefined, 'x')).toBeUndefined()
  })
})
