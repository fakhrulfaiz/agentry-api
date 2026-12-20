/**
 * The live view of a chat's browser on the desktop app's own browser: the app serves one picture of the bot's page at
 * `GET <address>/view/<key>` (see the desktop shell's `browser-mcp.mjs`); this polls it and hands the pictures to the
 * chat's Browser tab as the same `frame` events a sandbox browser gives. View only: taking control is not offered.
 */
import type { LiveEvent } from '../sandbox/browser-live.ts'

export interface HostLiveOptions {
  /** The app's browser address (`AGENTRY_BROWSER_URL`, ending in `/mcp`) and token. */
  url: string
  token: string
  /** The page sets to look for, first match wins: the bot's id, then the chat's. */
  keys: string[]
  intervalMs?: number
  send(event: LiveEvent): void
  fetch?: typeof fetch
}

/** Starts polling; returns the function that stops it. */
export function startHostLive(options: HostLiveOptions): () => void {
  const get = options.fetch ?? fetch
  const base = options.url.replace(/\/mcp\/?$/, '/view')
  let stopped = false
  let last = ''
  let idle = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = async (): Promise<void> => {
    for (const key of options.keys) {
      try {
        const res = await get(`${base}/${encodeURIComponent(key)}`, { headers: { authorization: `Bearer ${options.token}` } })
        if (res.status !== 200) continue
        const frame = await res.json() as { data: string; url: string; title: string; width?: number; height?: number }
        idle = false
        if (frame.data !== last) {
          last = frame.data
          options.send({ kind: 'frame', data: frame.data, url: frame.url, title: frame.title, ts: Date.now(), ...(frame.width === undefined ? {} : { width: frame.width }), ...(frame.height === undefined ? {} : { height: frame.height }) })
        }
        break
      } catch { /* the app is busy or gone: try again */ }
    }
    if (last === '' && !idle) { idle = true; options.send({ kind: 'idle', reason: 'not_started' }) }
    if (!stopped) timer = setTimeout(() => { void tick() }, options.intervalMs ?? 1000)
  }
  void tick()
  return () => { stopped = true; if (timer !== undefined) clearTimeout(timer) }
}
