/** Runs kanban writes one at a time per owner, so a revision check and its write cannot interleave. */
export class OwnerLock {
  readonly #chains = new Map<string, Promise<unknown>>()

  /** Runs `work` after this owner's earlier work, whether that succeeded or not. */
  run<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#chains.get(owner) ?? Promise.resolve()).then(work, work)
    this.#chains.set(owner, run.catch(() => undefined))
    return run
  }
}

/** The one lock shared by the routes, the dispatcher and the card tools (one API process). */
export const kanbanLock = new OwnerLock()
