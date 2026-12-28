/**
 * Items, turns, and wire events of a session, derived from its DSH Session log.
 *
 * Every call reads the log and folds it through `WireProjector`. A live session
 * is read from memory (`sessionQuery.readSession`). A stored one, when the
 * persistence seam is given, is read directly by id (`readColdSessionLog`):
 * `readSession` would first list every stored session's header to find it,
 * which made each history read cost ~0.6 s with ~180 sessions on disk.
 * Concurrent reads of one session share a single read (opening a chat asks for
 * items, turns and skills at once). Nothing is cached after a read settles, so
 * a read always reflects the log.
 */

import { SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { readColdSessionLog, SessionQueryError, type SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import { paginate, type ListQuery } from '../http.ts'
import type { OAIListResponse, OAISubagent, OAITurn } from '../types.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { toolResultImageRefs } from '../files/tool-images.ts'
import { foldChild } from './child-projector.ts'
import { deliverablesFromEvents, type DeliverableEntry } from './deliverables.ts'
import { appsFromEvents, type ShownApp } from './apps.ts'
import { liveEvents } from './rewind.ts'
import { compareFramePositions, foldSession, framePosition, type FramePosition, type ProjectionBase, type ReplayFrame, type StoredSessionItem, type WireProjector } from './projector.ts'

/** A subagent rebuilt from its own Session log. */
export interface LoggedSubagent {
  resource: OAISubagent
  turns: OAITurn[]
  items: StoredSessionItem[]
}

/** Reads a session's history from the Session log. */
export interface SessionHistory {
  /**
   * Saved items in log order (oldest first unless `q.order` is `desc`).
   * @param base - session configuration.
   * @param q - limit, `after`, and order.
   * @returns one page of items.
   */
  items(base: ProjectionBase, q: ListQuery): Promise<OAIListResponse<StoredSessionItem>>
  /**
   * Turns in log order, newest first unless `q.order` is `asc`. Ordering follows the log, not second-resolution timestamps.
   * @param base - session configuration.
   * @param q - limit, `after`, and order.
   * @returns one page of turns.
   */
  turns(base: ProjectionBase, q: ListQuery): Promise<OAIListResponse<OAITurn>>
  /**
   * @param base - session configuration.
   * @param turnId - turn id.
   * @returns the turn, or `undefined` when the log has no such turn.
   */
  turn(base: ProjectionBase, turnId: string): Promise<OAITurn | undefined>
  /**
   * @param base - session configuration.
   * @param after - last frame the caller has (a frame `id`, or a position for an item frame); `0` returns every frame.
   * @returns frames after it, in order.
   */
  wireEvents(base: ProjectionBase, after: number | FramePosition): Promise<ReplayFrame[]>
  /**
   * Fold the whole log into a fresh projector that the caller owns, for example to seed a live session.
   * @param base - session configuration.
   * @returns a projector positioned after the last logged event.
   */
  fold(base: ProjectionBase): Promise<WireProjector>
  /**
   * @param sessionId - session id.
   * @returns files declared with `present`, oldest first; empty when the log is missing.
   */
  deliverables(sessionId: string): Promise<DeliverableEntry[]>
  /**
   * @param sessionId - session id.
   * @returns the latest version of each `show_app` app; empty when the log is missing.
   */
  apps(sessionId: string): Promise<ShownApp[]>
  /**
   * @param sessionId - session id (a subagent's Host session id works too).
   * @returns the image references in its tool results, oldest first; empty when the log is missing.
   */
  toolImages(sessionId: string): Promise<ImageAttachmentRef[]>
  /**
   * @param sessionId - session id.
   * @returns the working directory in the session header, or `undefined` when the log is missing.
   */
  workspace(sessionId: string): Promise<string | undefined>
  /**
   * Ids of the session's direct children whose header says `origin: subagent`, oldest first.
   * @param parentId - Agents API session id.
   * @returns child ids; empty when the log is missing or lineage tracing is unavailable.
   */
  subagentIds(parentId: string): Promise<string[]>
  /**
   * The session's subagents rebuilt from their logs (only the child's own
   * events, not a fork's inherited prefix), through the projection the live
   * registry uses.
   * @param parentId - Agents API session id.
   * @param agentId - the parent's agent id, shown on child turns.
   * @param childId - only this child, when given.
   * @returns the children, oldest first.
   */
  subagents(parentId: string, agentId: string, childId?: string): Promise<LoggedSubagent[]>
  /**
   * @param sessionId - session id.
   * @returns the raw Session log, oldest first; empty when the log is missing.
   */
  events(sessionId: string): Promise<readonly SessionEvent[]>
}

/** Direct access to stored logs, so a stored session is read by id without listing every session. */
export interface StoredLogAccess {
  /**
   * The mounted persistence service (`ctx.sessionPersistence`), looked up at read time: reading the
   * service while the plugin applies held up the store's startup. `undefined` falls back to `readSession`.
   */
  persistence: () => SessionPersistence | undefined
  /** Whether the session is live in this process (`ctx.sessions.get(id) !== undefined`); live ones are read from memory. */
  isLive: (sessionId: string) => boolean
}

/** What `read` returns: the session's header and events, or `undefined` when it has no readable log. */
type LogRead = { session: SessionHeader, inheritedEventCount: number, events: readonly SessionEvent[] } | undefined

/**
 * @param sessionQuery - session-query service; `readSession` (and `traceSession` for subagents) are used.
 * @param stored - direct stored-log access; without it every read goes through `readSession`.
 * @returns the history reader.
 */
export function createSessionHistory(
  sessionQuery: Pick<SessionQueryEngine, 'readSession'> & Partial<Pick<SessionQueryEngine, 'traceSession'>>,
  stored?: StoredLogAccess,
): SessionHistory {
  /**
   * A session that has not logged an event yet may have no readable log; that
   * is an empty history, not an error.
   */
  async function readOnce(sessionId: string): Promise<LogRead> {
    const persistence = stored?.persistence()
    // Only a persistence with the handle seam (`open`) can be read directly; any other is read through `readSession`.
    if (stored !== undefined && typeof persistence?.open === 'function' && !stored.isLive(sessionId)) {
      try {
        const log = await readColdSessionLog(persistence, SessionId(sessionId))
        return { session: log.header, inheritedEventCount: log.inheritedEventCount, events: log.events }
      } catch (error: unknown) {
        // Not stored and not live (it may have gone live, unflushed, since the check): no history.
        if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError' && !stored.isLive(sessionId)) return undefined
        // Anything else (a handle conflict, a backend error): the direct read is only a shortcut, so
        // fall back to `readSession`, which also validates the log and maps errors as before.
      }
    }
    try {
      return await sessionQuery.readSession(SessionId(sessionId))
    } catch (error: unknown) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
      throw error
    }
  }

  /** Reads in flight, by session id: callers that ask while one runs share it. */
  const inflight = new Map<string, Promise<LogRead>>()
  function read(sessionId: string): Promise<LogRead> {
    let pending = inflight.get(sessionId)
    if (pending === undefined) {
      pending = readOnce(sessionId).finally(() => inflight.delete(sessionId))
      inflight.set(sessionId, pending)
    }
    return pending
  }

  /** Direct subagent children of a session, from one lineage trace. */
  async function children(parentId: string) {
    if (sessionQuery.traceSession === undefined) return []
    try {
      const trace = await sessionQuery.traceSession(SessionId(parentId))
      return trace.descendants
        .map(node => node.session)
        .filter(record => record.header.origin === 'subagent' && record.header.parentSession === parentId)
    } catch (error: unknown) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return []
      throw error
    }
  }

  const fold = async (base: ProjectionBase): Promise<WireProjector> =>
    foldSession(base, (await read(base.sessionId))?.events ?? [])

  return {
    fold,
    async items(base, q) {
      return paginate((await fold(base)).items, { ...q, order: q.order ?? 'asc' })
    },
    async turns(base, q) {
      return paginate((await fold(base)).turns, q)
    },
    async turn(base, turnId) {
      return (await fold(base)).turns.find(turn => turn.id === turnId)
    },
    async wireEvents(base, after) {
      const last = typeof after === 'number' ? { id: after, sub: 0 } : after
      return (await fold(base)).frames.filter(frame => compareFramePositions(framePosition(frame), last) > 0)
    },
    async deliverables(sessionId) {
      return deliverablesFromEvents(liveEvents((await read(sessionId))?.events ?? []))
    },
    async apps(sessionId) {
      const events = (await read(sessionId))?.events ?? []
      const live = appsFromEvents(liveEvents(events))
      const kept = new Set(live.map(app => app.app_id))
      return [...live, ...appsFromEvents(events).filter(app => !kept.has(app.app_id)).map(app => ({ ...app, taken_back: true as const }))]
    },
    async toolImages(sessionId) {
      const refs: ImageAttachmentRef[] = []
      for (const event of (await read(sessionId))?.events ?? []) {
        if (event.type !== 'tool/result') continue
        refs.push(...toolResultImageRefs((event.data as { message?: { content?: unknown } }).message?.content))
      }
      return refs
    },
    async subagentIds(parentId) {
      return (await children(parentId)).map(record => String(record.header.id))
    },
    async subagents(parentId, agentId, childId) {
      const records = (await children(parentId)).filter(record => childId === undefined || record.header.id === childId)
      const rebuilt: LoggedSubagent[] = []
      for (const record of records) {
        const id = String(record.header.id)
        const log = await read(id)
        const own = log === undefined ? [] : log.events.slice(log.inheritedEventCount)
        const projector = foldChild(parentId, id, agentId, own)
        const createdAt = Math.floor(record.header.createdAt / 1000)
        rebuilt.push({
          resource: {
            id,
            object: 'agent.session.subagent',
            session_id: id,
            parent_session_id: parentId,
            status: record.live ? 'active' : 'closed',
            created_at: createdAt,
            ...(record.live ? {} : { closed_at: projector.lastAt ?? createdAt }),
            model: projector.model ?? null,
          },
          turns: projector.turns,
          items: projector.items,
        })
      }
      return rebuilt
    },
    async events(sessionId) {
      return (await read(sessionId))?.events ?? []
    },
    async workspace(sessionId) {
      const cwd = (await read(sessionId))?.session.cwd
      return cwd === undefined ? undefined : String(cwd)
    },
  }
}
