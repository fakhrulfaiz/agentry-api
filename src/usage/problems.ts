/**
 * Problems for the Inbox and Overview: failed turns, stalled sessions, long-waiting requests, failed scheduled runs
 * and spending limits. Detection hooks run where the API already sees the event (a turn's end, the schedule
 * resolver, the approval bridge); `sweep` adds the two time-based checks. A repeat of an open problem updates it, and
 * a later success or event closes it.
 */

import type { OwnerId } from '../auth/authenticator.ts'
import { textFromContent } from '../input.ts'
import type { Store } from '../store/store.ts'
import type { OAISessionItem, OAITurn, SessionStatus } from '../types.ts'
import { learningTrouble } from './learning-trouble.ts'
import type { ProblemInput, ProblemKind, ProblemMatch, ProblemRow } from './types.ts'

/** Actions the web can offer on a problem. */
export type ProblemAction = 'retry' | 'open' | 'stop' | 'run_now' | 'change_limit' | 'dismiss'

/** Who a session belongs to and what to call it in a title. */
export interface SessionInfo {
  owner: OwnerId
  agentId: string | null
  botId: string | null
  /** The bot's or the agent's name. */
  name: string
  metadata: Record<string, string>
}

export interface ProblemsDeps {
  store: () => Store
  /** Milliseconds; tests replace it. */
  now?: () => number
  /** Minutes a running session may go without an event before it is `stalled` (default 10). */
  stallMinutes?: number
  /** Hours an approval, sign-in or secret request may wait before `waiting_long` (default 2). */
  waitingHours?: number
  /** The live status of a session, or `undefined` when it is not live here. */
  liveStatus: (sessionId: string) => SessionStatus | undefined
  /** How many approvals/requests the session has open now. */
  pendingCount: (sessionId: string) => number
  /** The name of a scheduled task. */
  taskTitle?: (taskId: string) => Promise<string | undefined>
  /** A problem was raised or refreshed (the Notifier tells the owner once per problem). */
  raised?: (row: ProblemRow, actions: readonly ProblemAction[]) => void
  /** A scheduled run finished well (the Notifier tells owners who asked for it). */
  scheduleDone?: (info: SessionInfo, done: { sessionId: string; taskId: string; turnId: string; taskTitle: string | undefined; result: string }) => void
  /** A turn that nobody scheduled finished well. `seconds`: how long it took. */
  answered?: (info: SessionInfo, done: { sessionId: string; turnId: string; seconds: number; result: string }) => void
  warn: (message: string) => void
}

/** A single failed try can be a short break of the connection. */
const LEARNING_FAILURES = 3

const SECOND_LINE = /\r?\n[\s\S]*$/u

/** One short plain sentence from an error message: first line, no trailing full stop, at most 200 characters. */
function plainError(message: string | undefined): string {
  const text = (message ?? '').replace(SECOND_LINE, '').trim().replace(/\.$/u, '')
  return text === '' ? 'the model or a tool returned an error' : text.length > 200 ? `${text.slice(0, 197)}...` : text
}

/** The text of the user messages a turn started with. */
function userText(items: readonly OAISessionItem[], turnId: string): string {
  return items
    .filter(item => item.type === 'message' && item.role === 'user' && item.source !== 'schedule' && item.turn_id === turnId)
    .map(item => textFromContent((item as { content: unknown }).content).trim())
    .filter(text => text !== '')
    .join('\n\n')
}

export class ProblemsService {
  readonly #deps: ProblemsDeps
  /** Last event time (ms) of each session with a running turn. */
  readonly #lastEvent = new Map<string, number>()
  /** Sessions with an open `stalled` problem raised by this process. */
  readonly #stalled = new Set<string>()
  /** When each session first showed an open request (ms). */
  readonly #waitingSince = new Map<string, number>()
  readonly #waitingRaised = new Set<string>()
  readonly #pending = new Set<Promise<unknown>>()

  constructor(deps: ProblemsDeps) {
    this.#deps = deps
  }

