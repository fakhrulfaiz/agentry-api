/**
 * Cards given straight to a coding tool (Claude Code, Codex): the task text, which earlier run a card continues, and
 * how a finished run moves the card. Pure functions over cards; the dispatcher does the starting and the saving. No bot
 * modules: the tool runs through the generic coding runner.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import type { ChangedFile, ExternalRun } from '../coding/runs.ts'
import { FAILURE_LIMIT, KanbanError, type KanbanCard, type KanbanRun } from './card.ts'
import { moveCard } from './machine.ts'

/** How a coding run ended, as a card needs to know it. */
export interface CodingCardResult {
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  /** The tool's final answer (empty when it has none). */
  answer: string
  /** `limit` and `signed_out` block the card at once; `timeout` and the rest count as an ordinary failure. */
  failure?: string
  /** The readable reason when the run did not complete. */
  reason?: string
  changes: ChangedFile[]
}

/** What the gateway lends the dispatcher to run coding cards. */
export interface CodingCardDeps {
  /** @returns whether the sandbox is running a coding run, and its name; `undefined` when the sandbox is gone. */
  busy(owner: OwnerId, environmentId: string): Promise<{ busy: boolean; name: string } | undefined>
  /**
   * Start the tool in the card's chat (the one of `continueRunId` when given and still there, else a new one). `task` may
   * be only a follow-up; `wholeTask` is the whole card, for when the tool's session is gone and it starts over.
   * @throws a `DirectError` (`sandbox_busy`, `not_signed_in`, `coding_tool_unavailable`, ...) or `SandboxBusyError`.
   */
  start(owner: OwnerId, card: KanbanCard, task: string, continueRunId: string | undefined, wholeTask?: string): Promise<{ sessionId: string; runId: string; result: Promise<CodingCardResult> }>
  /** Stop a run the owner no longer wants (the card left In progress, was deleted, or got another tool or sandbox); does not wait for it to close. */
  stop(owner: OwnerId, sessionId: string, runId: string): Promise<void>
  /** How a run ended, read from the store (after a restart); `undefined` when it is unknown. */
  resultOf(owner: OwnerId, sessionId: string, runId: string): Promise<CodingCardResult | undefined>
}

/** At most this many characters of a run's answer are kept on the card. */
const SUMMARY_LIMIT = 8_000

/**
 * @returns the run of a card that must be stopped now that the card is `after` (`undefined` when it is gone): the card was
 * In progress with a recorded coding run, and it left In progress or got another tool or sandbox.
 */
export function runToStop(before: KanbanCard, after: KanbanCard | undefined): { sessionId: string; runId: string } | undefined {
  if (before.status !== 'running' || (before.coding ?? null) === null) return undefined
  const run = before.runs.at(-1)
  if (run?.outcome !== 'running' || !run.session_id || !run.external_run_id) return undefined
  return keepsRun(before, after) ? undefined : { sessionId: run.session_id, runId: run.external_run_id }
}

/** Whether `after` is still In progress with the tool and sandbox `before` had. */
export function keepsRun(before: KanbanCard, after: KanbanCard | undefined): boolean {
  return after !== undefined && after.status === 'running' && after.coding != null && before.coding != null
    && after.coding.tool === before.coding.tool && after.coding.environment_id === before.coding.environment_id
}

/** @returns the earlier run a coding card continues: its last run in the tool's session, unless the tool or sandbox changed since. */
export function continuedRun(card: KanbanCard): KanbanRun | undefined {
  const coding = card.coding ?? null
  if (coding === null) return undefined
  const last = [...card.runs].reverse().find(run => run.external_run_id !== undefined)
  if (last?.coding === undefined) return undefined
  return last.coding.tool === coding.tool && last.coding.environment_id === coding.environment_id ? last : undefined
}

/**
 * The words the tool is given. A fresh start gets the whole card; a continuation gets only what the owner wrote since
 * the earlier run began.
 * @param parents - the card's parents (finished ones carry the summary they delivered).
 * @param continuing - whether the tool resumes its earlier session.
 */
export function codingTask(card: KanbanCard, parents: readonly KanbanCard[], continuing: boolean): string {
  const said = card.comments.filter(comment => comment.author === 'user')
  if (continuing) {
    const since = continuedRun(card)?.started_at ?? 0
    const fresh = said.filter(comment => comment.created_at > since)
    if (fresh.length === 0) return `Carry on with "${card.title}" where you stopped.`
    return [`The owner looked at "${card.title}" and asks for more:`, ...fresh.map(comment => `- ${comment.text}`)].join('\n')
  }
  const lines = [card.title, '', card.body.trim() === '' ? '(no details)' : card.body.trim()]
  const delivered = parents.filter(parent => parent.runs.at(-1)?.summary)
  if (delivered.length > 0) {
    lines.push('', 'Finished parent cards:')
    for (const parent of delivered) lines.push(`- ${parent.title}: ${parent.runs.at(-1)!.summary!}`)
  }
  if (said.length > 0) {
    lines.push('', 'Comments from the owner:')
    for (const comment of said) lines.push(`- ${comment.text}`)
  }
  return lines.join('\n')
}

