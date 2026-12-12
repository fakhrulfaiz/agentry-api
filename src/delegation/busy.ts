/**
 * Whether a chat has a turn or delegated work that a refresh of its live agent would lose: DSH delivers a result only to
 * the same parent object, so a new agent never hears the answer of work the old one handed over. A live chat is
 * refreshed (for a changed bot, sign-in, ...) at its next message only when this says no.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import type { Store } from '../store/store.ts'
import type { OpenDelegations } from './open.ts'

export interface BusyDeps {
  open: Pick<OpenDelegations, 'isOpen'>
  /** Whether the session's agent is working (a result that wakes it sets this at once). */
  settling?: ((sessionId: string) => boolean) | undefined
  store: Pick<Store, 'externalRuns'>
}

/**
 * @returns whether the chat's agent is working, has delegated work open, or has a coding run still `running` in its log.
 */
export async function hasOpenWork(deps: BusyDeps, owner: OwnerId, sessionId: string): Promise<boolean> {
  if (deps.open.isOpen(sessionId) || deps.settling?.(sessionId) === true) return true
  return (await deps.store.externalRuns.list(owner, sessionId)).some(run => run.status === 'running')
}
