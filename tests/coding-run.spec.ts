/**
 * The coding runner with a real shell and a fake CLI (a Node script): what reaches the CLI, continuation, one run per
 * sandbox, what the parent is told, and the restart fix. The sandbox's subprocess service is a thin wrapper over
 * `child_process`, so quoting, stdin and process-group kills are the real thing.
 */
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubagentRun } from '@deepseek-ai/dsh-subagent'
import { ownerId } from '../src/auth/authenticator.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { hostWith } from './support/coding-host.ts'
import { ADAPTERS } from '../src/coding/adapter.ts'
import { codingConfig } from '../src/coding/service.ts'
import { codingRows } from '../src/sandbox/presets.ts'
import { codingProvider, explainFailure, release, reserve, resultText, SandboxBusyError, stopSandboxRun, type CodingRunOptions, type SubprocessService } from '../src/coding/run.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import { localSubprocess as subprocess } from './support/local-subprocess.ts'
import { MemoryStore } from './support/memory-store.ts'

const TOKEN = 'sk-ant-oat01-FAKE_TOKEN_FOR_TESTS_abcdefghijklmnop'

/** Stands in for `claude -p --output-format stream-json`: records argv, stdin and the token, then acts out FAKE_MODE. */
const FAKE_CLI = `
const fs = require('fs')
let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { stdin += chunk })
process.stdin.on('end', () => {
  const argv = process.argv.slice(2)
  const mode = process.env.FAKE_MODE || 'ok'
  fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify({ argv, stdin, token: process.env.CLAUDE_CODE_OAUTH_TOKEN, apiKey: process.env.ANTHROPIC_API_KEY, pid: process.pid }) + '\\n')
  const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n')
  if (mode === 'lost' && argv.includes('--resume')) { process.stderr.write('No conversation found with session ID: gone\\n'); process.exit(1) }
  out({ type: 'system', subtype: 'init', session_id: 'sess-fake' })
  if (mode === 'hang') { setInterval(() => undefined, 1000); return }
  if (mode === 'limit') {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Claude AI usage limit reached|1760000000' })
    process.exit(1)
  }
  if (mode === 'orphan') require('child_process').spawn('sleep', ['4'], { stdio: ['ignore', 'inherit', 'ignore'], detached: true }).unref()
  if (mode === 'refresh') fs.writeFileSync(process.env.FAKE_CRED_FILE, 'refreshed')
  if (mode === 'edit') fs.writeFileSync('changed.ts', 'one\\ntwo\\nthree\\n')
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working on it' }] } })
  out({ type: 'result', subtype: 'success', is_error: false, result: 'All done', session_id: 'sess-fake' })
  if (mode === 'background') setInterval(() => undefined, 1000)
})
`

let dir: string
/** The workspace the runs start in (the CLI and its log live beside it). */
let work: string
let outFile: string
let recorded: ExternalRun[]
let saved: Array<{ tool: string; value: string }>
const warn = vi.fn()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coding-run-'))
  work = join(dir, 'work')
  mkdirSync(work)
  outFile = join(dir, 'out.jsonl')
  const script = join(dir, 'claude')
  writeFileSync(script, `#!${process.execPath}\n${FAKE_CLI}`)
  chmodSync(script, 0o755)
  process.env['AGENTRY_CLAUDE_CODE_COMMAND'] = script
  process.env['FAKE_OUT'] = outFile
  process.env['FAKE_MODE'] = 'ok'
  recorded = []
  saved = []
  setCodingHost(hostWith({
    credential: async () => TOKEN,
    saveCredential: async (_owner, tool, value) => { saved.push({ tool, value }) },
    record: async (_owner, run) => { recorded.push(structuredClone(run)) },
    rootSession: id => id === 'helper_1' ? 'sess_a' : id,
  }))
})

afterEach(() => {
  setCodingHost(undefined)
  release('sbx_1')
  delete process.env['AGENTRY_CLAUDE_CODE_COMMAND']
  delete process.env['FAKE_OUT']
  delete process.env['FAKE_MODE']
})