/** @returns how a stored run ended. */
export function resultFromRun(run: ExternalRun): CodingCardResult {
  const lastMessage = [...(run.steps ?? [])].reverse().find(step => step.kind === 'message')?.text
  return {
    status: run.status === 'running' ? 'interrupted' : run.status,
    answer: run.answer ?? lastMessage ?? '',
    ...(run.failure === undefined ? {} : { failure: run.failure }),
    ...(run.error === undefined ? {} : { reason: run.error }),
    changes: run.changes ?? [],
  }
}

/** `card` with the run `runId` changed. */
function patchRun(card: KanbanCard, runId: string, patch: Partial<KanbanRun>): KanbanCard {
  return { ...card, runs: card.runs.map(run => (run.id === runId ? { ...run, ...patch } : run)) }
}

/**
 * Move a card whose coding run ended. Only a card still waiting on this run changes: one the owner moved, edited into
 * another state or deleted meanwhile keeps what the owner did.
 * - an answer: Review, with the answer as the summary and the changed files; never Done;
 * - a plan limit or a missing sign-in: Blocked with the reason; Stopped: Blocked, "Stopped";
 * - any other failure, also an interrupted run (the API restarted): Ready again, Blocked after three in a row.
 * @returns the cards that changed (the card first).
 */
export function settleCoding(cards: readonly KanbanCard[], card: KanbanCard, runId: string, result: CodingCardResult, now: number): KanbanCard[] {
  const run = card.runs.find(entry => entry.id === runId)
  if (card.status !== 'running' || run?.outcome !== 'running') return []
  const patch = { changes: result.changes, ...(result.failure === undefined ? {} : { failure: result.failure as NonNullable<KanbanRun['failure']> }) }
  const finish = (changed: KanbanCard[]): KanbanCard[] => [{ ...patchRun(changed[0]!, runId, patch), waiting_for: null }, ...changed.slice(1)]
  if (result.status === 'completed') {
    const answer = result.answer.length > SUMMARY_LIMIT ? `${result.answer.slice(0, SUMMARY_LIMIT)}...` : result.answer
    const changed = moveCard(cards, card, 'review', { now })
    return finish([patchRun(changed[0]!, runId, { summary: answer === '' ? null : answer }), ...changed.slice(1)])
  }
  const reason = result.reason ?? 'The coding tool failed.'
  if (result.status === 'cancelled') return finish(moveCard(cards, card, 'blocked', { reason: 'Stopped', now }))
  if (result.status === 'failed' && (result.failure === 'limit' || result.failure === 'signed_out')) return finish(moveCard(cards, card, 'blocked', { reason, now }))
  // Cut off by a restart: it counts like a failure, so a run that takes the API down every time ends up blocked.
  if (result.status === 'interrupted') return finish([failedRun(cards, card, runId, 'The API restarted while it ran.', now)])
  return finish([failedRun(cards, card, runId, reason, now)])
}

/** `card` moved to Ready, or to To do when a parent is open again (it then waits for the parent). */
export function readyOrWait(cards: readonly KanbanCard[], card: KanbanCard, now: number): KanbanCard[] {
  try {
    return moveCard(cards, card, 'ready', { now })
  } catch (error: unknown) {
    if (!(error instanceof KanbanError) || error.code !== 'parent_not_done') throw error
    return moveCard(cards, card, 'todo', { now })
  }
}

/** A failed run: back to Ready (To do while a parent is open), or Blocked once the limit is reached. */
export function failedRun(cards: readonly KanbanCard[], card: KanbanCard, runId: string, reason: string, now: number): KanbanCard {
  const failures = card.failures + 1
  const blocked = failures >= FAILURE_LIMIT
  const waits = cards.some(parent => card.parents.includes(parent.id) && parent.status !== 'done' && parent.status !== 'archived')
  return {
    ...card,
    status: blocked ? 'blocked' : waits ? 'todo' : 'ready',
    failures,
    blocked_reason: blocked ? `failed ${String(failures)} times: ${reason}` : null,
    runs: card.runs.map(run => (run.id === runId ? { ...run, outcome: 'failed' as const, ended_at: now, summary: reason } : run)),
    waiting_for: null,
    revision: card.revision + 1,
    updated_at: now,
  }
}
