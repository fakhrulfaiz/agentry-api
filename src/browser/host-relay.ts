/**
 * The live view of a chat's page in the desktop app's own browser, in the shape the live-view hub expects of a sandbox's
 * relay (`BrowserLiveHub`, `RelayProcess`): `frame` and `idle` lines out, the person's input in. So a chat on "This computer"
 * gets the same viewing, take-over, idle hand-back and waiting agent as a sandbox chat. The app serves one picture at
 * `GET <address>/view/<chat>` and takes input at `POST <address>/input/<chat>` (the desktop shell's `browser-mcp.mjs`).
 */
import { Readable } from 'node:stream'
import type { RelayProcess } from '../sandbox/browser-live.ts'

export interface HostRelayOptions {
  /** The app's browser address (`AGENTRY_BROWSER_URL`, ending in `/mcp`) and token. */
  url: string
  token: string
  /** The chat whose page it is. */
  chat: string
  /** Time between pictures while only watching, and just after the person's own input. */
  watchMs?: number
  activeMs?: number
  fetch?: typeof fetch
}

/** How long after the person's last input the pictures come faster. */
const ACTIVE_FOR_MS = 3_000

class HostRelay extends Readable implements RelayProcess {
  readonly exited: Promise<number | null>
  private finish!: (code: number | null) => void
  private timer: NodeJS.Timeout | undefined
  private stopped = false
  private looking = false
  private activeUntil = 0
  private sending: Promise<unknown> = Promise.resolve()
  private readonly base: string
  private readonly get: typeof fetch

  constructor(private readonly options: HostRelayOptions) {
    super({ read() { /* lines are pushed as they come */ } })
    this.exited = new Promise((resolve) => { this.finish = resolve })
    this.base = options.url.replace(/\/mcp\/?$/u, '')
    this.get = options.fetch ?? fetch
    void this.look()
  }

  ready(): Promise<number> { return Promise.resolve(0) }

  private request(kind: 'view' | 'input', init: RequestInit = {}): Promise<Response> {
    return this.get(`${this.base}/${kind}/${encodeURIComponent(this.options.chat)}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${this.options.token}` }, signal: AbortSignal.timeout(10_000) })
  }

  private async look(): Promise<void> {
    if (this.stopped || this.looking) return
    this.looking = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    try {
      const res = await this.request('view')
      const line = res.status === 200 ? { ...await res.json() as object, type: 'frame', ts: Date.now() } : { type: 'idle', reason: 'not_started' }
      if (!this.stopped) this.push(`${JSON.stringify(line)}\n`)
    } catch { /* the app is busy: look again */ }
    this.looking = false
    if (this.stopped) return
    this.timer = setTimeout(() => { void this.look() }, Date.now() < this.activeUntil ? this.options.activeMs ?? 150 : this.options.watchMs ?? 700)
    this.timer.unref?.()
  }

  /** The hub's command lines: `input` with commands, and `control` (off) which gives the page its own size back. */
  write(chunk: string): boolean {
    for (const line of chunk.split('\n')) {
      if (line === '') continue
      let message: { type?: string; commands?: unknown[]; resized?: boolean }
      try { message = JSON.parse(line) as typeof message } catch { continue }
      const commands = message.type === 'input' ? message.commands : message.type === 'control' && message.resized === true ? [{ method: 'Emulation.clearDeviceMetricsOverride', params: {} }] : undefined
      if (commands === undefined) continue
      this.activeUntil = Date.now() + ACTIVE_FOR_MS
      // In order: a mouse press must reach the page before its release.
      this.sending = this.sending.then(() => this.request('input', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commands }) })).then(res => res.body?.cancel()).then(() => this.look()).catch(() => { /* the page was closed */ })
    }
    return true
  }

  end(): void { void this.kill() }

  kill(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true
      if (this.timer !== undefined) clearTimeout(this.timer)
      this.push(null)
      this.finish(0)
    }
    return Promise.resolve()
  }
}

/** Starts watching one chat's page. */
export function startHostRelay(options: HostRelayOptions): RelayProcess {
  return new HostRelay(options)
}

/** The app's browser address and token, when this API was started by the desktop app. */
export function appBrowser(env: Record<string, string | undefined> = process.env): { url: string; token: string } | undefined {
  const url = env['AGENTRY_BROWSER_URL']
  const token = env['AGENTRY_BROWSER_TOKEN']
  return url === undefined || url === '' || token === undefined || token === '' ? undefined : { url: url.replace(/\/$/u, ''), token }
}
