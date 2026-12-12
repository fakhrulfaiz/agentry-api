/**
 * Which chats have delegated work still running. A bot turn or a kanban card must not settle at the first idle while
 * work it delegated is still going: the answer arrives after that idle. Keyed by the root chat's id; a helper's own
 * delegations count for the chat it belongs to.
 */
export class OpenDelegations {
  readonly #open = new Map<string, Set<string>>()
  readonly #idle = new Map<string, Set<() => void>>()

  /** A delegation started (or went on). Idempotent per id. */
  opened(rootSessionId: string, id: string): void {
    let ids = this.#open.get(rootSessionId)
    if (ids === undefined) this.#open.set(rootSessionId, ids = new Set())
    ids.add(id)
  }

  /** A delegation ended. When it was the last, everyone waiting with `onIdle` is called once. */
  closed(rootSessionId: string, id: string): void {
    const ids = this.#open.get(rootSessionId)
    if (ids === undefined || !ids.delete(id) || ids.size > 0) return
    this.#open.delete(rootSessionId)
    const waiting = this.#idle.get(rootSessionId)
    this.#idle.delete(rootSessionId)
    for (const done of waiting ?? []) done()
  }

  /** @returns whether the chat has delegated work still running. */
  isOpen(rootSessionId: string): boolean {
    return (this.#open.get(rootSessionId)?.size ?? 0) > 0
  }

  /**
   * Call `done` once, when the last open delegation of the chat closes.
   * @returns a function that cancels the wait.
   */
  onIdle(rootSessionId: string, done: () => void): () => void {
    let waiting = this.#idle.get(rootSessionId)
    if (waiting === undefined) this.#idle.set(rootSessionId, waiting = new Set())
    waiting.add(done)
    return () => { this.#idle.get(rootSessionId)?.delete(done) }
  }
}
