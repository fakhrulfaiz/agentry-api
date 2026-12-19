/**
 * Codex as a coding tool: the recorded `codex exec --json` output read into steps and an answer, what reaches the CLI
 * (a real shell and a fake CLI that replays the recordings), the sign-in file's life, plan windows from a session file,
 * skills in Codex's own folder, the refreshed sign-in race, and the device sign-in output.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADAPTERS } from '../src/coding/adapter.ts'
import { codexAdapter, newerAuth, planOfSession, windowOfMinutes } from '../src/coding/codex.ts'
import { CodexStream } from '../src/coding/codex-steps.ts'
import { findDeviceCode, CodexSignIn, codexSignInLink } from '../src/coding/codex-signin.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { codingProvider, keepNewer, release, reserve } from '../src/coding/run.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import { readSkillFiles, type SkillFolder } from '../src/coding/skills.ts'
import { hostWith } from './support/coding-host.ts'
import { localSubprocess } from './support/local-subprocess.ts'

const fixture = (name: string): string[] => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').trim().split('\n')
const THREAD = '00000000-0000-7000-8000-000000000001'
const auth = (lastRefresh: string | undefined, access = 'a', account = 'x'): string => JSON.stringify({ auth_mode: 'chatgpt', ...(lastRefresh === undefined ? {} : { last_refresh: lastRefresh }), tokens: { access_token: access, refresh_token: 'r', id_token: 'i', account_id: account } })

/** A line of a session file as Codex writes it, from the recorded shape. */
const RATE_LINE = JSON.stringify({ timestamp: '2026-12-12T10:00:00.000Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'codex', primary: { used_percent: 0.0, window_minutes: 43200, resets_at: 1799686217 }, secondary: null, credits: { has_credits: false }, plan_type: 'free', rate_limit_reached_type: null } } })

describe('the recorded output', () => {
  it('turns the recorded output into steps and a final answer', () => {
    const stream = new CodexStream('run1', () => 100)
    for (const line of fixture('codex-exec.jsonl')) stream.feed(line)
    expect(stream.session).toBe(THREAD)
    expect(stream.completed).toBe(true)
    expect(stream.answer).toBe('Created [codex.py](/workspace/delegation-repo/codex.py) with `neg(a)` returning `-a`; I’ll remember OTTER.')
    expect(stream.steps.map(step => step.kind)).toEqual(['message', 'tool_call', 'tool_output', 'message'])
    const call = stream.steps[1]!
    expect(call).toMatchObject({ kind: 'tool_call', name: 'Bash' })
    expect(JSON.parse((call as { arguments: string }).arguments).command).toContain('codex.py')
    expect(stream.steps[2]).toMatchObject({ kind: 'tool_output', call_id: (call as { call_id: string }).call_id, failed: false })
    // Input counted without the cached part, as for Claude Code.
    expect(stream.usage).toEqual({ input_tokens: 21334 - 14464, cached_tokens: 14464, output_tokens: 131, cost_estimate_usd: null })
  })

  it('reads a follow-up that remembers', () => {
    const stream = new CodexStream('run2')
    for (const line of fixture('codex-exec-resume.jsonl')) stream.feed(line)
    expect(stream.session).toBe(THREAD)
    expect(stream.answer).toContain('OTTER')
    expect(stream.steps).toHaveLength(1)
  })

  it('reads the other item kinds and keeps a failed turn apart from a retry notice', () => {
    const stream = new CodexStream('r')
    const events = [
      { type: 'item.completed', item: { id: 'a', type: 'file_change', changes: [{ path: 'x.ts', kind: 'update' }], status: 'completed' } },
      { type: 'item.started', item: { id: 'b', type: 'mcp_tool_call', server: 's', tool: 't', arguments: { q: 1 }, result: null, error: null, status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'b', type: 'mcp_tool_call', server: 's', tool: 't', arguments: { q: 1 }, result: { content: [{ type: 'text', text: 'found' }] }, error: null, status: 'completed' } },
      { type: 'item.completed', item: { id: 'c', type: 'web_search', call_id: 'c', query: 'node', action: {} } },
      { type: 'item.completed', item: { id: 'd', type: 'todo_list', items: [{ text: 'one', completed: true }, { text: 'two', completed: false }] } },
      { type: 'item.completed', item: { id: 'e', type: 'reasoning', text: 'thinking' } },
      { type: 'error', message: 'Reconnecting... 1/5' },
      { type: 'turn.failed', error: { message: "You've hit your usage limit." } },
    ]
    for (const event of events) stream.feed(JSON.stringify(event))
    expect(stream.steps.map(step => step.kind === 'tool_call' ? step.name : step.kind)).toEqual(['Edit', 'tool_output', 'mcp__s__t', 'tool_output', 'WebSearch', 'message'])
    expect(stream.steps[3]).toMatchObject({ output: 'found' })
    expect(stream.steps[5]).toMatchObject({ text: '[x] one\n[ ] two' })
    expect(stream.failed).toBe("You've hit your usage limit.")
    expect(stream.completed).toBe(false)
  })
})

describe('plan windows from a session file', () => {
  it('reads the recorded line: a 30-day window, no weekly one', () => {
    expect(planOfSession(`{"junk":1}\n${RATE_LINE}\n`)).toEqual([{ window: 'other', label: '30-day', used: 0, resets_at: 1799686217, status: 'ok' }])
  })

  it('names the 5-hour and weekly windows, and marks a full one reached', () => {
    const line = JSON.stringify({ payload: { rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_at: 1800000000 }, secondary: { used_percent: 85.5, window_minutes: 10080, resets_at: 1800500000 } } } })
    expect(planOfSession(line)).toEqual([
      { window: 'five_hour', label: '5-hour', used: 1, resets_at: 1800000000, status: 'reached' },
      { window: 'weekly', label: 'Weekly', used: 0.855, resets_at: 1800500000, status: 'warning' },
    ])
    expect(windowOfMinutes(120)).toEqual({ window: 'other', label: '2-hour' })
  })

  it('shows no plan when there is no such line or it is cut', () => {
    expect(planOfSession('')).toEqual([])
    expect(planOfSession('{"payload":{"rate_limits":{"primary":')).toEqual([])
  })
})

