/**
 * Sign in to Claude, per user: `claude setup-token` (a long-lived subscription token for unattended use) runs in a
 * short-lived helper process on the API host, inside a pseudo-terminal (the CLI draws a terminal UI) made by `script`,
 * with a throwaway HOME so it leaves no login state behind and never touches anybody's own `~/.claude`.
 *
 * The flow has two steps: `start` runs the CLI until it prints Anthropic's sign-in link and returns the link; the
 * user signs in on Anthropic's page and pastes the code back, `complete` types it into the same process and waits
 * for the printed token. The token goes to the caller (to be sealed), never into a log or an answer.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

/** Where Anthropic's sign-in lives; any other link in the CLI's output is not shown. */
const SIGN_IN_HOSTS = ['claude.com', 'claude.ai', 'console.anthropic.com', 'platform.claude.com']
/** Most CLI output kept for parsing. */
const MAX_OUTPUT = 256 * 1024

/** A sign-in cannot continue; `message` is safe to show the user. */
export class SignInError extends Error {
  constructor(readonly code: 'cli_missing' | 'no_link' | 'unknown_flow' | 'bad_code' | 'rejected' | 'timeout' | 'cancelled' | 'failed', message: string) {
    super(message)
    this.name = 'SignInError'
  }
}

/**
 * @param value - a candidate link from the CLI's output.
 * @returns the link when it is an https link on Anthropic's sign-in hosts, else `null`.
 */
export function signInLink(value: string): string | null {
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
 * @param output - the CLI's terminal output so far (escape sequences allowed).
 * @returns the sign-in link once the CLI has printed it, else `null`.
 */
export function findSignInLink(output: string): string | null {
  for (const line of stripVTControlCharacters(output).split(/\r?\n/u)) {
    for (const match of line.matchAll(/https:\/\/\S+/gu)) {
      const link = signInLink(match[0].replace(/[),.;]+$/u, ''))
      if (link !== null) return link
    }
  }
  return null
}

/**
 * @param output - the CLI's terminal output so far.
 * @returns the long-lived token it printed, else `null`.
 */
export function findToken(output: string): string | null {
  const match = /sk-ant-oat\d*-[A-Za-z0-9_-]{20,}/u.exec(stripVTControlCharacters(output))
  return match === null ? null : match[0]
}

/**
 * @param output - the CLI's terminal output after the code was entered.
 * @returns the CLI's own error line (e.g. "OAuth error: That code wasn't accepted. …"), else `null`.
 */
export function findCliError(output: string): string | null {
  const match = /(?:OAuth error|Error):\s*([^\r\n]+)/u.exec(stripVTControlCharacters(output))
  return match === null ? null : match[1]!.replace(/\s+/gu, ' ').trim().slice(0, 300)
}

/** The output's last characters with anything token-like removed, for the server log. */
export function redactedTail(output: string): string {
  return stripVTControlCharacters(output).replace(/sk-ant-[A-Za-z0-9_-]+/gu, 'sk-ant-[removed]').replace(/[A-Za-z0-9_-]{40,}/gu, '[long-removed]').replace(/\s+/gu, ' ').slice(-800)
}

/**
 * @param pasted - what the user pasted from Anthropic's page.
 * @returns the code (`code#state` as shown), or `null` when it is not a plausible code.
 */
