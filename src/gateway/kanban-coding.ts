/**
 * What the kanban dispatcher needs to run a card with a coding tool: the sandbox's state, the run in the card's chat
 * (through `startDirect`, so locks, sign-in, skills, usage and Stop are those of `@`), and how a run ended.
 * No bot modules: a coding card is not a bot's.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import { startDirect, stopDirect, untilDirectEnds, type DirectDeps } from '../coding/direct.ts'
import { reservationOf } from '../coding/run.ts'
import { resultFromRun, type CodingCardDeps, type CodingCardResult } from '../kanban/coding.ts'
import type { KanbanCard } from '../kanban/card.ts'
import type { Store } from '../store/store.ts'

/** The earlier chat or run of a card cannot be continued; the dispatcher starts over with the whole card. */
export class ContinueLost extends Error {
  override name = 'ContinueLost'
  readonly code = 'continue_lost'
}

export interface KanbanCodingInput {
  store: () => Store
  direct: DirectDeps
  /** A new chat in the sandbox, tagged with the card; @returns its id. */
  createChat(owner: OwnerId, card: KanbanCard): Promise<string>
  discardChat(owner: OwnerId, sessionId: string): Promise<void>
}

export function kanbanCodingDeps(input: KanbanCodingInput): CodingCardDeps {
  const resultOf = async (owner: OwnerId, sessionId: string, runId: string): Promise<CodingCardResult | undefined> => {
    const run = (await input.store().externalRuns.list(owner, sessionId)).find(entry => entry.id === runId)
    return run === undefined ? undefined : resultFromRun(run)
  }
  return {
    async busy(owner, environmentId) {
      const record = await input.store().environments.get(owner, environmentId)
      if (record === undefined || record.provider !== 'sandbox') return undefined
      const name = record.provider_metadata['name']?.trim() || 'the sandbox'
      const sandboxId = record.provider_metadata['sandbox_id']
      // Still being made: not gone, so the card waits for it.
      if (sandboxId === undefined) return record.status === 'failed' ? undefined : { busy: true, name }
      return { busy: reservationOf(sandboxId) !== undefined, name }
    },
    async start(owner, card, task, continueRunId, wholeTask) {
      const coding = card.coding
      if (coding === null) throw new Error(`card "${card.id}" has no coding tool`)
      let sessionId: string | undefined
      if (continueRunId !== undefined) {
        const earlier = card.runs.find(run => run.external_run_id === continueRunId)
        const chat = earlier?.session_id ?? ''
        const known = chat === '' ? undefined : await input.store().externalRuns.list(owner, chat)
        const kept = known?.find(run => run.id === continueRunId)
        if (kept === undefined) throw new ContinueLost('The earlier run of this card is gone.')
        // A run that failed before the tool began a session (signed out, no network) has nothing to continue.
        if (kept.transcript_id === undefined) throw new ContinueLost('The earlier run of this card kept no session.')
        sessionId = chat
      }
      const fresh = sessionId === undefined
      sessionId ??= await input.createChat(owner, card)
      try {
        const run = await startDirect(input.direct, { owner, sessionId, to: coding.tool, task, newSession: fresh, continueRunId, ...(wholeTask === undefined ? {} : { freshTask: wholeTask }) })
        const chat = sessionId
        return {
          sessionId: chat,
          runId: run.id,
          result: untilDirectEnds(run.id).then(async () => await resultOf(owner, chat, run.id) ?? { status: 'failed' as const, answer: '', reason: 'The run was not recorded.', changes: [] }),
        }
      } catch (error: unknown) {
        // A chat made for this start has nothing in it yet.
        if (fresh) await input.discardChat(owner, sessionId).catch(() => undefined)
        throw error
      }
    },
    async stop(_owner, sessionId, runId) { stopDirect(input.direct, sessionId, runId) },
    resultOf,
  }
}
