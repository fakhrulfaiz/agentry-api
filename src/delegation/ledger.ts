/**
 * What this chat has delegated so far, for `delegations`, `continue` and `stop`. In memory, per session setup: after an
 * API restart the chat starts a new ledger (the runs themselves are kept elsewhere).
 */
import type { StartedDelegation, StartRequest, TargetKind } from './targets.ts'

export type DelegationState = 'running' | 'done' | 'failed' | 'stopped'

export interface LedgerEntry {
  id: string
  label: string
  kind: TargetKind
  state: DelegationState
  /** Follow up on this delegation; absent when it cannot be continued. */
  continueWith?: ((request: StartRequest) => Promise<StartedDelegation>) | undefined
  /** End the work; absent when it cannot be stopped. */
  stop?: (() => Promise<void>) | undefined
}

/** Told when a delegation that has a result starts running and when it ends, so a turn can wait for it. */
export interface LedgerHooks { opened?(id: string): void; closed?(id: string): void }

export class DelegationLedger {
  readonly #entries = new Map<string, LedgerEntry>()
  readonly #hooks: LedgerHooks

  constructor(hooks: LedgerHooks = {}) {
    this.#hooks = hooks
  }

  /**
   * Record a delegation as running and follow its result.
   * @param entry - the delegation.
   * @param result - settles when the work ends; its `stopReason` decides done, stopped or failed.
   */
  add(entry: Omit<LedgerEntry, 'state'>, result?: Promise<unknown>): void {
    const row: LedgerEntry = { ...entry, state: 'running' }
    this.#entries.set(entry.id, row)
    if (result !== undefined) this.#hooks.opened?.(entry.id)
    void result?.then(
      (value) => {
        this.#hooks.closed?.(entry.id)
        const reason = (value as { stopReason?: unknown } | undefined)?.stopReason
        row.state = reason === 'aborted' ? 'stopped' : reason === undefined || reason === 'completed' ? 'done' : 'failed'
      },
      () => { this.#hooks.closed?.(entry.id); row.state = 'failed' },
    )
  }

  /** The work was given another task (a follow-up to a child that had finished). */
  reopen(id: string): void {
    const row = this.#entries.get(id)
    if (row !== undefined) row.state = 'running'
  }

  /** A follow-up to an entry whose earlier work ended: it runs again until `result` settles. */
  follow(id: string, result: Promise<unknown>): void {
    const row = this.#entries.get(id)
    if (row === undefined) return
    row.state = 'running'
    this.#hooks.opened?.(id)
    void result.then(
      (value) => {
        this.#hooks.closed?.(id)
        const reason = (value as { stopReason?: unknown } | undefined)?.stopReason
        row.state = reason === 'aborted' ? 'stopped' : reason === undefined || reason === 'completed' ? 'done' : 'failed'
      },
      () => { this.#hooks.closed?.(id); row.state = 'failed' },
    )
  }

  get(id: string): LedgerEntry | undefined {
    return this.#entries.get(id)
  }

  rows(): LedgerEntry[] {
    return [...this.#entries.values()]
  }
}
