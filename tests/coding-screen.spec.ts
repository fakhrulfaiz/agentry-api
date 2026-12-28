/**
 * Coding tools on a Desktop computer: what reaches Claude Code and Codex (fake CLIs record their argv), that a plain
 * sandbox run is unchanged, the TOML Codex is given (checked with a real parser), and the chat's own screen actions
 * being refused while a run holds the screen.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { codexAdapter } from '../src/coding/codex.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { activeRun, codingProvider, release, reserve, type CodingRunOptions } from '../src/coding/run.ts'
import { SANDBOX_BROWSER_NOTE, SCREEN_NOTE, SCREEN_SERVER, screenRefusal } from '../src/coding/screen.ts'
import { mountScreenGuard } from '../src/mount-desktop.ts'
import { hostWith } from './support/coding-host.ts'
import { localSubprocess as subprocess } from './support/local-subprocess.ts'

/** Records argv and the screen-related environment, then acts like either tool depending on its name. */
const FAKE_CLI = `
const fs = require('fs')
let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { stdin += c })
process.stdin.on('end', () => {
  const argv = process.argv.slice(2)
  fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify({ argv, stdin, secretsDir: process.env.DSH_SECRETS_DIR ?? null }) + '\\n')
  const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n')
  if (process.env.FAKE_TOOL === 'codex') {
    out({ type: 'thread.started', thread_id: '0198f2a0-1111-7000-8000-000000000001' })
    if (process.env.FAKE_MODE === 'hang') { setInterval(() => undefined, 1000); return }
    out({ type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'ok' } })
    out({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } })
    return
  }
  out({ type: 'system', subtype: 'init', session_id: 'sess-fake' })
  if (process.env.FAKE_MODE === 'hang') { setInterval(() => undefined, 1000); return }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'sess-fake' })
})
`

let dir: string
let work: string
let outFile: string
let oldHome: string | undefined
const warn = vi.fn()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coding-screen-'))
  work = join(dir, 'work')
  mkdirSync(work)
  mkdirSync(join(dir, 'home'))
  outFile = join(dir, 'out.jsonl')
  for (const name of ['claude', 'codex']) {
    const script = join(dir, name)
    writeFileSync(script, `#!${process.execPath}\n${FAKE_CLI}`)
    chmodSync(script, 0o755)
  }
  process.env['AGENTRY_CLAUDE_CODE_COMMAND'] = join(dir, 'claude')
  process.env['AGENTRY_CODEX_COMMAND'] = join(dir, 'codex')
  process.env['FAKE_OUT'] = outFile
  oldHome = process.env['HOME']
  process.env['HOME'] = join(dir, 'home')
})

afterEach(() => {
  setCodingHost(undefined)
  release('sbx_1')
  release('sbx_2')
  if (oldHome === undefined) delete process.env['HOME']
  else process.env['HOME'] = oldHome
  for (const name of ['AGENTRY_CLAUDE_CODE_COMMAND', 'AGENTRY_CODEX_COMMAND', 'FAKE_OUT', 'FAKE_MODE', 'FAKE_TOOL']) delete process.env[name]
})

const calls = (): Array<{ argv: string[]; stdin: string; secretsDir: string | null }> =>
  readFileSync(outFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as never)

async function begin(tool: CodingRunOptions['tool'], desktop: boolean, signal = new AbortController().signal, sandboxId = 'sbx_1', browser?: { port: number; desktop: boolean }) {
  process.env['FAKE_TOOL'] = tool
  setCodingHost(hostWith({ tools: ['claude-code', 'codex'], credential: async () => (tool === 'codex' ? JSON.stringify({ tokens: { access_token: 'a', refresh_token: 'r' } }) : 'tok'), desktop: async () => desktop, ...(browser === undefined ? {} : { sandboxBrowser: async () => browser }) }))
  reserve(sandboxId, { tool })
  const provider = codingProvider({ name: `coding-${sandboxId}`, owner: 'o1', sandboxId, subprocess, logger: { warn } })
  return await provider.start!({ cwd: work, signal, prompt: [{ type: 'text', text: 'build a page' }], parent: { session: { id: 'sess_a' } } } as never)
}