const calls = (): Array<{ argv: string[]; stdin: string; token?: string; apiKey?: string; pid: number }> =>
  readFileSync(outFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { argv: string[]; stdin: string; token?: string; apiKey?: string; pid: number })

/** Reserve the sandbox and start a run the way `delegate` does. */
async function begin(task: string, options: Partial<CodingRunOptions> = {}, signal = new AbortController().signal, parent = 'sess_a'): Promise<SubagentRun> {
  reserve('sbx_1', { tool: 'claude-code', ...options })
  const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess, logger: { warn } })
  return await provider.start!({ cwd: work, signal, prompt: [{ type: 'text', text: task }], parent: { session: { id: parent } } } as never)
}

const textOf = async (run: SubagentRun): Promise<string> => {
  const result = await run.result
  return result.output.map(block => block.type === 'text' ? block.text : '').join('')
}

describe('what reaches the CLI', () => {
  it('sends the task on stdin, unchanged, never in argv or as shell', async () => {
    const pwned = join(dir, 'pwned')
    const task = `-x "quoted" $(touch ${pwned}) \`touch ${pwned}\`\nline two`
    const run = await begin(task)
    await run.result
    const [call] = calls()
    expect(call!.stdin).toBe(task)
    expect(call!.argv.join(' ')).not.toContain('pwned')
    expect(call!.argv).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--session-id']))
    expect(existsSync(pwned)).toBe(false)
    // The settings reach the CLI as one intact argument: no AI attribution in commits.
    expect(JSON.parse(call!.argv[call!.argv.indexOf('--settings') + 1]!)).toEqual({ attribution: { commit: '', pr: '' } })
  })

  it('gives the credential to the CLI process only, and records the run without it', async () => {
    const run = await begin('make a file', { model: 'opus' })
    await run.result
    const [call] = calls()
    expect(call!.token).toBe(TOKEN)
    expect(call!.argv.join(' ')).not.toContain(TOKEN)
    expect(call!.argv).toEqual(expect.arrayContaining(['--model', 'opus']))
    expect(JSON.stringify(recorded)).not.toContain(TOKEN)
    expect(recorded.map(r => r.status)).toContain('running')
    expect(recorded.at(-1)).toMatchObject({ status: 'completed', provider: 'claude-code', name: 'Claude Code', prompt: 'make a file', model: 'opus', session_id: 'sess_a', transcript_id: 'sess-fake' })
  })

  it('never uses an API key found in the sandbox while a subscription token is given', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-api03-FAKE'
    try {
      await (await begin('hi')).result
      expect(calls()[0]!.apiKey).toBeUndefined()
    } finally {
      delete process.env['ANTHROPIC_API_KEY']
    }
  })

  it('stores a helper\'s run on the chat it belongs to', async () => {
    const run = await begin('x', {}, undefined, 'helper_1')
    await run.result
    expect(recorded.at(-1)).toMatchObject({ session_id: 'sess_a', parent_subagent_id: 'helper_1' })
  })
})

describe('continuing', () => {
  const previous = (over: Partial<ExternalRun> = {}): ExternalRun => ({ id: 'run_0', object: 'external_run', session_id: 'sess_a', name: 'Claude Code', provider: 'claude-code', prompt: 'first', status: 'completed', created_at: 1, transcript_id: 'sess-prev', ...over })

  it('continues the earlier session', async () => {
    const run = await begin('now fix the test', { continueRun: previous() })
    await run.result
    const [call] = calls()
    expect(call!.argv).toEqual(expect.arrayContaining(['--resume', 'sess-prev']))
    expect(call!.argv).not.toContain('--session-id')
    expect(recorded.at(-1)).toMatchObject({ continues: 'run_0' })
  })

  it('starts fresh and says so when the session is gone', async () => {
    process.env['FAKE_MODE'] = 'lost'
    const run = await begin('again', { continueRun: previous() })
    const text = await textOf(run)
    expect(text).toContain('started a new session')
    expect(text).toContain('All done')
    const [first, second] = calls()
    expect(first!.argv).toContain('--resume')
    expect(second!.argv).toContain('--session-id')
    expect(second!.argv).not.toContain('--resume')
    expect(recorded.at(-1)?.status).toBe('completed')
  })
})