describe('the newer sign-in', () => {
  it('keeps the one refreshed later, by time and not by text', () => {
    const early = auth('2026-12-12T10:00:00Z')
    const late = auth('2026-12-12T11:00:00Z')
    expect(newerAuth(early, late)).toBe(late)
    expect(newerAuth(late, early)).toBe(late)
    // Nanoseconds, and a different notation of the same hour.
    expect(newerAuth(auth('2026-12-12T10:00:00.123456789Z'), auth('2026-12-12T10:00:00.123456790Z', 'b'))).toBe(auth('2026-12-12T10:00:00.123456790Z', 'b'))
    expect(newerAuth(auth('2026-12-12T12:00:00+01:00'), auth('2026-12-12T11:30:00Z', 'b'))).toBe(auth('2026-12-12T11:30:00Z', 'b'))
  })

  it('never replaces one account by another, however late the other was refreshed', () => {
    const stored = auth('2026-12-12T10:00:00Z', 'new', 'acct_new')
    const oldRun = auth('2026-12-12T12:00:00Z', 'old', 'acct_old')
    expect(newerAuth(stored, oldRun)).toBe(stored)
    // The same account still takes the later refresh.
    expect(newerAuth(stored, auth('2026-12-12T12:00:00Z', 'b', 'acct_new'))).toBe(auth('2026-12-12T12:00:00Z', 'b', 'acct_new'))
  })

  it('lets the readable time win over a missing or broken one', () => {
    const good = auth('2026-12-12T10:00:00Z')
    expect(newerAuth(auth(undefined), good)).toBe(good)
    expect(newerAuth(good, auth('not a time'))).toBe(good)
    expect(newerAuth(good, 'not json')).toBe(good)
    const x = auth(undefined, 'x')
    expect(newerAuth(x, auth(undefined, 'y'))).toBe(x)
  })

  it('never lets an older refresh replace a newer one that was stored while it ran', async () => {
    let stored = auth('2026-12-12T09:00:00Z', 'start')
    const saves: string[] = []
    const host = { credential: async () => stored, saveCredential: async (_o: string, _t: string, value: string) => { await new Promise(resolve => setTimeout(resolve, 5)); stored = value; saves.push(value) } }
    // Two sandboxes started from the same sign-in; the second to finish carries the older refresh.
    const newest = auth('2026-12-12T11:00:00Z', 'newest')
    const older = auth('2026-12-12T10:00:00Z', 'older')
    await Promise.all([keepNewer(host, 'o1', 'codex', newerAuth, newest), keepNewer(host, 'o1', 'codex', newerAuth, older)])
    expect(stored).toBe(newest)
    expect(saves).toEqual([newest])
    // The other order gives the same.
    stored = auth('2026-12-12T09:00:00Z', 'start')
    saves.length = 0
    await Promise.all([keepNewer(host, 'o1', 'codex', newerAuth, older), keepNewer(host, 'o1', 'codex', newerAuth, newest)])
    expect(stored).toBe(newest)
  })

  it('does not bring back a sign-in the owner removed meanwhile', async () => {
    const saveCredential = vi.fn(async () => undefined)
    await keepNewer({ credential: async () => undefined, saveCredential }, 'o1', 'codex', newerAuth, auth('2026-12-12T11:00:00Z'))
    expect(saveCredential).not.toHaveBeenCalled()
  })
})