const NO_ATTRIBUTION_CLAUDE = JSON.stringify({ attribution: { commit: '', pr: '' } })

describe('Claude Code on a Desktop', () => {
  it('gets the screen server without type_secret, the note, and no secrets folder', async () => {
    await (await begin('claude-code', true)).result
    const [call] = calls()
    const argv = call!.argv
    expect(argv.slice(0, 10)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'bypassPermissions', '--settings', NO_ATTRIBUTION_CLAUDE, '--session-id'])
    // The note beside the task's system prompt, then the two variadic flags at the very end.
    expect(argv.slice(11)).toEqual([
      '--append-system-prompt', SCREEN_NOTE,
      '--disallowedTools', 'mcp__desktop__type_secret',
      '--mcp-config', expect.any(String),
    ])
    const config = JSON.parse(argv.at(-1)!) as { mcpServers: Record<string, { type: string; command: string; args: string[]; env: Record<string, string> }> }
    expect(config).toEqual({ mcpServers: { desktop: { type: 'stdio', command: 'node', args: ['/usr/local/lib/agentry/desktop-mcp.mjs'], env: { DISPLAY: ':99' } } } })
    expect(Object.keys(config.mcpServers['desktop']!.env)).not.toContain('DSH_SECRETS_DIR')
    expect(argv).not.toContain('--strict-mcp-config')
    expect(call!.stdin).toBe('build a page')
    expect(JSON.stringify(argv)).not.toContain('tok')
  })

  it('is unchanged on a plain sandbox: no flags, no note', async () => {
    await (await begin('claude-code', false)).result
    const [call] = calls()
    expect(call!.argv.slice(0, 10)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'bypassPermissions', '--settings', NO_ATTRIBUTION_CLAUDE, '--session-id'])
    expect(call!.argv).toHaveLength(11)
    expect(call!.argv.join(' ')).not.toMatch(/mcp|desktop|disallowed|append-system-prompt|screen/iu)
  })

  it('goes on when the host cannot say whether it is a Desktop (no screen)', async () => {
    process.env['FAKE_TOOL'] = 'claude-code'
    setCodingHost(hostWith({ credential: async () => 'tok', desktop: async () => { throw new Error('store down') } }))
    reserve('sbx_1', { tool: 'claude-code' })
    const run = await codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess, logger: { warn } }).start!({ cwd: work, signal: new AbortController().signal, prompt: [{ type: 'text', text: 'x' }], parent: { session: { id: 's' } } } as never)
    await run.result
    expect(calls()[0]!.argv).toHaveLength(11)
  })
})

describe('Codex on a Desktop', () => {
  it('gets the screen server in -c overrides, type_secret disabled, and the note joined to the no-attribution rule', async () => {
    await (await begin('codex', true)).result
    const argv = calls()[0]!.argv
    const exec = argv.indexOf('exec')
    const overrides = argv.slice(0, exec)
    expect(overrides).toEqual([
      '-c', 'cli_auth_credentials_store="file"',
      '-c', expect.stringMatching(/^developer_instructions=/u),
      '-c', 'mcp_servers.desktop.command="node"',
      '-c', 'mcp_servers.desktop.args=["/usr/local/lib/agentry/desktop-mcp.mjs"]',
      '-c', 'mcp_servers.desktop.env={DISPLAY=":99"}',
      '-c', 'mcp_servers.desktop.disabled_tools=["type_secret"]',
    ])
    const instructions = JSON.parse(overrides[3]!.slice('developer_instructions='.length)) as string
    expect(instructions).toContain('Do not add a Co-authored-by trailer')
    expect(instructions).toContain(SCREEN_NOTE)
    expect(argv.slice(exec)).toEqual(['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-'])
    expect(argv.join(' ')).not.toContain('DSH_SECRETS_DIR')
  })

  it('is unchanged on a plain sandbox', async () => {
    await (await begin('codex', false)).result
    expect(calls()[0]!.argv).toEqual(['-c', 'cli_auth_credentials_store="file"', '-c', expect.stringMatching(/^developer_instructions="Do not add a Co-authored-by[^]*"$/u), 'exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-'])
    expect(calls()[0]!.argv.join(' ')).not.toMatch(/mcp_servers|desktop|screen/iu)
  })
})