describe('a card that has to start over', () => {
  const previous = (over: Partial<ExternalRun> = {}): ExternalRun => ({ id: 'run_0', object: 'external_run', session_id: 'sess_a', name: 'Claude Code', provider: 'claude-code', prompt: 'first', status: 'completed', created_at: 1, transcript_id: 'sess-prev', ...over })
  const WHOLE = 'Add login\n\nthe whole card, with every detail'

  it('gives the tool the whole card when the earlier session is gone (the sandbox was reset), not the short follow-up', async () => {
    process.env['FAKE_MODE'] = 'lost'
    const run = await begin('The owner looked at "Add login" and asks for more:\n- use blue', { continueRun: previous(), freshTask: WHOLE })
    await run.result
    const [first, second] = calls()
    expect(first!.stdin).toContain('asks for more')
    expect(second!.argv).not.toContain('--resume')
    expect(second!.stdin).toBe(WHOLE)
    expect(recorded.at(-1)).toMatchObject({ status: 'completed', prompt: WHOLE })
  })

  it('gives the tool the whole card from the start when the earlier run kept no session', async () => {
    const run = await begin('Carry on with "Add login" where you stopped.', { continueRun: (({ transcript_id: _none, ...kept }) => kept)(previous()), freshTask: WHOLE })
    await run.result
    expect(calls()).toHaveLength(1)
    expect(calls()[0]!.stdin).toBe(WHOLE)
    expect(calls()[0]!.argv).not.toContain('--resume')
  })

  it('a resumed session still gets the short task', async () => {
    const run = await begin('short', { continueRun: previous(), freshTask: WHOLE })
    await run.result
    expect(calls()[0]!.stdin).toBe('short')
  })
})

describe('one run per sandbox', () => {
  it('refuses a second run while one is reserved or running, and allows one after it is stopped', async () => {
    process.env['FAKE_MODE'] = 'hang'
    const stop = new AbortController()
    const first = await begin('long job', {}, stop.signal)
    expect(() => reserve('sbx_1', { tool: 'codex' })).toThrow(SandboxBusyError)
    expect(() => reserve('sbx_1', { tool: 'codex' })).toThrow(/still running/u)
    await vi.waitFor(() => { expect(calls()).toHaveLength(1) })
    const { pid } = calls()[0]!
    stop.abort()
    const result = await first.result
    expect(result.stopReason).toBe('aborted')
    // The CLI is really gone, and the sandbox is free again.
    expect(() => process.kill(pid, 0)).toThrow()
    expect(() => reserve('sbx_1', { tool: 'codex' })).not.toThrow()
    expect(recorded.at(-1)).toMatchObject({ status: 'cancelled' })
  })

  it('a run stopped while its background work goes on is stopped, not completed, and keeps what it said', async () => {
    process.env['FAKE_MODE'] = 'background'
    const stop = new AbortController()
    const run = await begin('start a server', {}, stop.signal)
    await vi.waitFor(() => { expect(recorded.at(-1)?.steps?.some(step => step.kind === 'message')).toBe(true) }, 10_000)
    await new Promise(resolve => setTimeout(resolve, 200))
    stop.abort()
    expect((await run.result).stopReason).toBe('aborted')
    expect(recorded.at(-1)!.status).toBe('cancelled')
    expect(recorded.at(-1)!.steps?.some(step => step.kind === 'message')).toBe(true)
  })

  it('a reservation the caller gives back frees the sandbox', () => {
    reserve('sbx_1', { tool: 'claude-code' })
    release('sbx_1')
    expect(() => reserve('sbx_1', { tool: 'claude-code' })).not.toThrow()
  })

  it('does not start beside Vault secrets the owner did not allow it to read', async () => {
    setCodingHost(hostWith({ credential: async () => { throw new Error('asked for the sign-in') }, secretsInReach: async (_owner, sandboxId, root) => [`${sandboxId}_${root}`.toUpperCase(), 'B', 'C', 'D', 'E', 'F'] }))
    await expect(begin('x')).rejects.toThrow(/SBX_1_\w+, B, C, D, E and 1 more/)
    expect(() => reserve('sbx_1', { tool: 'claude-code' })).not.toThrow()
  })

  it('a run that cannot start frees the sandbox', async () => {
    setCodingHost(hostWith({ credential: async () => { throw new Error('vault down') } }))
    await expect(begin('x')).rejects.toThrow('vault down')
    expect(() => reserve('sbx_1', { tool: 'claude-code' })).not.toThrow()
  })
})

