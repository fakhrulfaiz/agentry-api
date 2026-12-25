/**
 * On Linux the person and a bot share one mouse and keyboard, and some windows take input only when they are in front.
 * Before such a step this waits until the person has not touched them for a second; it gives up after ten. GNOME says when
 * the last input was (`org.gnome.Mutter.IdleMonitor`); on other desktops nothing says it, and the step goes on. On Windows
 * and macOS DSH's own input gap does this.
 */
import { execFile } from 'node:child_process'

const CALM_MS = 1_000
const MOST_MS = 10_000
const AGAIN_MS = 150
const ABOUT_MS = 60

export const PERSON_BUSY_REASON = 'The person is using the mouse and keyboard right now, and this needs a window in front. Nothing was done. Wait a little and try again, or act on an element without delivery_mode "foreground".'

/** Milliseconds since the last key, click or movement, a bot's own included; `undefined` when the desktop does not say. */
export function gnomeIdle(): Promise<number | undefined> {
  return new Promise((resolve) => {
    execFile('gdbus', ['call', '--session', '--timeout', '2', '-d', 'org.gnome.Mutter.IdleMonitor', '-o', '/org/gnome/Mutter/IdleMonitor/Core', '-m', 'org.gnome.Mutter.IdleMonitor.GetIdletime'], { timeout: 3_000 }, (error, stdout) => {
      const ms = /^\(uint64 (\d+),\)/u.exec(stdout)?.[1]
      resolve(error !== null || ms === undefined ? undefined : Number(ms))
    })
  })
}

/** Whether a call asks for a window in front, in its own arguments or in a step of a batch. */
export const wantsFront = (args: unknown): boolean => /"delivery_mode"\s*:\s*"foreground"/u.test(typeof args === 'string' ? args : JSON.stringify(args ?? null))

export class PersonQuiet {
  /** When the last input of a bot was over. */
  #own = -Infinity
  readonly #idle: () => Promise<number | undefined>
  readonly #now: () => number
  readonly #wait: (ms: number) => Promise<void>

  constructor(options: { idle?: () => Promise<number | undefined>; now?: () => number; wait?: (ms: number) => Promise<void> } = {}) {
    this.#idle = options.idle ?? (process.platform === 'linux' ? gnomeIdle : async () => undefined)
    this.#now = options.now ?? Date.now
    this.#wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  }

  /** @returns why the step may not be done, or `undefined` once the person is quiet. */
  async before(args: unknown, signal?: AbortSignal): Promise<string | undefined> {
    if (!wantsFront(args)) return undefined
    for (const from = this.#now(); signal?.aborted !== true;) {
      const since = await this.#idle()
      if (since === undefined || since >= CALM_MS || this.#now() - since <= this.#own + ABOUT_MS) return undefined
      if (this.#now() - from >= MOST_MS) return PERSON_BUSY_REASON
      await this.#wait(AGAIN_MS)
    }
    return undefined
  }

  /** A step with a window in front is over: its input was not the person's. */
  after(args: unknown): void {
    if (wantsFront(args)) this.#own = this.#now()
  }
}

/** The one of this computer. */
export const personQuiet = new PersonQuiet()