const hasPython = spawnSync('python3', ['-c', 'import tomllib']).status === 0

describe('the TOML given to Codex', () => {
  /** Parse `key=value` override lines the way Codex reads `-c`: one TOML document, dotted keys. */
  const parse = (lines: string[]): unknown => {
    const result = spawnSync('python3', ['-c', 'import sys, json, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: lines.join('\n'), encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
    return JSON.parse(result.stdout)
  }
  const overrides = (args: string[]): string[] => args.filter((_, i) => i % 2 === 1)

  it.skipIf(!hasPython)('reads back as the same command, arguments, environment and disabled tools, whatever the text holds', () => {
    const server = { command: 'node', args: ['/p/with "quotes" and \\ backslash\nnewline', '--flag=é'], env: { DISPLAY: ':99', 'ODD-KEY': 'v"x\\y', 'with space': '1' } }
    const args = codexAdapter().screen!(server, ['type_secret', 'odd"tool'])
    expect(parse(overrides(args))).toEqual({ mcp_servers: { desktop: { command: 'node', args: server.args, env: server.env, disabled_tools: ['type_secret', 'odd"tool'] } } })
  })

  it.skipIf(!hasPython)('reads the real server and the developer instructions back too', () => {
    const adapter = codexAdapter()
    const screen = { args: adapter.screen!(structuredClone(SCREEN_SERVER), ['type_secret']), note: SCREEN_NOTE }
    const argv = adapter.argv({ task: 't', cwd: '/w', sessionId: 's', screen })
    const parsed = parse(overrides(argv.slice(0, argv.indexOf('exec')))) as { developer_instructions: string; mcp_servers: { desktop: { env: Record<string, string> } } }
    expect(parsed.developer_instructions).toContain(SCREEN_NOTE)
    expect(parsed.developer_instructions).toMatch(/^Do not add a Co-authored-by/u)
    expect(parsed.mcp_servers.desktop.env).toEqual({ DISPLAY: ':99' })
  })
})

describe('the chat\'s own screen while a run holds it', () => {
  it('waits while the person has control, and then has the agent look again instead of acting', async () => {
    let hook: ((exec: { name: string; signal?: AbortSignal }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    let holds = 3
    mountScreenGuard({ on: (_event: string, fn: typeof hook) => { hook = fn } } as unknown as Context, 'sbx_person', async () => holds-- > 0, 1)
    const next = async (): Promise<string> => 'ran'
    expect(await hook!({ name: 'mcp__desktop__screenshot' }, next)).toBe('ran')
    expect(await hook!({ name: 'mcp__desktop__click' }, next)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('gave it back') })
    expect(await hook!({ name: 'mcp__desktop__click' }, next)).toBe('ran')
    holds = 1_000
    expect(await hook!({ name: 'mcp__desktop__click', signal: AbortSignal.timeout(20) }, next)).toEqual({ kind: 'cancel' })
  })

  /** A bare agent scope that remembers the pre-execute hook mountScreenGuard registers. */
  const guard = (sandboxId: string) => {
    let hook: ((exec: { name: string }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    mountScreenGuard({ on: (_event: string, fn: typeof hook) => { hook = fn } } as unknown as Context, sandboxId)
    return async (name: string): Promise<unknown> => await hook!({ name }, async () => 'ran')
  }
  const ACTIONS = ['click', 'move', 'drag', 'scroll', 'type', 'key', 'type_secret', 'open_app']

  it('refuses every action naming the tool, lets screenshot and other tools through, then frees it when the run ends', async () => {
    const call = guard('sbx_1')
    for (const action of ACTIONS) expect(await call(`mcp__desktop__${action}`)).toBe('ran')
    process.env['FAKE_MODE'] = 'ok'
    const run = await begin('claude-code', true)
    expect(activeRun('sbx_1')).toEqual({ tool: 'claude-code', name: 'Claude Code' })
    for (const action of ACTIONS) {
      expect(await call(`mcp__desktop__${action}`)).toEqual({ kind: 'deny', reason: 'Claude Code is using the screen. Wait until it has finished, or stop it.' })
    }
    expect(await call('mcp__desktop__screenshot')).toBe('ran')
    expect(await call('mcp__browser__click')).toBe('ran')
    expect(await call('bash')).toBe('ran')
    await run.result
    await vi.waitFor(() => { expect(activeRun('sbx_1')).toBeUndefined() })
    for (const action of ACTIONS) expect(await call(`mcp__desktop__${action}`)).toBe('ran')
  })

  it('names Codex for a Codex run, and does not touch another sandbox', async () => {
    const here = guard('sbx_1')
    const there = guard('sbx_2')
    const run = await begin('codex', true)
    expect(await here('mcp__desktop__key')).toMatchObject({ kind: 'deny', reason: 'Codex is using the screen. Wait until it has finished, or stop it.' })
    expect(await there('mcp__desktop__key')).toBe('ran')
    await run.result
  })

  it('frees the screen when the run is stopped', async () => {
    process.env['FAKE_MODE'] = 'hang'
    const abort = new AbortController()
    const call = guard('sbx_1')
    const run = await begin('claude-code', true, abort.signal)
    await vi.waitFor(() => { expect(readFileSync(outFile, 'utf8')).not.toBe('') })
    expect(await call('mcp__desktop__click')).toMatchObject({ kind: 'deny' })
    abort.abort()
    await run.result
    await vi.waitFor(() => { expect(activeRun('sbx_1')).toBeUndefined() })
    expect(await call('mcp__desktop__click')).toBe('ran')
  })

  it('frees the screen when the run fails to start, and for the pure rule: no run, no refusal', async () => {
    expect(screenRefusal('mcp__desktop__click', undefined)).toBeUndefined()
    expect(screenRefusal('mcp__desktop__screenshot', { tool: 'codex', name: 'Codex' })).toBeUndefined()
    expect(screenRefusal('mcp__desktop__click', { tool: 'codex', name: 'Codex' })).toBe('Codex is using the screen. Wait until it has finished, or stop it.')
    setCodingHost(undefined)
    reserve('sbx_1', { tool: 'claude-code' })
    const provider = codingProvider({ name: 'coding-sbx_1', owner: 'o1', sandboxId: 'sbx_1', subprocess, logger: { warn } })
    await expect(provider.start!({ cwd: work, signal: new AbortController().signal, prompt: [], parent: { session: { id: 's' } } } as never)).rejects.toThrow()
    expect(activeRun('sbx_1')).toBeUndefined()
  })
})

describe('the sandbox browser for a coding run', () => {
  it('Claude Code on a plain sandbox gets the browser on the chat\'s port, with no screen', async () => {
    await (await begin('claude-code', false, undefined, 'sbx_1', { port: 9333, desktop: false })).result
    const argv = calls()[0]!.argv
    expect(argv).toContain(SANDBOX_BROWSER_NOTE)
    expect(argv).not.toContain('--disallowedTools')
    const config = JSON.parse(argv.at(-1)!) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> }
    expect(Object.keys(config.mcpServers)).toEqual(['browser'])
    expect(config.mcpServers['browser']!.command).toBe('/bin/sh')
    expect(config.mcpServers['browser']!.env['AGENTRY_MCP_PORT']).toBe('9333')
    expect(config.mcpServers['browser']!.env['DISPLAY']).toBeUndefined()
  })

  it('Codex on a Desktop gets the screen and the browser attached to the screen\'s Chromium', async () => {
    await (await begin('codex', true, undefined, 'sbx_1', { port: 9222, desktop: true })).result
    const argv = calls()[0]!.argv.join(' ')
    expect(argv).toContain('mcp_servers.desktop.command=')
    expect(argv).toContain('mcp_servers.browser.command="/bin/sh"')
    const env = calls()[0]!.argv.find(arg => arg.startsWith('mcp_servers.browser.env='))!
    expect(env).toContain('AGENTRY_MCP_PORT="9222"')
    expect(env).toContain('DISPLAY=":99"')
  })
})