describe('the device sign-in output', () => {
  const OUTPUT = '\u001b[94mWelcome to Codex\u001b[0m\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94mABCD-EFGH1\u001b[0m\n'

  it('reads the link and the one-time code', () => {
    expect(findDeviceCode(OUTPUT)).toEqual({ url: 'https://auth.openai.com/codex/device', user_code: 'ABCD-EFGH1' })
    expect(findDeviceCode('Welcome\n1. Open this link\n   https://auth.openai.com/codex/device\n')).toBeNull()
  })

  it('shows only links on OpenAI sign-in hosts', () => {
    expect(codexSignInLink('https://chatgpt.com/auth/device')).toBe('https://chatgpt.com/auth/device')
    expect(codexSignInLink('https://evil.example/auth.openai.com')).toBeNull()
    expect(codexSignInLink('https://auth.openai.com.evil.example/x')).toBeNull()
    expect(codexSignInLink('http://auth.openai.com/x')).toBeNull()
    expect(findDeviceCode(OUTPUT.replace('auth.openai.com', 'phish.example'))).toBeNull()
  })

  it('runs the CLI with a throwaway home, answers pending until it has exited with a sign-in, then removes the folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-login-'))
    const script = join(dir, 'codex')
    const go = join(dir, 'go')
    const authText = auth('2026-12-12T10:00:00Z')
    // The CLI gets a small environment of its own, so the paths are in the script.
    writeFileSync(script, `#!${process.execPath}
const fs = require('fs'), path = require('path')
fs.writeFileSync(${JSON.stringify(join(dir, 'seen.json'))}, JSON.stringify({ argv: process.argv.slice(2), home: process.env.CODEX_HOME, HOME: process.env.HOME }))
process.stdout.write(${JSON.stringify(OUTPUT)})
// Read the file's content on a timer: a watch records its first state when it starts, so a change made between the
// output above and the watch starting (a loaded machine) would never be seen.
setInterval(() => {
  let now = ''
  try { now = fs.readFileSync(${JSON.stringify(go)}, 'utf8') } catch { return }
  if (now !== 'now') return
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), ${JSON.stringify(authText)})
  process.stdout.write('Successfully logged in\\n')
  process.exit(0)
}, 20)
`)
    chmodSync(script, 0o755)
    writeFileSync(go, '')
    const signIn = new CodexSignIn({ cli: script })
    try {
      const started = await signIn.start('o1')
      expect(started).toMatchObject({ url: 'https://auth.openai.com/codex/device', user_code: 'ABCD-EFGH1' })
      const seen = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8')) as { argv: string[]; home: string; HOME: string }
      expect(seen.argv).toEqual(['login', '--device-auth', '-c', 'cli_auth_credentials_store="file"'])
      expect(seen.home.startsWith(tmpdir())).toBe(true)
      expect(await signIn.complete('o1', started.id)).toEqual({ pending: true })
      await expect(signIn.complete('other', started.id)).rejects.toMatchObject({ code: 'unknown_flow' })
      writeFileSync(go, 'now')
      let done: Awaited<ReturnType<typeof signIn.complete>> = { pending: true }
      await vi.waitFor(async () => { done = await signIn.complete('o1', started.id); expect('credential' in done).toBe(true) })
      expect(done).toEqual({ credential: authText })
      expect(existsSync(seen.HOME)).toBe(false)
      // A finished flow is over.
      await expect(signIn.complete('o1', started.id)).rejects.toMatchObject({ code: 'unknown_flow' })
    } finally {
      await signIn.dispose()
    }
  })

  it('cancelling ends the real process behind a launcher too, so nothing writes the sign-in afterwards', async () => {
    // `npm install -g @openai/codex` gives a Node launcher that starts the real binary as a child: SIGKILL to the launcher alone leaves the child.
    const dir = mkdtempSync(join(tmpdir(), 'codex-login-'))
    const real = join(dir, 'real.js')
    const script = join(dir, 'codex')
    writeFileSync(real, `const fs = require('fs'), path = require('path')
setTimeout(() => {
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true })
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), 'orphan wrote this')
}, 700)
setInterval(() => undefined, 1000)
`)
    writeFileSync(script, `#!${process.execPath}
const { spawn } = require('child_process')
require('fs').writeFileSync(${JSON.stringify(join(dir, 'home'))}, process.env.HOME)
const child = spawn(process.execPath, [${JSON.stringify(real)}], { stdio: 'inherit', env: process.env })
child.on('exit', (code) => process.exit(code ?? 1))
process.stdout.write(${JSON.stringify(OUTPUT)})
`)
    chmodSync(script, 0o755)
    const signIn = new CodexSignIn({ cli: script })
    try {
      const started = await signIn.start('o1')
      const home = readFileSync(join(dir, 'home'), 'utf8')
      await signIn.cancel('o1', started.id)
      expect(existsSync(home)).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 1500))
      expect(existsSync(home)).toBe(false)
    } finally {
      await signIn.dispose()
    }
  })

  it('says so when the CLI is missing, and cancel removes the folder', async () => {
    await expect(new CodexSignIn({ cli: '/nonexistent/codex' }).start('o1')).rejects.toMatchObject({ code: 'cli_missing', message: expect.stringContaining('AGENTRY_CODEX_LOGIN_CLI') })
    const dir = mkdtempSync(join(tmpdir(), 'codex-login-'))
    const script = join(dir, 'codex')
    writeFileSync(script, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(join(dir, 'home'))}, process.env.HOME); process.stdout.write(${JSON.stringify(OUTPUT)}); setInterval(() => undefined, 1000)\n`)
    chmodSync(script, 0o755)
    const signIn = new CodexSignIn({ cli: script })
    try {
      const started = await signIn.start('o1')
      const home = readFileSync(join(dir, 'home'), 'utf8')
      expect(existsSync(home)).toBe(true)
      await signIn.cancel('o1', started.id)
      expect(existsSync(home)).toBe(false)
    } finally {
      await signIn.dispose()
    }
  })
})

/** Replays the recordings the way `codex exec` would, and reports what it saw. */
const FAKE_CLI = `
const fs = require('fs'), path = require('path')
let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { stdin += c })
process.stdin.on('end', () => {
  const argv = process.argv.slice(2)
  const home = process.env.CODEX_HOME
  const authFile = path.join(home, 'auth.json')
  const stat = (p) => { try { return (fs.statSync(p).mode & 0o777).toString(8) } catch { return null } }
  const skills = (() => { try { return fs.readdirSync(path.join(home, 'skills')).sort() } catch { return [] } })()
  fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify({ argv, stdin, home, auth: fs.existsSync(authFile) ? fs.readFileSync(authFile, 'utf8') : null, authMode: stat(authFile), dirMode: stat(home), openai: process.env.OPENAI_API_KEY, codexKey: process.env.CODEX_API_KEY, skills, pid: process.pid }) + '\\n')
  const mode = process.env.FAKE_MODE || 'ok'
  const resumed = argv.includes('resume')
  const lines = fs.readFileSync(process.env.FAKE_FIXTURE_DIR + (resumed ? '/codex-exec-resume.jsonl' : '/codex-exec.jsonl'), 'utf8').trim().split('\\n')
  const session = path.join(home, 'sessions', '2026', '12', '12')
  fs.mkdirSync(session, { recursive: true })
  fs.writeFileSync(path.join(session, 'rollout-2026-12-12T10-00-00-${THREAD}.jsonl'), process.env.FAKE_SESSION_LINE + '\\n')
  if (mode === 'refresh') fs.writeFileSync(authFile, process.env.FAKE_REFRESHED)
  if (mode === 'hang') { process.stdout.write(lines[0] + '\\n'); setInterval(() => undefined, 1000); return }
  if (mode === 'limit') {
    process.stdout.write(lines[0] + '\\n')
    process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } }) + '\\n')
    process.exit(1)
  }
  for (const line of lines) process.stdout.write(line + '\\n')
})
`

describe('a run through the runner', () => {
  let dir: string
  let home: string
  let work: string
  let outFile: string
  let oldHome: string | undefined
  let recorded: ExternalRun[]
  let stored: string | undefined
  const warn = vi.fn()

  const calls = (): Array<{ argv: string[]; stdin: string; home: string; auth: string | null; authMode: string | null; dirMode: string | null; openai?: string; codexKey?: string; skills: string[]; pid: number }> =>
    readFileSync(outFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as never)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codex-run-'))
    home = join(dir, 'home')
    work = join(dir, 'work')
    mkdirSync(home)
    mkdirSync(work)
    outFile = join(dir, 'out.jsonl')
    const script = join(dir, 'codex')
    writeFileSync(script, `#!${process.execPath}\n${FAKE_CLI}`)
    chmodSync(script, 0o755)
    oldHome = process.env['HOME']
    process.env['HOME'] = home
    process.env['AGENTRY_CODEX_COMMAND'] = script
    process.env['FAKE_OUT'] = outFile
    process.env['FAKE_MODE'] = 'ok'
    process.env['FAKE_FIXTURE_DIR'] = join(process.cwd(), 'tests', 'fixtures')
    process.env['FAKE_SESSION_LINE'] = RATE_LINE
    recorded = []
    stored = auth('2026-12-12T09:00:00Z', 'stored')
    warn.mockClear()
    setCodingHost(hostWith({
      tools: ['claude-code', 'codex'],
      credential: async () => stored,
      saveCredential: async (_owner, _tool, value) => { stored = value },
      record: async (_owner, run) => { recorded.push(structuredClone(run)) },
    }))
  })

  afterEach(() => {
    setCodingHost(undefined)
    release('sbx_1')
    if (oldHome === undefined) delete process.env['HOME']
    else process.env['HOME'] = oldHome
    for (const name of ['AGENTRY_CODEX_COMMAND', 'FAKE_OUT', 'FAKE_MODE', 'FAKE_FIXTURE_DIR', 'FAKE_SESSION_LINE', 'FAKE_REFRESHED', 'OPENAI_API_KEY', 'CODEX_API_KEY']) delete process.env[name]
  })

  async function begin(task: string, options: { continueRun?: ExternalRun; model?: string } = {}, signal = new AbortController().signal) {
    reserve('sbx_1', { tool: 'codex', ...options })
    const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess: localSubprocess, logger: { warn } })
    return await provider.start!({ cwd: work, signal, prompt: [{ type: 'text', text: task }], parent: { session: { id: 'sess_a' } } } as never)
  }
  const textOf = async (run: Awaited<ReturnType<typeof begin>>): Promise<string> => (await run.result).output.map(block => block.type === 'text' ? block.text : '').join('')
  const authFile = (): string => join(home, '.agentry', 'codex', 'auth.json')

  it('builds the arguments, passes the task on stdin and answers from the recorded output', async () => {
    const pwned = join(dir, 'pwned')
    const task = `-x "quoted" $(touch ${pwned})\nline two`
    const run = await begin(task, { model: 'gpt-5.2-codex' })
    const text = await textOf(run)
    const [call] = calls()
    expect(call!.argv).toEqual(['-c', 'cli_auth_credentials_store="file"', '-c', expect.stringMatching(/^developer_instructions="Do not add a Co-authored-by/u), 'exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', 'gpt-5.2-codex', '-'])
    expect(call!.stdin).toBe(task)
    expect(existsSync(pwned)).toBe(false)
    expect(call!.home).toBe(join(home, '.agentry', 'codex'))
    expect(text).toContain('I’ll remember OTTER')
    expect(recorded.at(-1)).toMatchObject({ status: 'completed', provider: 'codex', name: 'Codex', transcript_id: THREAD, usage: { input_tokens: 6870, cached_tokens: 14464, output_tokens: 131, cost_estimate_usd: null } })
    expect(recorded.at(-1)!.steps!.map(step => step.kind)).toEqual(['message', 'tool_call', 'tool_output', 'message'])
  })

  it('continues the earlier session with resume, task on stdin', async () => {
    const previous: ExternalRun = { id: 'run_0', object: 'external_run', session_id: 'sess_a', name: 'Codex', provider: 'codex', prompt: 'first', status: 'completed', created_at: 1, transcript_id: THREAD }
    const run = await begin('what did I ask you to remember?', { continueRun: previous })
    expect(await textOf(run)).toContain('OTTER')
    const [call] = calls()
    expect(call!.argv).toEqual(['-c', 'cli_auth_credentials_store="file"', '-c', expect.stringMatching(/^developer_instructions="Do not add a Co-authored-by/u), 'exec', 'resume', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', THREAD, '-'])
    expect(call!.stdin.startsWith('what did I ask you to remember?')).toBe(true)
    expect(recorded.at(-1)).toMatchObject({ continues: 'run_0', transcript_id: THREAD })
  })

  it('places the sign-in privately for the run only, and uses no API key found in the sandbox', async () => {
    process.env['OPENAI_API_KEY'] = 'sk-live-abc'
    process.env['CODEX_API_KEY'] = 'sk-live-def'
    await (await begin('hi')).result
    const [call] = calls()
    expect(call!.auth).toBe(stored)
    expect(call!.authMode).toBe('600')
    expect(call!.dirMode).toBe('700')
    expect(call!.openai).toBeUndefined()
    expect(call!.codexKey).toBeUndefined()
    expect(call!.argv.join(' ')).not.toContain('access_token')
    expect(JSON.stringify(recorded)).not.toContain('access_token')
    expect(existsSync(authFile())).toBe(false)
    // The home itself stays: the session is in it.
    expect(existsSync(join(home, '.agentry', 'codex', 'sessions'))).toBe(true)
  })

  it('removes the sign-in file after a run that failed, and says the plan limit was reached with its reset', async () => {
    process.env['FAKE_MODE'] = 'limit'
    process.env['FAKE_SESSION_LINE'] = JSON.stringify({ payload: { rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_at: 1800000000 }, secondary: null } } })
    const text = await textOf(await begin('x'))
    expect(existsSync(authFile())).toBe(false)
    expect(recorded.at(-1)).toMatchObject({ status: 'failed', failure: 'limit', plan: [{ window: 'five_hour', status: 'reached', used: 1 }] })
    expect(recorded.at(-1)!.error).toMatch(/usage limit was reached, resets 2027-01-15 08:00 UTC/u)
    expect(text).toMatch(/usage limit was reached, resets 2027-01-15 08:00 UTC/u)
    expect(text).toMatch(/Do not write the code yourself/u)
  })

  it('removes the sign-in file after a stop, and the CLI is gone', async () => {
    process.env['FAKE_MODE'] = 'hang'
    const stop = new AbortController()
    const run = await begin('long', {}, stop.signal)
    await vi.waitFor(() => { expect(calls()).toHaveLength(1) })
    await vi.waitFor(() => { expect(recorded.at(-1)?.transcript_id).toBe(THREAD) })
    stop.abort()
    expect((await run.result).stopReason).toBe('aborted')
    expect(existsSync(authFile())).toBe(false)
    expect(() => process.kill(calls()[0]!.pid, 0)).toThrow()
    expect(recorded.at(-1)!.status).toBe('cancelled')
  })

  it('keeps a sign-in Codex refreshed during the run, unless a newer one was stored meanwhile', async () => {
    process.env['FAKE_MODE'] = 'refresh'
    process.env['FAKE_REFRESHED'] = auth('2026-12-12T10:00:00Z', 'refreshed')
    await (await begin('x')).result
    expect(stored).toBe(process.env['FAKE_REFRESHED'])
    // Another sandbox stored a newer one while this one ran.
    const newest = auth('2026-12-12T12:00:00Z', 'newest')
    stored = auth('2026-12-12T09:00:00Z', 'stored')
    setCodingHost(hostWith({ tools: ['codex'], credential: async () => stored, saveCredential: async (_o, _t, value) => { stored = value }, record: async () => undefined }))
    process.env['FAKE_REFRESHED'] = auth('2026-12-12T11:00:00Z', 'older')
    reserve('sbx_1', { tool: 'codex' })
    const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess: localSubprocess, logger: { warn } })
    stored = newest
    await (await provider.start!({ cwd: work, signal: new AbortController().signal, prompt: [{ type: 'text', text: 'y' }], parent: { session: { id: 'sess_a' } } } as never)).result
    expect(stored).toBe(newest)
  })

  it('reports the plan from the run\'s session file', async () => {
    await (await begin('x')).result
    expect(recorded.at(-1)!.plan).toEqual([{ window: 'other', label: '30-day', used: 0, resets_at: 1799686217, status: 'ok' }])
    // No such line, no plan.
    process.env['FAKE_SESSION_LINE'] = '{"type":"event_msg"}'
    recorded.length = 0
    await (await begin('x')).result
    expect(recorded.at(-1)!.plan).toBeUndefined()
  })

  describe('skills in Codex\'s own folder', () => {
    const skill = (name: string): SkillFolder => {
      const folder = join(dir, 'host-skills', name)
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n${name}\n`)
      return { name, dir: folder, read: () => readSkillFiles(folder) }
    }
    const skillsDir = (): string => join(home, '.agentry', 'codex', 'skills')

    it('places the enabled skills, removes the ones switched off, and never touches .system or a folder of the user', async () => {
      mkdirSync(join(skillsDir(), '.system', 'builtin'), { recursive: true })
      writeFileSync(join(skillsDir(), '.system', 'builtin', 'SKILL.md'), 'codex own')
      mkdirSync(join(skillsDir(), 'mine'), { recursive: true })
      writeFileSync(join(skillsDir(), 'mine', 'SKILL.md'), 'user own')
      let enabled = [skill('alpha'), skill('beta'), skill('mine')]
      setCodingHost(hostWith({ tools: ['codex'], credential: async () => stored, saveCredential: async () => undefined, record: async () => undefined, skills: async () => enabled }))
      await (await begin('one')).result
      // A skill whose name is a user's folder is skipped and left as it was.
      expect(calls()[0]!.skills.filter(n => n !== '.agentry-placed')).toEqual(['.system', 'alpha', 'beta', 'mine'])
      expect(readFileSync(join(skillsDir(), 'mine', 'SKILL.md'), 'utf8')).toBe('user own')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('skill mine skipped'))
      expect(readFileSync(join(skillsDir(), 'beta', 'SKILL.md'), 'utf8')).toContain('beta')

      enabled = [skill('alpha')]
      await (await begin('two')).result
      expect(calls()[1]!.skills.filter(n => n !== '.agentry-placed')).toEqual(['.system', 'alpha', 'mine'])
      expect(readFileSync(join(skillsDir(), '.system', 'builtin', 'SKILL.md'), 'utf8')).toBe('codex own')
      expect(readFileSync(join(skillsDir(), 'mine', 'SKILL.md'), 'utf8')).toBe('user own')

      enabled = []
      await (await begin('three')).result
      expect(calls()[2]!.skills.filter(n => n !== '.agentry-placed')).toEqual(['.system', 'mine'])
      expect(readdirSync(work)).toEqual([])
    })
  })
})

describe('the adapter', () => {
  it('is registered, and its home and sign-in file are set up as the runs need', () => {
    const adapter = ADAPTERS.get('codex')!
    expect(adapter).toBeDefined()
    expect(adapter.files!.path).toBe('~/.agentry/codex/auth.json')
    expect(adapter.unset).toEqual(['OPENAI_API_KEY', 'CODEX_API_KEY'])
    expect(adapter.setup).toContain('CODEX_HOME="$HOME/.agentry/codex"')
    expect(adapter.version).toBe('0.177.3')
    expect(codexAdapter().argv({ task: 'x', cwd: '/w', sessionId: 's' }).slice(-1)).toEqual(['-'])
    expect(statSync(new URL('./fixtures/codex-exec.jsonl', import.meta.url)).isFile()).toBe(true)
  })
})
