/**
 * Restart recovery: bring sessions that were running at shutdown back, or mark
 * them `interrupted`.
 */

import { errorMessage } from './http.ts'
import type { SessionIndexRow, Store } from './store/store.ts'

/** Recorded on a running session that was created before migration 0002 and so has no stored setup. */
export const NO_STORED_CONFIG = 'session predates stored configuration'

/** Recovery cannot run because a Host capability it needs is missing. */
export class RecoveryUnavailableError extends Error {
  /** @param reason - what is missing. */
  constructor(reason: string) {
    super(`session recovery unavailable: ${reason}`)
    this.name = 'RecoveryUnavailableError'
  }
}

/** The Host's agent registry does not have the shape `recoveryUnavailable` probes; DSH changed and this plugin needs updating. */
export class RecoveryProbeError extends Error {
  /** @param detail - what was not found. */
  constructor(detail: string) {
    super(`cannot probe the agent registry: ${detail}`)
    this.name = 'RecoveryProbeError'
  }
}

/**
 * Check, without calling `resume`, that the Host can resume sessions. The agent
 * registry keeps the loop's factory in a field named `factory` that is `undefined`
 * until the agent loop plugin registers it; DSH exposes no public accessor.
 * @param agents - `ctx.agents`.
 * @param sessionPersistence - `ctx.sessionPersistence`.
 * @returns an error naming the missing capability, or `undefined` when both exist.
 * @throws RecoveryProbeError when `agents` has no `factory` field at all (not merely unset).
 */
export function recoveryUnavailable(agents: unknown, sessionPersistence: unknown): RecoveryUnavailableError | undefined {
  if (typeof agents !== 'object' || agents === null || !('factory' in agents)) {
    throw new RecoveryProbeError('ctx.agents has no `factory` field')
  }
  if ((agents as { factory?: unknown }).factory === undefined) return new RecoveryUnavailableError('no agent factory is registered yet')
  if (sessionPersistence === undefined) return new RecoveryUnavailableError('session persistence is not available')
  return undefined
}

/** What a bot is told when a restart cut its turn off; the web's Continue button sends the same words. */
export const CONTINUE_AFTER_RESTART = 'The server restarted while you were working, so your last step may not have finished. Check what is already done, then carry on where you left off. Do not repeat anything that already took effect.'

/** A chat idle longer than this is not picked up again by itself. */
export const AUTO_CONTINUE_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** A finished turn, as far as the continue rule needs. */
export interface TurnOutline { error?: { code?: string } | null }

/**
 * Whether a bot's chat carries on by itself after a restart. Only a turn the restart
 * cut off (`interrupted`, never one the user stopped) qualifies, once per restart
 * and not when the turn before it was cut off too (a crash loop), and not for a
 * chat that had been idle for a day.
 * @param input.row - the session row as it was before the resume.
 * @param input.turns - the chat's turns, oldest first, after the resume.
 * @param input.now - current time in ms.
 * @returns true when the bot should be told to continue.
 */
export function shouldAutoContinue(input: { row: SessionIndexRow; turns: readonly TurnOutline[]; now: number }): boolean {
  const { row, turns, now } = input
  if (row.body?.metadata['bot_id'] === undefined) return false
  if (now - row.updatedAt.getTime() > AUTO_CONTINUE_MAX_AGE_MS) return false
  const cut = (turn: TurnOutline | undefined): boolean => turn?.error?.code === 'interrupted'
  return cut(turns.at(-1)) && !cut(turns.at(-2))
}

/** Dependencies of `recoverSessions`. */
export interface RecoveryDeps {
  store: Store
  /**
   * Rebuild the agent of one session from its stored setup and Session log.
   * @param row - session index row with a stored setup.
   * @throws when the session cannot be resumed.
   */
  resume(row: SessionIndexRow): Promise<void>
  /**
   * Turns of a session just resumed, to decide whether it continues by itself.
   * @param id - session id.
   */
  turnsOf?(id: string): readonly TurnOutline[]
  /**
   * Tell a resumed session to carry on. A rejection is logged by the caller and ignored here.
   * @param row - the session row.
   */
  continueSession?(row: SessionIndexRow): Promise<void>
  /** Clock, for tests. */
  now?(): number
}

/** Outcome of `recoverSessions`. */
export interface RecoveryResult {
  /** Ids resumed; their status is unchanged. */
  resumed: string[]
  /** Ids marked `interrupted`, with the reason stored as `lastError`. */
  interrupted: Array<{ id: string; reason: string }>
  /** Ids a bot was told to carry on in; a subset of `resumed`. */
  continued: string[]
}

/**
 * Resume every `in_progress` or `requires_action` session, or mark it
 * `interrupted` with the reason in `lastError`. A rejected `resume` is the only
 * thing that interrupts a session with a stored setup; `resume` itself writes
 * the status the session resumes in.
 * @param deps - store and the resume operation.
 * @returns which sessions were resumed and which were interrupted.
 */
export async function recoverSessions(deps: RecoveryDeps): Promise<RecoveryResult> {
  const result: RecoveryResult = { resumed: [], interrupted: [], continued: [] }
  for (const row of await deps.store.sessions.listResumable()) {
    let reason: string
    if (row.body === null) {
      reason = NO_STORED_CONFIG
    } else {
      try {
        await deps.resume(row)
        result.resumed.push(row.id)
        await maybeContinue(deps, row, result)
        continue
      } catch (error: unknown) {
        reason = errorMessage(error)
      }
    }
    await deps.store.sessions.update(row.id, 'any', { status: 'interrupted', lastError: reason })
    result.interrupted.push({ id: row.id, reason })
  }
  return result
}

async function maybeContinue(deps: RecoveryDeps, row: SessionIndexRow, result: RecoveryResult): Promise<void> {
  if (deps.turnsOf === undefined || deps.continueSession === undefined) return
  if (!shouldAutoContinue({ row, turns: deps.turnsOf(row.id), now: (deps.now ?? Date.now)() })) return
  try {
    await deps.continueSession(row)
    result.continued.push(row.id)
  } catch {
    // The chat stays as it is; the Continue button is still there.
  }
}
