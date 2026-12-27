/**
 * Bots and saved agents that work on a task for another chat and have a brain of their own (Claude Code). Such a child is
 * no chat of the store, so the brain asks here where it works and who it is. Kept while the chat that asked is loaded.
 */
import type { OwnerId } from '../auth/authenticator.ts'

export interface BrainChild { owner: OwnerId; /** The chat that asked; the child works in its place. */ parent: string; agentId: string }

/** A child may ask before the one who started it knows its id. */
const WAIT_MS = 5_000

export class BrainChildren {
  readonly #known = new Map<string, BrainChild>()
  readonly #waiting = new Map<string, Set<() => void>>()

  add(childId: string, child: BrainChild): void {
    this.#known.set(childId, child)
    for (const done of this.#waiting.get(childId) ?? []) done()
  }

  forget(parent: string): void {
    for (const [id, child] of this.#known) if (child.parent === parent) this.#known.delete(id)
  }

  async get(childId: string, waitMs = WAIT_MS): Promise<BrainChild | undefined> {
    if (!this.#known.has(childId)) {
      const waiting = this.#waiting.get(childId) ?? new Set()
      this.#waiting.set(childId, waiting)
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); waiting.delete(done); if (waiting.size === 0) this.#waiting.delete(childId); resolve() }
        const timer = setTimeout(done, waitMs)
        waiting.add(done)
      })
    }
    return this.#known.get(childId)
  }
}
