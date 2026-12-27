/**
 * This computer's screen for an agent brain (Claude Code, Codex, ACP agents) in a chat on This computer. The brain gets
 * the same engine the chat's own model uses, as a stdio MCP server started with the run and ended with it:
 *   Windows and macOS: `dsh --profile cua-mcp` (DSH's `dsh-cua-mcp`), consent `allow` because Agentry asks first, and
 *   the real mouse and keyboard blocked (`profiles/cua-mcp.patch.yml`), because `allow` would hand them over unasked;
 *   Linux: the shipped `cua-driver mcp` (the desktop app passes its path as `AGENTRY_CUA_DRIVER`).
 * Every `tools/call` goes through `gatedScreen` first: refused after the tray's Stop, and the first one in a chat asks the
 * person once, the same question and answer as the chat's own calls (`askToUseScreen`).
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type { ExternalApproval } from '../approvals/approval-bridge.ts'
import { CUA_MCP_PATCH } from '../package-files.ts'
import { askToUseScreen, screenActivity, SCREEN_STOPPED_REASON, stepLabel, type ScreenActivity } from './computer-use.ts'
import { ownDisplay } from './own-display.ts'
import { personQuiet } from './person-quiet.ts'

/** The server name every brain sees (`mcp__screen__...`). */
export const SCREEN_NAME = 'screen'

export const SCREEN_NOTE = 'You can use this computer\'s screen: the mcp__screen__ tools. It is the person\'s own computer, and they may be using it. Use it only for desktop apps; for web pages use your browser. If there is a tool that gives the screen API reference, call it first. The first use in a chat asks the person.'

/** The server's tools that touch nothing on the screen. */
const NOT_STEPS: ReadonlySet<string> = new Set(['cua_get_api_reference', 'cua_reset'])

/** How to start the screen's MCP server. */
export interface ScreenChild { command: string; args: string[]; env: Record<string, string>; cwd?: string }

type Env = Record<string, string | undefined>

/** What a screen child may see of this process: a program's essentials and the desktop session, never a key. */
const CHILD_NAMES = [
  'PATH', 'Path', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'USERNAME',
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'DBUS_SESSION_BUS_ADDRESS',
  'CUA_DRIVER_RS_ENABLE_WAYLAND',
]

function pick(env: Env): Record<string, string> {
  return Object.fromEntries(CHILD_NAMES.flatMap(name => env[name] === undefined || env[name] === '' ? [] : [[name, env[name]!]]))
}

/** The CLI arguments of this process without the desktop shell's guard (`--import <guard>`). */
function runtimeArgs(execArgv: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < execArgv.length; i += 1) {
    if (execArgv[i] === '--import' && /guard\.mjs/u.test(execArgv[i + 1] ?? '')) { i += 1; continue }
    out.push(execArgv[i]!)
  }
  return out
}

export interface AppScreenOptions {
  env?: Env
  platform?: NodeJS.Platform
  execPath?: string
  argv?: readonly string[]
  execArgv?: readonly string[]
  exists?: (file: string) => boolean
  electron?: boolean
}

/**
 * The screen's MCP server for a brain, or `undefined` when this host has none (no desktop app, or Linux without the
 * shipped helper, or a host that is not the DSH command line).
 */
export function appScreen(options: AppScreenOptions = {}): ScreenChild | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  if (platform === 'linux') {
    const driver = env['AGENTRY_CUA_DRIVER']
    if (driver === undefined || driver === '' || !exists(driver)) return undefined
    return { command: driver, args: ['mcp', '--no-overlay'], env: { ...pick(env), CUA_DRIVER_RS_TELEMETRY_ENABLED: '0' } }
  }
  if (platform !== 'win32' && platform !== 'darwin') return undefined
  // Only the desktop app has a screen: its shell marks the API process.
  if (env['AGENTRY_HOST_HOME'] === undefined) return undefined
  const argv = options.argv ?? process.argv
  const cli = argv[1]
  // Without the patch there is no screen, not a screen with the real mouse.
  if (cli === undefined || !exists(cli) || !exists(CUA_MCP_PATCH)) return undefined
  const dshHome = join(env['DSH_HOME'] ?? join(homedir(), '.dsh'), 'agentry-cua-mcp')
  const electron = options.electron ?? process.versions['electron'] !== undefined
  return {
    command: options.execPath ?? process.execPath,
    args: [...runtimeArgs(options.execArgv ?? process.execArgv), cli, '--profile', 'cua-mcp', '--patch', CUA_MCP_PATCH],
    env: { ...pick(env), ...(env['DSH_ROOT'] === undefined ? {} : { DSH_ROOT: env['DSH_ROOT'] }), DSH_HOME: dshHome, DSH_CUA_CONSENT: 'allow', ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
  }
}

type Message = Record<string, unknown>

/** One stdio MCP server, spoken to by passing a client's JSON-RPC messages through under their own ids. */
class StdioMcp {
  readonly #spec: ScreenChild
  readonly #start: typeof spawn
  #child: ChildProcessWithoutNullStreams | undefined
  #buffer = ''
  #closed = false
  readonly #pending = new Map<string, (reply: Message | undefined) => void>()

