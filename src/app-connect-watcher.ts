/**
 * Watches an app connection the user was asked to finish (the Connect card from `apps_connect`) and, when it turns
 * active, puts one short message into the chat so the assistant carries on without the user typing "done".
 * Memory only: an API restart drops the watchers, and the user can then just say they are done.
 */

/** Start of the message the watcher posts; the web app shows such a message as a small note, not a user bubble. */
export const CONNECTED_PREFIX = 'App connected: '

export interface ConnectWatcherOptions {
  /** How often the status is read. */
  intervalMs?: number
  /** How long to wait before giving up. */
  timeoutMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface WatchRequest {
  sessionId: string
  /** Toolkit slug, lowercase. */
  app: string
  /** Whether the app is connected now; `undefined` when the status could not be read (try again). */
  read(): Promise<{ active: boolean; label?: string } | undefined>
  /**
   * Post the message into the chat.
   * @returns false when the chat is gone (the watcher stops).
   */
  deliver(text: string): Promise<boolean>
}

/** One watcher per (chat, app). */
export class ConnectWatcher {
  readonly #watching = new Map<string, unknown>()
  readonly #interval: number
  readonly #timeout: number
  readonly #set: (fn: () => void, ms: number) => unknown
  readonly #clear: (handle: unknown) => void

  constructor(options: ConnectWatcherOptions = {}) {
    this.#interval = options.intervalMs ?? 3_000
    this.#timeout = options.timeoutMs ?? 10 * 60_000
    this.#set = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref())
    this.#clear = options.clearTimer ?? (handle => { clearTimeout(handle as NodeJS.Timeout) })
  }

  /** Number of active watchers. */
  get size(): number {
    return this.#watching.size
  }

  /**
   * Start watching; a second call for the same chat and app replaces nothing.
   * @returns false when this chat and app are already watched.
   */
  watch(request: WatchRequest): boolean {
    const id = `${request.sessionId}\0${request.app}`
    if (this.#watching.has(id)) return false
    const startedAt = Date.now()
    const tick = async (): Promise<void> => {
      let state: Awaited<ReturnType<WatchRequest['read']>>
      try {
        state = await request.read()
      } catch {
        state = undefined
      }
      if (!this.#watching.has(id)) return
      if (state?.active === true) {
        this.#watching.delete(id)
        const label = state.label ? ` (${state.label})` : ''
        await request.deliver(`${CONNECTED_PREFIX}${request.app}${label}. Continue where you left off.`).catch(() => false)
        return
      }
      if (Date.now() - startedAt >= this.#timeout) {
        this.#watching.delete(id)
        return
      }
      this.#watching.set(id, this.#set(() => { void tick() }, this.#interval))
    }
    this.#watching.set(id, this.#set(() => { void tick() }, this.#interval))
    return true
  }

  /** Stop every watcher of one chat (it was deleted). */
  stop(sessionId: string): void {
    for (const [id, handle] of this.#watching) {
      if (!id.startsWith(`${sessionId}\0`)) continue
      this.#clear(handle)
      this.#watching.delete(id)
    }
  }

  /** Stop everything. */
  stopAll(): void {
    for (const handle of this.#watching.values()) this.#clear(handle)
    this.#watching.clear()
  }
}