  /** @returns the current time in unix seconds. */
  now(): number {
    return Math.floor((this.#deps.now?.() ?? Date.now()) / 1000)
  }

  /** Resolves when every background write started by a hook has finished (tests await it). */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending])
  }

  /** Run a hook's work in the background; a failure is logged, never thrown into the event path. */
  #background(work: Promise<unknown>): void {
    const tracked = work.catch((error: unknown) => { this.#deps.warn(`agents-api: problems: ${error instanceof Error ? error.message : String(error)}`) })
    this.#pending.add(tracked)
    void tracked.finally(() => { this.#pending.delete(tracked) })
  }

  /** @returns the owner, agent, bot and display name of a session, or `undefined` when it has no index row. */
  async describe(sessionId: string): Promise<SessionInfo | undefined> {
    const store = this.#deps.store()
    const row = await store.sessions.get(sessionId, 'any')
    if (row === undefined) return undefined
    const metadata = row.body?.metadata ?? {}
    const botId = metadata['bot_id'] ?? null
    const bot = botId === null ? undefined : await store.bots.get(row.ownerId, botId)
    return { owner: row.ownerId, agentId: row.agentId, botId, name: bot?.name ?? row.body?.agent.name ?? 'Agent', metadata }
  }

  /** Create or refresh the open problem for (kind, key). */
  async raise(owner: OwnerId, input: ProblemInput): Promise<ProblemRow> {
    const row = await this.#deps.store().problems.upsertOpen(owner, input, this.now())
    try { this.#deps.raised?.(row, this.actions(row)) } catch (error: unknown) { this.#deps.warn(`agents-api: problems: ${error instanceof Error ? error.message : String(error)}`) }
    return row
  }

  /** Close the matching open problems. */
  resolve(owner: OwnerId, match: ProblemMatch): Promise<number> {
    return this.#deps.store().problems.resolve(owner, match, this.now())
  }

  list(owner: OwnerId, state: 'open' | 'all'): Promise<ProblemRow[]> {
    return this.#deps.store().problems.list(owner, state)
  }

  get(owner: OwnerId, id: string): Promise<ProblemRow | undefined> {
    return this.#deps.store().problems.get(owner, id)
  }

  dismiss(owner: OwnerId, id: string): Promise<ProblemRow | undefined> {
    return this.#deps.store().problems.dismiss(owner, id, this.now())
  }

  /** @returns the actions the web offers on `row`. */
  actions(row: ProblemRow): ProblemAction[] {
    switch (row.kind) {
      case 'turn_failed': return [...(row.data?.retry_text === undefined || row.botId !== null ? [] : ['retry' as const]), 'open', 'dismiss']
      case 'stalled': return ['open', 'stop', 'dismiss']
      case 'waiting_long':
      case 'learning_failed': return ['open', 'dismiss']
      case 'schedule_failed': return [...(row.taskId === null ? [] : ['run_now' as const]), 'open', 'dismiss']
      case 'limit_reached':
      case 'limit_warning': return ['change_limit', 'dismiss']
    }
  }

  /** @returns the wire object of a problem. `state` is an addition for `state=all` lists. */
  wire(row: ProblemRow): Record<string, unknown> {
    return {
      id: row.id,
      object: 'agent.problem',
      kind: row.kind,
      state: row.dismissedAt !== null ? 'dismissed' : row.resolvedAt !== null ? 'resolved' : 'open',
      created_at: row.createdAt,
      title: row.title,
      detail: row.detail,
      session_id: row.sessionId,
      agent_id: row.agentId,
      bot_id: row.botId,
      task_id: row.taskId,
      actions: this.actions(row),
    }
  }

  /** Note an event of a session: it is alive, and a stall it had is over. */
  touch(sessionId: string): void {
    this.#lastEvent.set(sessionId, this.#deps.now?.() ?? Date.now())
    if (!this.#stalled.delete(sessionId)) return
    this.#background(this.describe(sessionId).then(async (info) => {
      if (info !== undefined) await this.resolve(info.owner, { kinds: ['stalled'], sessionId })
    }))
  }

  /**
   * A turn ended. Failed: raise `turn_failed` (or `schedule_failed` for a scheduled run). Completed: close the
   * session's open failures and stalls. Cancelled: only the stall closes.
   * @param sessionId - session.
   * @param turn - the finished turn.
   * @param items - the session's items (for the retry text and the scheduled prompt).
   */
  turnEnded(sessionId: string, turn: OAITurn, items: readonly OAISessionItem[]): void {
    this.#lastEvent.delete(sessionId)
    this.#stalled.delete(sessionId)
    this.#background(this.#handleTurnEnd(sessionId, turn, items))
  }

  async #handleTurnEnd(sessionId: string, turn: OAITurn, items: readonly OAISessionItem[]): Promise<void> {
    const info = await this.describe(sessionId)
    if (info === undefined) return
    const scheduled = items.find(item => item.type === 'message' && item.role === 'user' && item.source === 'schedule' && item.turn_id === turn.id)
    const taskId = scheduled?.type === 'message' ? scheduled.schedule_id : undefined
    if (turn.status === 'cancelled') {
      await this.resolve(info.owner, { kinds: ['stalled'], sessionId })
      return
    }
    if (turn.status === 'completed') {
      await this.resolve(info.owner, { kinds: ['turn_failed', 'stalled'], sessionId })
      const result = () => items
        .filter(item => item.type === 'message' && item.role === 'assistant' && item.turn_id === turn.id)
        .map(item => textFromContent((item as { content: unknown }).content).trim())
        .filter(text => text !== '').at(-1) ?? ''
      if (scheduled === undefined) this.#deps.answered?.(info, { sessionId, turnId: turn.id, seconds: Math.max(0, (turn.completed_at ?? turn.created_at) - turn.created_at), result: result() })
      if (scheduled !== undefined) {
        await this.resolve(info.owner, { kinds: ['schedule_failed'], sessionId })
        if (taskId !== undefined) await this.resolve(info.owner, { kinds: ['schedule_failed'], taskId })
        if (taskId !== undefined && this.#deps.scheduleDone !== undefined) {
          const taskTitle = await this.#deps.taskTitle?.(taskId).catch(() => undefined)
          this.#deps.scheduleDone(info, { sessionId, taskId, turnId: turn.id, taskTitle, result: result() })
        }
      }
      return
    }
    if (turn.status !== 'failed') return
    const why = plainError(turn.error?.message)
    const detail = turn.error === null || turn.error === undefined ? '' : `${turn.error.code}: ${turn.error.message}`
    const base = { sessionId, agentId: info.agentId, botId: info.botId, detail }
    if (scheduled !== undefined) {
      const task = taskId === undefined ? undefined : await this.#deps.taskTitle?.(taskId).catch(() => undefined)
      await this.raise(info.owner, { ...base, kind: 'schedule_failed', key: taskId ?? sessionId, taskId: taskId ?? null, title: `${task ?? `${info.name}'s scheduled run`} failed: ${why}` })
      return
    }
    const retry = userText(items, turn.id)
    await this.raise(info.owner, { ...base, kind: 'turn_failed', key: sessionId, title: `${info.name}'s turn failed: ${why}`, ...(retry === '' ? {} : { data: { retry_text: retry } }) })
  }

  /** A scheduled delivery to the session was refused (the environment is down, the session cannot resume). */
  scheduleRefused(sessionId: string, error: unknown): void {
    this.#background((async () => {
      const info = await this.describe(sessionId)
      if (info === undefined) return
      const message = error instanceof Error ? error.message : String(error)
      await this.raise(info.owner, {
        kind: 'schedule_failed', key: sessionId, sessionId, agentId: info.agentId, botId: info.botId, detail: message,
        title: `${info.name}'s scheduled run failed: ${plainError(message)}`,
      })
    })())
  }

  /**
   * An agent looked back at a chat to learn from it. Several failures in a row are a problem, a success ends it.
   * One that the person put away stays away until learning worked again.
   */
  learningReviewed(owner: OwnerId, agentId: string): void {
    this.#background((async () => {
      const store = this.#deps.store()
      const trouble = await learningTrouble(store.learningLedger, owner, agentId)
      if (trouble === null) return void await this.resolve(owner, { kinds: ['learning_failed'], key: agentId })
      if (trouble.failures < LEARNING_FAILURES) return
      const told = (await this.list(owner, 'all')).some(row => row.kind === 'learning_failed' && row.key === agentId && row.dismissedAt !== null && row.createdAt >= trouble.since)
      if (told) return
      const agent = await store.agents.get(owner, agentId)
      const bot = await store.bots.get(owner, agentId)
      await this.raise(owner, {
        kind: 'learning_failed', key: agentId, agentId, botId: bot?.id ?? null, detail: trouble.reason,
        title: `${bot?.name ?? agent?.name ?? 'An agent'} cannot learn from its chats: ${String(trouble.failures)} tries in a row failed`,
      })
    })())
  }

  /** The session's open requests changed: start or stop the long-wait clock. */
  noteWaiting(sessionId: string, count: number): void {
    if (count > 0) {
      if (!this.#waitingSince.has(sessionId)) this.#waitingSince.set(sessionId, this.#deps.now?.() ?? Date.now())
      return
    }
    this.#clearWaiting(sessionId)
  }

  #clearWaiting(sessionId: string): void {
    this.#waitingSince.delete(sessionId)
    if (!this.#waitingRaised.delete(sessionId)) return
    this.#background(this.describe(sessionId).then(async (info) => {
      if (info !== undefined) await this.resolve(info.owner, { kinds: ['waiting_long'], sessionId })
    }))
  }

  /** The time-based checks: stalled sessions and requests that waited too long. Run about once a minute. */
  async sweep(): Promise<void> {
    const now = this.#deps.now?.() ?? Date.now()
    const stallMs = (this.#deps.stallMinutes ?? 10) * 60_000
    const waitMs = (this.#deps.waitingHours ?? 2) * 3_600_000
    for (const [sessionId, at] of [...this.#lastEvent]) {
      const status = this.#deps.liveStatus(sessionId)
      if (status !== 'in_progress') {
        if (status === undefined || status === 'idle') this.#lastEvent.delete(sessionId)
        continue
      }
      if (now - at < stallMs || this.#stalled.has(sessionId)) continue
      const info = await this.describe(sessionId)
      if (info === undefined) continue
      const minutes = Math.floor((now - at) / 60_000)
      await this.raise(info.owner, {
        kind: 'stalled', key: sessionId, sessionId, agentId: info.agentId, botId: info.botId, detail: `No event for ${String(minutes)} minutes.`,
        title: `${info.name} has been working with no progress for ${String(minutes)} minutes`,
      })
      this.#stalled.add(sessionId)
    }
    for (const [sessionId, since] of [...this.#waitingSince]) {
      if (this.#deps.pendingCount(sessionId) === 0) {
        this.#clearWaiting(sessionId)
        continue
      }
      if (now - since < waitMs || this.#waitingRaised.has(sessionId)) continue
      const info = await this.describe(sessionId)
      if (info === undefined) continue
      const hours = Math.max(1, Math.floor((now - since) / 3_600_000))
      await this.raise(info.owner, {
        kind: 'waiting_long', key: sessionId, sessionId, agentId: info.agentId, botId: info.botId, detail: 'A request is still waiting for your answer.',
        title: `${info.name} has been waiting for you for ${String(hours)} hours`,
      })
      this.#waitingRaised.add(sessionId)
    }
    await this.#expireLimits()
    await this.#pruneIfDue(now)
  }

  /** Close limit problems whose period (the last part of the key) is over. */
  async #expireLimits(): Promise<void> {
    const store = this.#deps.store()
    const nowSec = this.now()
    const day = new Date(nowSec * 1000).toISOString().slice(0, 10)
    const current = [day, day.slice(0, 7)]
    for (const row of await store.problems.openOfKind(['limit_reached', 'limit_warning'])) {
      if (!current.some(period => row.key.endsWith(`:${period}`))) await store.problems.resolve(row.owner, { key: row.key, kinds: [row.kind] }, nowSec)
    }
  }

  #prunedAt = 0

  /** Once an hour: drop closed problems older than 90 days. */
  async #pruneIfDue(nowMs: number): Promise<void> {
    if (nowMs - this.#prunedAt < 3_600_000) return
    this.#prunedAt = nowMs
    await this.#deps.store().problems.prune(Math.floor(nowMs / 1000) - 90 * 86_400)
  }
}

export type { ProblemKind }