export function cleanCode(pasted: string): string | null {
  const code = pasted.trim()
  return /^[A-Za-z0-9_\-#.:]{8,1024}$/u.test(code) ? code : null
}

/** Options of {@link ClaudeSignIn}. */
export interface SignInOptions {
  /** The CLI to run (`claude`, or an absolute path), looked up for each sign-in when it is a function. */
  cli: string | (() => Promise<string>)
  /** Pause between typing the code and pressing Enter (default 500 ms). */
  enterDelayMs?: number
  /** Told the CLI's last output (tokens removed) when a sign-in fails, for the server log. */
  log?: (message: string) => void
  /** How long the CLI may take to print the link. */
  startTimeoutMs?: number
  /** How long a started sign-in waits for its code. */
  lifetimeMs?: number
  /** How long the CLI may take to print the token after the code. */
  completeTimeoutMs?: number
  /** Replaceable for tests. */
  spawn?: typeof spawn
}

interface Flow {
  id: string
  owner: string
  child: ChildProcess
  home: string
  output: string
  codeSent: boolean
  timer: NodeJS.Timeout
  /** Called on every output chunk and at exit. */
  watch: (() => void) | undefined
  exited: boolean
}

/** Runs sign-ins, one at a time per owner. */
export class ClaudeSignIn {
  readonly #flows = new Map<string, Flow>()
  readonly #options: SignInOptions

  constructor(options: SignInOptions) {
    this.#options = options
  }

  /**
   * Start the CLI and wait for its sign-in link. An earlier unfinished sign-in of the owner is cancelled.
   * @returns the flow id and the link to open.
   * @throws SignInError when the CLI is missing or prints no link in time.
   */
  async start(owner: string): Promise<{ id: string; url: string }> {
    for (const flow of [...this.#flows.values()]) if (flow.owner === owner) await this.#end(flow)
    const { cli } = this.#options
    const program = typeof cli === 'string' ? cli : await cli()
    const home = await mkdtemp(join(tmpdir(), 'agentry-claude-signin-'))
    const run = this.#options.spawn ?? spawn
    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: home,
      TERM: 'xterm',
      BROWSER: 'true',
      NO_COLOR: '1',
      AGENTRY_CLAUDE_BIN: program,
    }
    // A pseudo-terminal from `script`; the terminal is made very wide so the link and the token never wrap.
    const child = run('script', ['-qefc', 'stty cols 2000 rows 50 2>/dev/null; exec "$AGENTRY_CLAUDE_BIN" setup-token', '/dev/null'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const flow: Flow = { id: randomUUID(), owner, child, home, output: '', codeSent: false, timer: setTimeout(() => undefined, 0), watch: undefined, exited: false }
    clearTimeout(flow.timer)
    this.#flows.set(flow.id, flow)
    const receive = (chunk: Buffer): void => {
      if (flow.output.length < MAX_OUTPUT) flow.output += chunk.toString('utf8')
      flow.watch?.()
    }
    child.stdout?.on('data', receive)
    child.stderr?.on('data', receive)
    child.once('error', () => { flow.exited = true; flow.watch?.() })
    child.once('close', () => { flow.exited = true; flow.watch?.() })
    try {
      const url = await this.#until(flow, () => findSignInLink(flow.output), this.#options.startTimeoutMs ?? 30_000)
      if (url === null) throw new SignInError('no_link', flow.exited ? this.#exitMessage(flow) : 'Claude Code did not show a sign-in link in time. Check that it is installed and up to date on the server, then try again.')
      flow.timer = setTimeout(() => { void this.#end(flow) }, this.#options.lifetimeMs ?? 15 * 60_000)
      flow.timer.unref()
      return { id: flow.id, url }
    } catch (error: unknown) {
      await this.#end(flow)
      throw error
    }
  }

  /**
   * Type the pasted code into the CLI and wait for the token it prints.
   * @returns the token; the flow is over.
   * @throws SignInError when the flow is unknown, the code is malformed, or Anthropic did not accept it.
   */
  async complete(owner: string, id: string, pasted: string): Promise<string> {
    const flow = this.#flows.get(id)
    if (flow === undefined || flow.owner !== owner) throw new SignInError('unknown_flow', 'This sign-in is no longer running. Start sign-in again.')
    if (flow.codeSent) throw new SignInError('failed', 'A code was already sent for this sign-in. Start sign-in again.')
    const code = cleanCode(pasted)
    if (code === null) throw new SignInError('bad_code', "Paste the whole code shown on Anthropic's page after signing in.")
    if (flow.exited || flow.child.stdin === null || flow.child.stdin === undefined) {
      await this.#end(flow)
      throw new SignInError('unknown_flow', 'This sign-in is no longer running. Start sign-in again.')
    }
    flow.codeSent = true
    try {
      const before = flow.output.length
      // A long chunk is taken as a paste, Enter included (it would become a new line, not a submit): send the code,
      // give the CLI a moment to take it in, then press Enter on its own.
      flow.child.stdin.write(code)
      await new Promise(resolve => setTimeout(resolve, this.#options.enterDelayMs ?? 500))
      flow.child.stdin.write('\r')
      // The CLI either prints the token, or shows its own error and waits ("Press Enter to retry") without exiting.
      const result = await this.#until(flow, () => {
        const token = findToken(flow.output)
        if (token !== null) return { token }
        const problem = findCliError(flow.output.slice(before))
        return problem === null ? null : { problem }
      }, this.#options.completeTimeoutMs ?? 60_000)
      if (result !== null && 'token' in result) return result.token
      this.#options.log?.(`agents-api: Claude sign-in failed; the CLI's last output: ${redactedTail(flow.output)}`)
      if (result !== null) throw new SignInError('rejected', `Claude Code: ${result.problem}`)
      const output = stripVTControlCharacters(flow.output)
      throw flow.exited && /invalid|expired|denied|rejected|error/iu.test(output)
        ? new SignInError('rejected', 'Anthropic did not accept that code. Start sign-in again and paste the whole code it shows.')
        : new SignInError(flow.exited ? 'failed' : 'timeout', flow.exited ? 'Claude Code stopped before it printed a token. Start sign-in again.' : 'Claude Code did not finish the sign-in after the code was entered. Start sign-in again.')
    } finally {
      await this.#end(flow)
    }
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

  #exitMessage(flow: Flow): string {
    const text = stripVTControlCharacters(flow.output)
    if (/not found|ENOENT|No such file/iu.test(text) || flow.output === '') return 'Claude Code is not installed on this server (or the helper that gives it a terminal is missing). Ask the administrator to install it, then try again.'
    return 'Claude Code stopped before it showed a sign-in link. Check the server, then try again.'
  }

  /** Resolve with `read()`'s value once it is not null, or null when the process ended or the time ran out. */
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
    if (!flow.exited) flow.child.kill('SIGKILL')
    await rm(flow.home, { recursive: true, force: true }).catch(() => undefined)
  }
}
