/**
 * Terminals on "This computer": a shell the person opens in the environment's folder (their own shell, as them, like
 * the terminal of an editor). Same behaviour as the sandbox hub (`src/sandbox/terminals.ts`): output kept in a bounded
 * buffer so a reload sees the screen, read over SSE, input and resize through the API, closing ends the process. The
 * PTY comes from `node-pty` (shipped with DSH, with prebuilds for Windows, macOS and Linux); it is injected so tests run
 * with a fake and so a missing module answers 503 instead of failing the chat.
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, win32 } from 'node:path'
import { TerminalError, type TerminalEvent } from '../sandbox/terminals.ts'
import { hostProcessEnv } from './host-env.ts'

const BUFFER_BYTES = 256 * 1024
const MAX_PER_OWNER = 4
const IDLE_MS = 30 * 60 * 1000
const MAX_INPUT = 64 * 1024

/** The part of a pseudo-terminal this hub uses (node-pty's `IPty`). */
export interface HostPty {
  readonly pid: number
  onData(listener: (data: string) => void): unknown
  onExit(listener: (event: { exitCode: number }) => void): unknown
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

export type PtySpawn = (file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }) => HostPty

const MODULE = 'node-pty'

/** The shell to start: PowerShell on Windows, else the person's shell. */
export function hostShell(platform: NodeJS.Platform, source: Record<string, string | undefined>): { file: string; args: string[] } {
  // The full path: a PATH without System32 (a shell started with a trimmed environment) must not hide it.
  if (platform === 'win32') return { file: win32.join(source['SystemRoot'] ?? source['windir'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo'] }
  return { file: source['SHELL'] ?? (platform === 'darwin' ? '/bin/zsh' : '/bin/bash'), args: ['-l'] }
}

/**
 * Loads `node-pty`: from the API's own modules, else next to the DSH host that loaded this plugin (its entry's folders).
 * @throws TerminalError 503 when it cannot be loaded.
 */
export async function loadNodePty(entry: string | undefined = process.argv[1]): Promise<PtySpawn> {
  const failure = (why: string): TerminalError => new TerminalError(`terminals are not available on this computer (${why})`, 503, 'terminal_unavailable')
  const attempts: Array<() => Promise<{ spawn: PtySpawn }>> = [
    // A variable keeps the type checker and bundlers from resolving it here: it is a runtime peer of the DSH host.
    async () => await import(MODULE) as unknown as { spawn: PtySpawn },
    async () => createRequire(entry === undefined ? import.meta.url : `${dirname(entry)}/`)(MODULE) as { spawn: PtySpawn },
  ]
  let last = 'node-pty was not found'
  for (const attempt of attempts) {
    try {
      const loaded = await attempt()
      if (typeof loaded.spawn === 'function') return loaded.spawn.bind(loaded) as PtySpawn
    } catch (error: unknown) {
      last = error instanceof Error ? error.message.split('\n')[0]! : String(error)
    }
  }
  throw failure(last)
}

interface Terminal {
  id: string
  owner: string
  environmentId: string
  pty: HostPty
  chunks: Uint8Array[]
  size: number
  readers: Set<(event: TerminalEvent) => void>
  exit: number | undefined
  idleSince: number | undefined
}

const clamp = (n: unknown, fallback: number, max: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(2, Math.floor(n))) : fallback

export interface HostTerminalDeps {
  platform?: NodeJS.Platform
  source?: Record<string, string | undefined>
  /** Loads the PTY factory on first use. */
  pty?: () => Promise<PtySpawn>
}

export class HostTerminalHub {
  readonly #terminals = new Map<string, Terminal>()
  readonly #timer: NodeJS.Timeout
  readonly #deps: HostTerminalDeps
  #spawn: Promise<PtySpawn> | undefined

  constructor(deps: HostTerminalDeps = {}) {
    this.#deps = deps
    this.#timer = setInterval(() => this.#reap(), 60_000)
    this.#timer.unref()
  }

  #find(owner: string, environmentId: string, id: string): Terminal {
    const t = this.#terminals.get(id)
    if (!t || t.owner !== owner || t.environmentId !== environmentId) throw new TerminalError('terminal not found', 404, 'terminal_not_found')
    return t
  }

  /** Starts a shell for `owner` in `cwd`, the environment's folder. */
  async open(owner: string, environmentId: string, opts: { cwd: string; cols?: unknown; rows?: unknown }): Promise<string> {
    if ([...this.#terminals.values()].filter(t => t.owner === owner && t.exit === undefined).length >= MAX_PER_OWNER) {
      throw new TerminalError(`at most ${String(MAX_PER_OWNER)} terminals can be open; close one first`, 429, 'too_many_terminals')
    }
    const platform = this.#deps.platform ?? process.platform
    const source = this.#deps.source ?? process.env
    this.#spawn ??= (this.#deps.pty ?? (() => loadNodePty()))()
    let spawn: PtySpawn
    try {
      spawn = await this.#spawn
    } catch (error: unknown) {
      this.#spawn = undefined
      throw error
    }
    const shell = hostShell(platform, { ...source, ...(source['AGENTRY_HOST_SHELL'] === undefined ? {} : { SHELL: source['AGENTRY_HOST_SHELL'] }) })
    let pty: HostPty
    try {
      pty = spawn(shell.file, shell.args, { name: 'xterm-256color', cols: clamp(opts.cols, 80, 500), rows: clamp(opts.rows, 24, 200), cwd: opts.cwd, env: hostProcessEnv(platform, source, { TERM: 'xterm-256color' }) })
    } catch (error: unknown) {
      throw new TerminalError(`could not start a terminal: ${error instanceof Error ? error.message : String(error)}`, 502, 'terminal_unavailable')
    }
    const terminal: Terminal = { id: `term_${randomBytes(12).toString('hex')}`, owner, environmentId, pty, chunks: [], size: 0, readers: new Set(), exit: undefined, idleSince: Date.now() }
    this.#terminals.set(terminal.id, terminal)
    pty.onData((data) => { this.#push(terminal, new TextEncoder().encode(data)) })
    pty.onExit((event) => { this.#finish(terminal, event.exitCode) })
    return terminal.id
  }

  #push(terminal: Terminal, data: Uint8Array): void {
    terminal.chunks.push(data)
    terminal.size += data.byteLength
    while (terminal.size > BUFFER_BYTES && terminal.chunks.length > 1) terminal.size -= terminal.chunks.shift()!.byteLength
    for (const reader of terminal.readers) reader({ kind: 'output', data })
  }

  #finish(terminal: Terminal, code: number): void {
    if (terminal.exit !== undefined) return
    terminal.exit = code
    for (const reader of terminal.readers) reader({ kind: 'exit', code })
  }

  attach(owner: string, environmentId: string, id: string, onEvent: (event: TerminalEvent) => void): () => void {
    const t = this.#find(owner, environmentId, id)
    for (const chunk of t.chunks) onEvent({ kind: 'output', data: chunk })
    if (t.exit !== undefined) onEvent({ kind: 'exit', code: t.exit })
    t.readers.add(onEvent)
    t.idleSince = undefined
    return () => {
      t.readers.delete(onEvent)
      if (t.readers.size === 0) t.idleSince = Date.now()
    }
  }

  async input(owner: string, environmentId: string, id: string, data: unknown): Promise<void> {
    const t = this.#find(owner, environmentId, id)
    if (typeof data !== 'string' || data === '') throw new TerminalError('data must be a non-empty string', 400, 'bad_request')
    if (new TextEncoder().encode(data).byteLength > MAX_INPUT) throw new TerminalError('input is too large', 413, 'input_too_large')
    if (t.exit !== undefined) throw new TerminalError('the terminal has ended', 409, 'terminal_closed')
    t.pty.write(data)
  }

  async resize(owner: string, environmentId: string, id: string, cols: unknown, rows: unknown): Promise<void> {
    const t = this.#find(owner, environmentId, id)
    if (t.exit !== undefined) return
    t.pty.resize(clamp(cols, 80, 500), clamp(rows, 24, 200))
  }

  close(owner: string, environmentId: string, id: string): void {
    this.#dispose(this.#find(owner, environmentId, id))
  }

  /** Closes every terminal of an environment (it was deleted). */
  closeEnvironment(environmentId: string): void {
    for (const t of [...this.#terminals.values()]) if (t.environmentId === environmentId) this.#dispose(t)
  }

  /** How many shells are alive (for tests and diagnostics). */
  get open_(): number {
    return [...this.#terminals.values()].filter(t => t.exit === undefined).length
  }

  #dispose(t: Terminal): void {
    if (t.exit === undefined) {
      try { t.pty.kill() } catch { /* already gone */ }
    }
    this.#finish(t, t.exit ?? 0)
    this.#terminals.delete(t.id)
  }

  #reap(): void {
    const now = Date.now()
    for (const t of [...this.#terminals.values()]) {
      if ((t.idleSince !== undefined && now - t.idleSince > IDLE_MS) || (t.exit !== undefined && t.readers.size === 0 && now - (t.idleSince ?? now) > 60_000)) this.#dispose(t)
    }
  }

  stop(): void {
    clearInterval(this.#timer)
    for (const t of [...this.#terminals.values()]) this.#dispose(t)
  }
}
