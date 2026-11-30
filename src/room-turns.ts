/**
 * Runs a room's bot turns. A room is serialized: one bot works at a time, and
 * lines that arrive while it works stay queued for the next turn. Every reply,
 * activity line and approval card is written to the durable room transcript.
 */

import { createHash } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import { updateBotProfile } from './bot-records.ts'
import { textFromContent } from './input.ts'
import { drainRoomQueue } from './room-queue.ts'
import {
  appendRoomMessage,
  getRoom,
  handoffRoom as setRoomHandoff,
  listRoomMessages,
  respondersFor,
  setRoomBusy,
} from './room-routing.ts'
import type { Store } from './store/store.ts'
import type {
  CreateSessionParams,
  OAIAgentSession,
  Room,
  RoomMessage,
} from './types.ts'
import { getBot } from './bot-records.ts'

/** Structural view of a stream frame; the wire projector supplies more fields. */
export interface RoomTurnEvent {
  type: string
  item?: {
    type?: string
    role?: string
    content?: unknown
  }
  session?: {
    required_actions?: Array<{
      type?: string
      id?: string
      kind?: string
      prompt?: string
      options?: string[]
      tool_name?: string
    }>
  }
  turn?: {
    status?: string
  }
}

/** Session and stream services the turn engine needs from the gateway. */
export interface RoomTurnDeps {
  store: Store
  createSession: (owner: OwnerId, params: CreateSessionParams) => Promise<OAIAgentSession>
  ensureLive: (sessionId: string) => Promise<void>
  triggerTurn: (sessionId: string, text: string) => Promise<void>
  cancelTurn?: ((sessionId: string) => void | Promise<void>) | undefined
  /** Stops a live agent without deleting its log, so setup can be remounted on resume. */
  refreshSession?: ((owner: OwnerId, sessionId: string) => void | Promise<void>) | undefined
  subscribe: (sessionId: string, listener: (event: RoomTurnEvent) => void) => () => void
  logger?: { warn: (message: string) => void } | undefined
  /** Test hook; a turn that emits no settle frame must not hold the room forever. */
  timeoutMs?: number | undefined
}

/** The room operations the gateway routes call. */
export interface RoomTurnsLike {
  run(owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void>
  handoff(owner: OwnerId, roomId: string, fromBotId: string, toBotId: string, note: string): Promise<Room>
  replay(owner: OwnerId, roomId: string): Promise<void>
  cancel(owner: OwnerId, roomId: string): Promise<void>
}

interface Settled {
  text: string
  approvals: Array<{ id: string; prompt: string }>
}

/** The live frames for one turn, disposed when it settles or fails. */
interface TurnWait {
  promise: Promise<Settled>
  dispose: () => void
  readonly needsYou: boolean
}

/** @returns the text carried by an assistant message item. */
function assistantText(event: RoomTurnEvent): string | undefined {
  if (event.item?.type !== 'message' || event.item.role !== 'assistant') return undefined
  return textFromContent(event.item.content).trim()
}

/** @returns a short revision of the maker-written social text, unaffected by presence changes. */
function socialRevision(text: string | null | undefined): string {
  return createHash('sha256').update(text ?? '').digest('hex').slice(0, 16)
}

/** @returns whether the frame closes a turn. */
function settles(event: RoomTurnEvent): boolean {
  return event.type === 'agent.session.idle'
    || event.type === 'agent.session.turn.completed'
    || event.type === 'agent.session.turn.failed'
    || event.type === 'agent.session.turn.cancelled'
}

/** Most queued lines one turn folds into a single prompt; the rest wait for later turns. */
const TURN_LINE_LIMIT = 20

/** One serialized room runner. */
export class RoomTurns implements RoomTurnsLike {
  readonly #deps: RoomTurnDeps
  readonly #locks = new Map<string, Promise<void>>()

  constructor(deps: RoomTurnDeps) {
    this.#deps = deps
  }