describe('a sandbox that goes away in the middle of a run', () => {
  /** The sandbox's subprocess service once its preset is evicted: `spawn` throws at once (not as a rejected promise). */
  const dying = (): { service: SubprocessService; kill(): void } => {
    let dead = false
    return {
      service: { spawn: spec => { if (dead) throw new Error('the subprocess service was disposed'); return subprocess.spawn(spec) } },
      kill: () => { dead = true },
    }
  }
  const beginIn = async (service: SubprocessService, signal: AbortSignal): Promise<SubagentRun> => {
    reserve('sbx_1', { tool: 'claude-code' })
    const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess: service, logger: { warn } })
    return await provider.start!({ cwd: work, signal, prompt: [{ type: 'text', text: 'long job' }], parent: { session: { id: 'sess_a' } } } as never)
  }

  it('still settles the run, records its end and frees the sandbox', async () => {
    process.env['FAKE_MODE'] = 'hang'
    const stop = new AbortController()
    const sandbox = dying()
    const run = await beginIn(sandbox.service, stop.signal)
    await vi.waitFor(() => { expect(calls()).toHaveLength(1) })
    sandbox.kill()
    stop.abort()
    // The result does not reject, the last record is not "running", and the sandbox takes a new run.
    expect((await run.result).stopReason).toBe('aborted')
    expect(recorded.at(-1)).toMatchObject({ status: 'cancelled' })
    expect(() => reserve('sbx_1', { tool: 'codex' })).not.toThrow()
  })

  it('removes the credential file when the sandbox can still be reached after the run', async () => {
    process.env['FAKE_MODE'] = 'hang'
    const file = join(dir, 'cred', 'auth.json')
    const claude = ADAPTERS.get('claude-code')!
    const real = ADAPTERS.get('codex')!
    ;(ADAPTERS as Map<string, unknown>).set('codex', { ...claude, id: 'codex', name: 'Codex', env: () => ({}), files: { path: file, newer: (a: string) => a } })
    try {
      setCodingHost(hostWith({ credential: async () => 'old', record: async (_owner, run) => { recorded.push(structuredClone(run)) } }))
      const stop = new AbortController()
      reserve('sbx_1', { tool: 'codex' })
      const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess, logger: { warn } })
      const run = await provider.start!({ cwd: work, signal: stop.signal, prompt: [{ type: 'text', text: 'x' }], parent: { session: { id: 'sess_a' } } } as never)
      await vi.waitFor(() => { expect(existsSync(file)).toBe(true) })
      stop.abort()
      await run.result
      expect(existsSync(file)).toBe(false)
    } finally {
      ;(ADAPTERS as Map<string, unknown>).set('codex', real)
    }
  })

  it('removes a credential file whose placement failed after writing it', async () => {
    const file = join(dir, 'cred', 'auth.json')
    const claude = ADAPTERS.get('claude-code')!
    const real = ADAPTERS.get('codex')!
    ;(ADAPTERS as Map<string, unknown>).set('codex', { ...claude, id: 'codex', name: 'Codex', env: () => ({}), files: { path: file, newer: (a: string) => a } })
    try {
      setCodingHost(hostWith({ credential: async () => 'secret-copy' }))
      // The placing step writes the file, then the service reports a failure (a timeout after the write).
      const failing: SubprocessService = { spawn: (spec) => {
        const child = subprocess.spawn(spec) as { done: Promise<unknown> }
        if (spec.env?.['AGENTRY_VALUE'] === undefined) return child
        return { ...child, done: child.done.then(() => ({ exitCode: null })) }
      } }
      reserve('sbx_1', { tool: 'codex' })
      const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess: failing, logger: { warn } })
      await expect(provider.start!({ cwd: work, signal: new AbortController().signal, prompt: [{ type: 'text', text: 'x' }], parent: { session: { id: 'sess_a' } } } as never)).rejects.toThrow(/sign-in/u)
      expect(existsSync(file)).toBe(false)
      expect(() => reserve('sbx_1', { tool: 'codex' })).not.toThrow()
    } finally {
      ;(ADAPTERS as Map<string, unknown>).set('codex', real)
    }
  })

  it('stopSandboxRun ends the run in a sandbox and waits for its end; it does nothing for a free sandbox', async () => {
    process.env['FAKE_MODE'] = 'hang'
    await stopSandboxRun('sbx_1')
    const run = await begin('long job')
    await vi.waitFor(() => { expect(calls()).toHaveLength(1) })
    await stopSandboxRun('sbx_1')
    expect(recorded.at(-1)).toMatchObject({ status: 'cancelled' })
    expect((await run.result).stopReason).toBe('aborted')
    expect(() => reserve('sbx_1', { tool: 'codex' })).not.toThrow()
  })
})