  constructor(spec: ScreenChild, start: typeof spawn = spawn) {
    this.#spec = spec
    this.#start = start
  }

  #open(): ChildProcessWithoutNullStreams {
    if (this.#child !== undefined) return this.#child
    const child = this.#start(this.#spec.command, this.#spec.args, { env: this.#spec.env, ...(this.#spec.cwd === undefined ? {} : { cwd: this.#spec.cwd }), stdio: 'pipe' })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.#buffer += chunk
      for (let end = this.#buffer.indexOf('\n'); end >= 0; end = this.#buffer.indexOf('\n')) {
        const line = this.#buffer.slice(0, end).trim()
        this.#buffer = this.#buffer.slice(end + 1)
        this.#read(line)
      }
    })
    child.stderr.resume()
    child.stdin.on('error', () => undefined)
    const ended = (): void => {
      this.#child = undefined
      for (const [key, done] of this.#pending) { this.#pending.delete(key); done(undefined) }
    }
    child.once('error', ended)
    child.once('exit', ended)
    this.#child = child
    return child
  }

  #read(line: string): void {
    if (line === '') return
    let message: Message
    try { message = JSON.parse(line) as Message } catch { return }
    // A reply to something we sent; the server's own requests and notifications have nowhere to go.
    if (message['method'] !== undefined || message['id'] === undefined) return
    const done = this.#pending.get(JSON.stringify(message['id']))
    if (done === undefined) return
    this.#pending.delete(JSON.stringify(message['id']))
    done(message)
  }

  /** @returns the server's reply, or `undefined` for a notification or when the server went away. */
  send(message: Message, signal: AbortSignal, timeoutMs: number): Promise<Message | undefined> {
    if (this.#closed) return Promise.resolve(undefined)
    const child = this.#open()
    if (message['id'] === undefined) {
      child.stdin.write(`${JSON.stringify(message)}\n`)
      return Promise.resolve(undefined)
    }
    const key = JSON.stringify(message['id'])
    return new Promise<Message | undefined>((resolve) => {
      const finish = (reply: Message | undefined): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.#pending.delete(key)
        resolve(reply)
      }
      const timer = setTimeout(() => finish(undefined), timeoutMs)
      const onAbort = (): void => finish(undefined)
      signal.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(key, finish)
      child.stdin.write(`${JSON.stringify(message)}\n`)
    })
  }

  close(): void {
    this.#closed = true
    const child = this.#child
    this.#child = undefined
    for (const [key, done] of this.#pending) { this.#pending.delete(key); done(undefined) }
    if (child === undefined) return
    child.stdin.end()
    child.kill()
  }
}

/** The caller of the screen for one run: a JSON-RPC message in, its reply out; `close` ends the server. */
export type GatedScreen = ((message: Message) => Promise<Message | undefined>) & { close(): void }

export interface GatedScreenInput {
  target: ScreenChild
  /** The chat the question shows in. */
  sessionId: string
  /** The run, so the question shows while the chat has no turn open. */
  runId?: string | undefined
  ask(sessionId: string, request: ExternalApproval): Promise<ApprovalOutcome>
  signal: AbortSignal
  activity?: ScreenActivity
  /** Tests. */
  start?: typeof spawn
  timeoutMs?: number
}

const refusal = (id: unknown, words: string): Message => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: words }], isError: true } })

/** @returns the caller of the screen for a brain's run: the person is asked once per chat, and Stop is obeyed. */
export function gatedScreen(input: GatedScreenInput): GatedScreen {
  const activity = input.activity ?? screenActivity
  const server = new StdioMcp(input.target, input.start)
  const timeoutMs = input.timeoutMs ?? 600_000
  const untrack = activity.track(() => server.close())
  const call = async (message: Message): Promise<Message | undefined> => {
    if (message['method'] === 'tools/call') {
      if (activity.stopped) return refusal(message['id'], SCREEN_STOPPED_REASON)
      const refused = await askToUseScreen({ sessionId: input.sessionId, approve: input.ask, runId: input.runId, signal: input.signal })
      if (refused !== undefined) return refusal(message['id'], refused)
      const busy = await personQuiet.before((message['params'] as Message | undefined)?.['arguments'], input.signal)
      if (busy !== undefined) return refusal(message['id'], busy)
      activity.touch(input.sessionId)
    }
    const params = message['method'] === 'tools/call' ? (message['params'] ?? {}) as Message : undefined
    const name = String(params?.['name'] ?? '')
    // Reading the reference or resetting does nothing on the screen.
    const ended = params === undefined || NOT_STEPS.has(name) ? undefined : activity.step(stepLabel(name, params['arguments']))
    const send = (): Promise<Message | undefined> => server.send(message, input.signal, timeoutMs)
    const reply = await (params === undefined || NOT_STEPS.has(name) ? send() : ownDisplay.during(name, send))
    personQuiet.after(params?.['arguments'])
    ended?.(reply === undefined || reply['error'] !== undefined || (reply['result'] as Message | undefined)?.['isError'] === true)
    if (reply === undefined && message['id'] !== undefined) return { jsonrpc: '2.0', id: message['id'], error: { code: -32000, message: 'The screen did not answer.' } }
    return reply
  }
  return Object.assign(call, { close: () => { untrack(); server.close() } })
}