  /** @returns the existing session for this room and bot, or a newly created idle one. */
  async #sessionFor(owner: OwnerId, roomId: string, botId: string): Promise<OAIAgentSession> {
    const profile = await getBot(this.#deps.store, owner, botId)
    const agent = await this.#deps.store.agents.get(owner, botId)
    const metadata = {
      room_id: roomId,
      bot_id: botId,
      kind: 'room',
      bot_agent_revision: String(agent?.updated_at ?? ''),
      bot_social_revision: socialRevision(profile?.social_prompt),
    }
    const page = await this.#deps.store.sessions.list({ owner, metadata: { room_id: roomId, bot_id: botId }, limit: 50 })
    const existing = page.data.find(row => row.body !== null)
    if (existing !== undefined) {
      if (existing.body?.metadata.bot_agent_revision !== metadata.bot_agent_revision
        || existing.body?.metadata.bot_social_revision !== metadata.bot_social_revision) {
        await this.#deps.refreshSession?.(owner, existing.id)
        await this.#deps.store.sessions.mergeMetadata(existing.id, owner, {
          bot_agent_revision: metadata.bot_agent_revision,
          bot_social_revision: metadata.bot_social_revision,
        })
      }
      return { id: existing.id } as OAIAgentSession
    }
    return this.#deps.createSession(owner, { agent_id: botId, metadata })
  }

  /** Runs one turn, then lets the next queued line start. */
  async run(owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void> {
    const previous = this.#locks.get(roomId) ?? Promise.resolve()
    const task = previous.then(
      () => this.#runNow(owner, roomId, botId, triggerMessageId),
      () => this.#runNow(owner, roomId, botId, triggerMessageId),
    )
    const tracked = task.finally(() => {
      if (this.#locks.get(roomId) === tracked) this.#locks.delete(roomId)
    })
    this.#locks.set(roomId, tracked)
    return tracked
  }

  async #runNow(owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void> {
    const room = await getRoom(this.#deps.store, owner, roomId)
    if (room === undefined) return
    await setRoomBusy(this.#deps.store, owner, roomId, true)
    await updateBotProfile(this.#deps.store, owner, botId, { presence: 'working' })

    const session = await this.#sessionFor(owner, roomId, botId)
    const queued = await drainRoomQueue(this.#deps.store, owner, roomId, TURN_LINE_LIMIT)
    const prompt = await this.#promptFor(owner, roomId, queued, triggerMessageId)

    // A new session's setup emits an idle frame before `ensureLive` resolves.
    // Subscribing after it keeps that frame from settling the turn before the
    // user's line has been sent.
    let settled: TurnWait | undefined
    let failed = false
    try {
      await this.#deps.ensureLive(session.id)
      settled = this.#waitForTurn(session.id, prompt)
      await this.#deps.triggerTurn(session.id, prompt)
      const result = await settled.promise
      await this.#storeTurn(owner, roomId, botId, session.id, result)
    } catch (error: unknown) {
      failed = true
      this.#deps.logger?.warn(`room ${roomId} turn failed: ${String(error)}`)
      const handle = this.#deps.cancelTurn
      if (handle !== undefined) await handle(session.id)
    } finally {
      settled?.dispose()
      await updateBotProfile(this.#deps.store, owner, botId, { presence: failed || settled?.needsYou !== true ? 'available' : 'needs_you' })
      await setRoomBusy(this.#deps.store, owner, roomId, false)
      // Do not await: the next turn is chained on this one's lock.
      void this.replay(owner, roomId).catch((error: unknown) => {
        this.#deps.logger?.warn(`room ${roomId} queued replay failed: ${String(error)}`)
      })
    }
  }

  /** Builds one prompt from queued lines and the line that woke the room. */
  async #promptFor(owner: OwnerId, roomId: string, queued: RoomMessage[], triggerMessageId: string): Promise<string> {
    const messages = await listRoomMessages(this.#deps.store, owner, roomId)
    const byId = new Map(messages.map(message => [message.id, message]))
    const ids = queued.map(message => message.id)
    if (!ids.includes(triggerMessageId)) ids.push(triggerMessageId)
    const lines = ids
      .map(id => byId.get(id))
      .filter((message): message is RoomMessage => message !== undefined && message.role === 'user')
      .map(message => message.text)
    return lines.join('\n')
  }

  /** Captures assistant text and approval cards from a turn's live frames. */
  #waitForTurn(sessionId: string, prompt: string): TurnWait {
    const result: Settled = { text: '', approvals: [] }
    let done!: (value: Settled) => void
    let fail!: (error: unknown) => void
    const promise = new Promise<Settled>((resolve, reject) => { done = resolve; fail = reject })
    const timer = setTimeout(() => {
      dispose()
      fail(new Error(`room turn for session ${sessionId} timed out`))
    }, this.#deps.timeoutMs ?? 300_000)
    const onEvent = (event: RoomTurnEvent): void => {
      if (event.type === 'agent.session.item.done' || event.type === 'agent.session.turn.item.done') {
        const text = assistantText(event)
        if (text !== undefined && text.length > 0) result.text = text
      }
      if (event.type === 'agent.session.requires_action') {
        for (const action of event.session?.required_actions ?? []) {
          if (action.type === 'approval' && action.id !== undefined) {
            result.approvals.push({ id: action.id, prompt: action.prompt ?? '' })
          }
        }
      }
      if (settles(event)) {
        dispose()
        done(result)
      }
    }
    const dispose = this.#deps.subscribe(sessionId, onEvent)
    const wrappedDispose = (): void => { clearTimeout(timer); dispose() }
    // Keep the prompt referenced: tests assert that the runner sent it, and a
    // future transport may need it to correlate frames with a turn.
    void prompt
    return { promise, dispose: wrappedDispose, get needsYou() { return result.approvals.length > 0 } }
  }

  /** Writes the turn's assistant reply and any approval card to the transcript. */
  async #storeTurn(owner: OwnerId, roomId: string, botId: string, sessionId: string, result: Settled): Promise<void> {
    if (result.text.length > 0) {
      await appendRoomMessage(this.#deps.store, owner, roomId, {
        author: { kind: 'bot', bot_id: botId },
        role: 'assistant',
        text: result.text,
        session_id: sessionId,
      })
    }
    for (const approval of result.approvals) {
      await appendRoomMessage(this.#deps.store, owner, roomId, {
        author: { kind: 'bot', bot_id: botId },
        role: 'approval',
        text: `${approval.prompt} (${approval.id})`,
        session_id: sessionId,
      })
    }
  }

  /** Transfers the room to another member and records a visible activity line. */
  async handoff(owner: OwnerId, roomId: string, _fromBotId: string, toBotId: string, note: string): Promise<Room> {
    const room = await setRoomHandoff(this.#deps.store, owner, roomId, toBotId, note)
    if (room === undefined) throw new Error(`room ${roomId} not found`)
    return room
  }

  /** Starts the next queued line, if any, after the current turn ends. */
  async replay(owner: OwnerId, roomId: string): Promise<void> {
    const room = await getRoom(this.#deps.store, owner, roomId)
    if (room === undefined || room.busy) return
    const queued = await drainRoomQueue(this.#deps.store, owner, roomId)
    if (queued.length === 0) return
    const members = await Promise.all(room.member_bot_ids.map(async id => await getBot(this.#deps.store, owner, id)))
    const roster = members.filter((member): member is NonNullable<typeof member> => member !== undefined)
      .map(member => ({ id: member.id, name: member.name, handle: member.handle }))
    for (const message of queued) {
      if (message.role !== 'user') continue
      const { botIds, ambiguous } = respondersFor(room, message.text, roster)
      if (ambiguous || botIds.length === 0) continue
      for (const botId of botIds) await this.run(owner, roomId, botId, message.id)
    }
  }

  /** Cancels the in-flight DSH turn; queued lines survive for the next turn. */
  async cancel(owner: OwnerId, roomId: string): Promise<void> {
    const room = await getRoom(this.#deps.store, owner, roomId)
    if (room === undefined || this.#deps.cancelTurn === undefined) return
    const page = await this.#deps.store.sessions.list({ owner, metadata: { room_id: roomId }, limit: 50 })
    for (const row of page.data) {
      if (row.body === null) continue
      try {
        await this.#deps.cancelTurn(row.id)
      } catch {
        // A session that already ended needs no cancellation.
      }
    }
  }
}

/** Standalone helpers kept for gateway wiring and callers that have a built engine. */
export function runRoomTurn(engine: RoomTurnsLike, owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void> {
  return engine.run(owner, roomId, botId, triggerMessageId)
}

export function handoffRoom(engine: RoomTurnsLike, owner: OwnerId, roomId: string, fromBotId: string, toBotId: string, note: string): Promise<Room> {
  return engine.handoff(owner, roomId, fromBotId, toBotId, note)
}

export function replayRoomQueue(engine: RoomTurnsLike, owner: OwnerId, roomId: string): Promise<void> {
  return engine.replay(owner, roomId)
}