describe('a tool that leaves a process holding its output', () => {
  it('a finished run stays finished when the stream is cut after the tool exited', async () => {
    process.env['FAKE_MODE'] = 'orphan'
    reserve('sbx_1', { tool: 'claude-code' })
    const exiting: SubprocessService = { spawn: spec => subprocess.spawn({ ...spec, doneOnExit: true }) }
    const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess: exiting, logger: { warn } })
    const run = await provider.start!({ cwd: work, signal: new AbortController().signal, prompt: [{ type: 'text', text: 'x' }], parent: { session: { id: 'sess_a' } } } as never)
    const result = await run.result
    expect(result.stopReason).toBe('completed')
    expect(recorded.at(-1)).toMatchObject({ status: 'completed' })
    expect(JSON.stringify(result.output)).toContain('All done')
  }, 15_000)
})

describe('what the parent is told', () => {
  it('caps the answer at 4000 characters and lists changed files', () => {
    const text = resultText({ ok: true, answer: 'x'.repeat(9000) }, [{ path: 'src/a.ts', added: 3, removed: 1 }], 'run_1')
    expect(text.length).toBeLessThan(4400)
    expect(text).toContain('src/a.ts +3 -1')
    expect(text).toContain('run_1')
  })

  it('a plan limit tells the parent not to code it itself', async () => {
    process.env['FAKE_MODE'] = 'limit'
    const run = await begin('x')
    const text = await textOf(run)
    expect(text).toMatch(/usage limit.*Do not write the code yourself/su)
    expect((await run.result).stopReason).toBe('error')
    expect(recorded.at(-1)).toMatchObject({ status: 'failed', error: expect.stringContaining('usage limit') })
    expect(JSON.stringify(recorded)).not.toContain(TOKEN)
  })

  it('lists the files a run changed inside a repository, and no list without one', async () => {
    const git = async (...args: string[]): Promise<void> => { await new Promise<void>((resolve) => { spawn('git', ['-C', work, '-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], { stdio: 'ignore' }).on('close', () => { resolve() }) }) }
    process.env['FAKE_MODE'] = 'edit'
    const plain = await begin('no repo')
    await plain.result
    expect(recorded.at(-1)?.changes).toBeUndefined()
    rmSync(join(work, 'changed.ts'))
    await git('init', '-q')
    await git('commit', '-q', '--allow-empty', '-m', 'start')
    const run = await begin('edit it')
    const text = await textOf(run)
    expect(recorded.at(-1)?.changes).toEqual([{ path: 'changed.ts', added: 3, removed: 0 }])
    expect(text).toContain('changed.ts +3 -0')
  })

  it('explains the usual failures', () => {
    const facts = { signedIn: true, timedOut: false, timeoutMs: 1_200_000 }
    expect(explainFailure('Claude Code', { ...facts, timedOut: true })).toBe('Claude Code timed out after 20 min and was stopped.')
    expect(explainFailure('Claude Code', { ...facts, aborted: true })).toBe('Claude Code was stopped.')
    expect(explainFailure('Claude Code', { ...facts, exitCode: 127 })).toContain('not installed')
    expect(explainFailure('Claude Code', { ...facts, exitCode: 1 })).toContain('may have expired')
    expect(explainFailure('Claude Code', { ...facts, signedIn: false, exitCode: 1 })).toContain('If it is not signed in')
  })
})

describe('a restart', () => {
  it('marks runs left running as interrupted, and only those', async () => {
    const store = new MemoryStore()
    const owner = ownerId('test')
    const run = (id: string, status: ExternalRun['status']): ExternalRun => ({ id, object: 'external_run', session_id: 'sess_a', name: 'Claude Code', provider: 'claude-code', prompt: 'x', status, created_at: 1 })
    await store.externalRuns.put(owner, run('a', 'running'))
    await store.externalRuns.put(owner, run('b', 'completed'))
    expect(await store.externalRuns.interruptRunning()).toBe(1)
    expect((await store.externalRuns.list(owner, 'sess_a')).map(r => r.status)).toEqual(['interrupted', 'completed'])
  })
})

describe('a tool whose sign-in is a file', () => {
  it('places it for the run, keeps a newer copy the tool wrote, and removes it', async () => {
    const file = join(dir, 'cred', 'auth.json')
    const claude = ADAPTERS.get('claude-code')!
    const real = ADAPTERS.get('codex')!
    ;(ADAPTERS as Map<string, unknown>).set('codex', { ...claude, id: 'codex', name: 'Codex', env: () => ({ FAKE_CRED_FILE: file }), files: { path: file, newer: (a: string, b: string) => b > a ? b : a } })
    try {
      setCodingHost(hostWith({ credential: async () => 'old', saveCredential: async (_owner, tool, value) => { saved.push({ tool, value }) } }))
      process.env['FAKE_MODE'] = 'refresh'
      const run = await begin('x', { tool: 'codex' })
      await run.result
      expect(saved).toEqual([{ tool: 'codex', value: 'refreshed' }])
      expect(existsSync(file)).toBe(false)
      expect(JSON.stringify(calls())).not.toContain('old')
    } finally {
      ;(ADAPTERS as Map<string, unknown>).set('codex', real)
    }
  })
})

describe('settings', () => {
  it('offers every agent unless it is switched off', () => {
    expect(codingConfig({ AGENTRY_CODING_TOOLS: 'off' })).toBeUndefined()
    expect(codingConfig({ AGENTRY_CLAUDE_CODE: '0' })).toBeUndefined()
    expect(codingConfig({})?.tools).toEqual(codingConfig({ AGENTRY_CLAUDE_CODE: '1' })?.tools)
    expect(codingConfig({ AGENTRY_CLAUDE_CODE: '1' })).toMatchObject({ tools: ['claude-code', 'codex', 'gemini', 'opencode', 'hermes', 'pi'], timeoutMs: 60 * 60_000, codexLoginCli: 'codex' })
    expect(codingConfig({ AGENTRY_CLAUDE_CODE: '1', AGENTRY_CODEX_LOGIN_CLI: '/opt/codex' })?.codexLoginCli).toBe('/opt/codex')
  })

  it('skips an id that is not a coding tool with a warning, and takes the time limit from either setting', () => {
    const messages: string[] = []
    const config = codingConfig({ AGENTRY_CODING_TOOLS: 'claude-code, cursor,nonsense', AGENTRY_CLAUDE_CODE_TIMEOUT_MINUTES: '20' }, message => { messages.push(message) })
    expect(config).toMatchObject({ tools: ['claude-code'], timeoutMs: 20 * 60_000 })
    expect(messages).toHaveLength(2)
    expect(messages.join(' ')).toMatch(/cursor.*not a coding tool/su)
    expect(codingConfig({ AGENTRY_CODING_TOOLS: 'claude-code', AGENTRY_CODING_TIMEOUT_MINUTES: '5', AGENTRY_CLAUDE_CODE_TIMEOUT_MINUTES: '20' })?.timeoutMs).toBe(5 * 60_000)
    expect(codingConfig({ AGENTRY_CODING_TOOLS: 'cursor' })).toBeUndefined()
  })

  it('mounts the coding provider in a sandbox preset, with no model-facing tool row', () => {
    const rows = codingRows({ owner: 'o1', sandboxId: 'sbx_1' })
    expect(rows).toEqual([{ id: 'agentry-sbx-coding', name: '@agentry/api/coding-sandbox', config: { providerName: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1' } }])
  })
})

describe('the chat\'s own tools for its brain', () => {
  const seen: Array<Record<string, unknown>> = []
  let closed = 0
  const chatTools = () => Object.assign(async (message: Record<string, unknown>) => {
    seen.push(message)
    return message['id'] === undefined ? undefined : { jsonrpc: '2.0', id: message['id'], result: { content: [{ type: 'text', text: 'three notes' }] } }
  }, { close: () => { closed += 1 } })
  const CALL = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'notes_list', arguments: {} } }
  const place = (name: string, code: string): string => {
    const path = join(dir, name)
    writeFileSync(path, `#!${process.execPath}\n${code}`)
    chmodSync(path, 0o755)
    return path
  }

  beforeEach(() => {
    seen.length = 0
    closed = 0
    setCodingHost(hostWith({ credential: async () => undefined, record: async (_owner, run) => { recorded.push(structuredClone(run)) }, rootSession: id => id, chatTools }))
  })

  it('Claude Code calls one over its open pipes; a run that is not the brain gets none', async () => {
    process.env['AGENTRY_CLAUDE_CODE_COMMAND'] = place('claude-tools', `
      if (process.argv[2] === 'auth') process.exit(0)
      const out = frame => process.stdout.write(JSON.stringify(frame) + '\\n')
      if (!process.argv.includes('--permission-prompt-tool')) { out({ type: 'result', subtype: 'success', result: 'no tools' }); process.exit(0) }
      require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const frame = JSON.parse(line)
        if (frame.type === 'user') out({ type: 'control_request', request_id: 'r1', request: { subtype: 'mcp_message', server_name: 'agentry', message: ${JSON.stringify(CALL)} } })
        if (frame.type === 'control_response') out({ type: 'result', subtype: 'success', result: frame.response.response.mcp_response.result.content[0].text })
      }).on('close', () => process.exit(0))`)
    expect(await textOf(await begin('list my notes', { brain: true }))).toContain('three notes')
    expect(seen).toEqual([CALL])
    expect(closed).toBe(1)
    expect(await textOf(await begin('list my notes'))).toContain('no tools')
    expect(seen).toHaveLength(1)
  })

  it('Codex calls one at a server beside it, which takes only the run\'s token and is gone after the run', async () => {
    const kept = join(dir, 'kept.json')
    process.env['AGENTRY_CODEX_COMMAND'] = place('codex-tools', `
      if (process.argv[2] === 'login') process.exit(0)
      const url = JSON.parse(process.argv.find(arg => arg.startsWith('mcp_servers.agentry.url=')).split('=')[1]), token = process.env.AGENTRY_TOOLS_TOKEN
      const post = auth => fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(CALL))} })
      process.stdin.resume().on('end', async () => {
        const answer = await (await post(token)).json(), refused = (await post('other')).status
        require('fs').writeFileSync(${JSON.stringify(kept)}, JSON.stringify({ url, token, refused, inArgv: process.argv.join(' ').includes(token) }))
        const out = frame => console.log(JSON.stringify(frame))
        out({ type: 'thread.started', thread_id: 't1' }); out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: answer.result.content[0].text } }); out({ type: 'turn.completed', usage: {} })
      })`)
    try {
      expect(await textOf(await begin('list my notes', { tool: 'codex', brain: true }))).toContain('three notes')
    } finally {
      delete process.env['AGENTRY_CODEX_COMMAND']
    }
    const left = JSON.parse(readFileSync(kept, 'utf8')) as { url: string; token: string; refused: number; inArgv: boolean }
    expect(left).toMatchObject({ refused: 401, inArgv: false })
    expect(seen).toEqual([CALL])
    await expect(fetch(left.url, { method: 'POST', headers: { authorization: `Bearer ${left.token}` }, body: '{}' })).rejects.toThrow()
  })
})
