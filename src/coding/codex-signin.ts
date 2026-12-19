/**
 * Sign in to Codex, per user: `codex login --device-auth` on the API host with a throwaway home, so it leaves no login
 * state behind and never touches anybody's own `~/.codex`. The CLI prints a page on OpenAI's site and a one-time code,
 * then waits until the person has entered the code there, writes `auth.json` and exits. No terminal is needed.
 *
 * `start` returns the page and the code; the browser asks `complete` again until it holds the sign-in. The `auth.json`
 * text goes to the caller (to be sealed), never into a log or an answer.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { SignInError } from '../claude-code/signin.ts'
import { isAuthFile } from './codex.ts'

/** Where the device page lives; any other link in the CLI's output is not shown. */
const SIGN_IN_HOSTS = ['auth.openai.com', 'chatgpt.com']
const MAX_OUTPUT = 64 * 1024
/** The one-time code expires after 15 minutes; so does the flow. */
const LIFETIME_MS = 15 * 60_000

/**
 * @param value - a candidate link from the CLI's output.
 * @returns the link when it is an https link on OpenAI's sign-in hosts, else `null`.
 */
export function codexSignInLink(value: string): string | null {
  try {
    const url = new URL(value)
    const host = url.hostname.toLowerCase()
    const trusted = SIGN_IN_HOSTS.some(allowed => host === allowed || host.endsWith(`.${allowed}`))
    return url.protocol === 'https:' && trusted && url.username === '' && url.password === '' ? url.href : null
  } catch {
    return null
  }
}

/**
 * @param output - the CLI's output so far (colours allowed).
 * @returns the page and the one-time code (`XXXX-XXXXX`) once both were printed, else `null`.
 */
export function findDeviceCode(output: string): { url: string; user_code: string } | null {
  const lines = stripVTControlCharacters(output).split(/\r?\n/u)
  let url: string | null = null
  for (const line of lines) {
    for (const match of line.matchAll(/https:\/\/\S+/gu)) url ??= codexSignInLink(match[0].replace(/[),.;]+$/u, ''))
  }
  if (url === null) return null
  // The code follows its own sentence; a code-shaped word elsewhere (a version, a path) is not taken.
  const at = lines.findIndex(line => /one-time code/iu.test(line))
  for (const line of at < 0 ? [] : lines.slice(at + 1, at + 4)) {
    const code = /^\s*([A-Z0-9]{4}-[A-Z0-9]{4,6})\s*$/u.exec(line)?.[1]
    if (code !== undefined) return { url, user_code: code }
  }
  return null
}

/** Options of {@link CodexSignIn}. */
export interface CodexSignInOptions {
  /** The CLI to run (`AGENTRY_CODEX_LOGIN_CLI`, else `codex` on the PATH). */
  cli: string
  log?: (message: string) => void
  /** How long the CLI may take to print the page and code. */
  startTimeoutMs?: number
  /** How long a started sign-in waits for the person. */
  lifetimeMs?: number
  /** Replaceable for tests. */
  spawn?: typeof spawn
}

interface Flow {
  id: string
  owner: string
  child: ChildProcess
  home: string
  output: string
  timer: NodeJS.Timeout
  watch: (() => void) | undefined
  exited: boolean
  exitCode: number | null
}

/** Runs device sign-ins, one at a time per owner. */
export class CodexSignIn {
  readonly #flows = new Map<string, Flow>()
  readonly #options: CodexSignInOptions

  constructor(options: CodexSignInOptions) {
    this.#options = options
  }

