import type { OwnerId } from '../auth/authenticator.ts'
import type { LearningLedgerCollection } from '../store/store.ts'

/** Learning that fails now: how many tries in a row, since when, and why the last one did. */
export interface LearningTrouble {
  failures: number
  /** Unix seconds of the first and the last failure of the row. */
  since: number
  last: number
  reason: string
}

/** A longer row of failures counts as this many. */
const LOOKED_AT = 100

/** @returns null when the last try worked, or when there was none. */
export async function learningTrouble(ledger: Pick<LearningLedgerCollection, 'listAudit'>, owner: OwnerId, agentId: string): Promise<LearningTrouble | null> {
  const rows = await ledger.listAudit(owner, agentId, 'review-decision', LOOKED_AT)
  const works = rows.findIndex(row => (row.detail as { outcome?: unknown } | null)?.outcome !== 'failed')
  const failed = works < 0 ? rows : rows.slice(0, works)
  const [last] = failed
  if (last === undefined) return null
  const { reason } = (last.detail as { decision?: { reason?: unknown } }).decision ?? {}
  return { failures: failed.length, since: failed.at(-1)!.at, last: last.at, reason: typeof reason === 'string' ? inWords(reason) : '' }
}

/** Without the names of the parts it came through. */
const inWords = (reason: string): string => reason.replace(/^(?:self-learning: )?(?:review fork failed: )?(?:self-learning: )?/u, '')