  /**
   * Start the CLI and wait for its page and code. An earlier unfinished sign-in of the owner is cancelled.
   * @throws SignInError when the CLI is missing or prints no code in time.
   */
  async start(owner: string): Promise<{ id: string; url: string; user_code: string }> {
    for (const flow of [...this.#flows.values()]) if (flow.owner === owner) await this.#end(flow)
    const home = await mkdtemp(join(tmpdir(), 'agentry-codex-signin-'))
    await mkdir(join(home, 'codex'), { mode: 0o700 })
    const run = this.#options.spawn ?? spawn
    const child = run(this.#options.cli, ['login', '--device-auth', '-c', 'cli_auth_credentials_store="file"'], {
      env: { PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin', HOME: home, CODEX_HOME: join(home, 'codex'), BROWSER: 'true', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group: the `codex` an npm install gives is a launcher that starts the real binary as a child.
      detached: true,
    })
    const flow: Flow = { id: randomUUID(), owner, child, home, output: '', timer: setTimeout(() => undefined, 0), watch: undefined, exited: false, exitCode: null }
    clearTimeout(flow.timer)
    this.#flows.set(flow.id, flow)
    let missing = false
    const receive = (chunk: Buffer): void => {
      if (flow.output.length < MAX_OUTPUT) flow.output += chunk.toString('utf8')
      flow.watch?.()
    }
    child.stdout?.on('data', receive)
    child.stderr?.on('data', receive)
    child.once('error', (error: NodeJS.ErrnoException) => { missing = error.code === 'ENOENT'; flow.exited = true; flow.watch?.() })
    child.once('close', (code) => { flow.exited = true; flow.exitCode = code; flow.watch?.() })
    try {
      const found = await this.#until(flow, () => findDeviceCode(flow.output), this.#options.startTimeoutMs ?? 30_000)
      if (found === null) {
        if (missing) throw new SignInError('cli_missing', 'Codex is not installed on this server. Install it (npm install -g @openai/codex) or set AGENTRY_CODEX_LOGIN_CLI to its path, then try again.')
        throw new SignInError('no_link', flow.exited ? 'Codex stopped before it showed a sign-in code. Check the server, then try again.' : 'Codex did not show a sign-in code in time. Check that it is installed and up to date on the server, then try again.')
      }
      flow.timer = setTimeout(() => { void this.#end(flow) }, this.#options.lifetimeMs ?? LIFETIME_MS)
      flow.timer.unref()
      return { id: flow.id, ...found }
    } catch (error: unknown) {
      await this.#end(flow)
      throw error
    }
  }

  /**
   * @returns the `auth.json` text once the CLI has written it and exited (the flow is over), or `pending` while the person has not finished.
   * @throws SignInError when the flow is unknown or ended, or the CLI stopped without a sign-in.
   */
  async complete(owner: string, id: string): Promise<{ credential: string } | { pending: true }> {
    const flow = this.#flows.get(id)
    if (flow === undefined || flow.owner !== owner) throw new SignInError('unknown_flow', 'This sign-in is no longer running. Start sign-in again.')
    if (!flow.exited) return { pending: true }
    let text: string | undefined
    if (flow.exitCode === 0) text = await readFile(join(flow.home, 'codex', 'auth.json'), 'utf8').catch(() => undefined)
    if (text !== undefined && isAuthFile(text)) {
      await this.#end(flow)
      return { credential: text }
    }
    this.#options.log?.(`agents-api: Codex sign-in ended without a sign-in (exit code ${String(flow.exitCode)})`)
    await this.#end(flow)
    throw new SignInError(flow.exitCode === 0 ? 'failed' : 'rejected', 'Codex did not finish signing in. Start sign-in again.')
  }

  /** Cancel an unfinished sign-in of the owner. */
  async cancel(owner: string, id: string): Promise<void> {
    const flow = this.#flows.get(id)
    if (flow !== undefined && flow.owner === owner) await this.#end(flow)
  }

  /** Stop every running sign-in (server shutdown). */
  async dispose(): Promise<void> {
    await Promise.all([...this.#flows.values()].map(flow => this.#end(flow)))
  }

  #until<T>(flow: Flow, read: () => T | null, ms: number): Promise<T | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { flow.watch = undefined; resolve(null) }, ms)
      const check = (): void => {
        const value = read()
        if (value !== null || flow.exited) {
          clearTimeout(timer)
          flow.watch = undefined
          resolve(value)
        }
      }
      flow.watch = check
      check()
    })
  }

  async #end(flow: Flow): Promise<void> {
    if (!this.#flows.delete(flow.id)) return
    clearTimeout(flow.timer)
    flow.output = ''
    if (!flow.exited) {
      // The whole group (the launcher's child would write `auth.json` again); only while the flow is open, so a recycled id is never signalled.
      const pid = flow.child.pid
      if (pid !== undefined) {
        try { process.kill(-pid, 'SIGKILL') } catch { flow.child.kill('SIGKILL') }
      } else flow.child.kill('SIGKILL')
      await new Promise<void>((resolve) => {
        const wait = setTimeout(resolve, 2000)
        flow.child.once('close', () => { clearTimeout(wait); resolve() })
      })
    }
    await rm(flow.home, { recursive: true, force: true }).catch(() => undefined)
  }
}
