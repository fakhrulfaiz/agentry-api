/**
 * Runs a room's bot turns. A room is serialized: one bot works at a time, and
 * lines that arrive while it works stay queued for the next turn. Every reply,
 * activity line and approval card is written to the durable room transcript.
 */

import { createHash } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import { updateBotProfile } from './bot-records.ts'
import { textFromContent } from './input.ts'
import { drainRoomQueue, queueRoomLine } from './room-queue.ts'
import {
  appendRoomMessage,
  getRoom,
  listRoomMessages,
  respondersFor,
  setRoomBusy,
} from './room-routing.ts'
import type { Store } from './store/store.ts'
import type {
  CreateSessionParams,
  OAIAgentSession,
  RoomMessage,
} from './types.ts'
import { getBot, listBots } from './bot-records.ts'
import { resolveBotContacts } from './bot-contacts.ts'

/** Structural view of a stream frame; the wire projector supplies more fields. */
export interface RoomTurnEvent {
  type: string
  item?: {
    id?: string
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
  /** How long a turn waits while an approval card is open. */
  approvalTimeoutMs?: number | undefined
  /** Used to create the crowned Agentry when contacts are resolved. */
  defaultModel?: string | undefined
}

/** The room operations the gateway routes call. */
export interface RoomTurnsLike {
  run(owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void>
  replay(owner: OwnerId, roomId: string): Promise<void>
  cancel(owner: OwnerId, roomId: string): Promise<void>
}

interface Settled {
  text: string
  itemId?: string
  approvals: Array<{ id: string; prompt: string }>
}

/** The live frames for one turn, disposed when it settles or fails. */
interface TurnWait {
  promise: Promise<Settled>
  dispose: () => void
  readonly needsYou: boolean
}

/** @returns the text and stable item id carried by an assistant message item. */
function assistantItem(event: RoomTurnEvent): { text: string; itemId?: string } | undefined {
  if (event.item?.type !== 'message' || event.item.role !== 'assistant') return undefined
  const text = textFromContent(event.item.content).trim()
  return {
    text,
    ...(typeof event.item.id === 'string' && event.item.id !== '' ? { itemId: event.item.id } : {}),
  }
}

/**
 * @returns whether a session is an interactive room chat, not a schedule's
 * delivery session. Legacy `kind: 'room'` rows without `schedule` stay usable.
 */
function isRoomChatSession(row: { body: { metadata: Record<string, string> } | null }): boolean {
  const metadata = row.body?.metadata
  if (metadata === undefined) return false
  return metadata.schedule !== 'true' && (metadata.kind === undefined || metadata.kind === 'room' || metadata.kind === 'room_chat')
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
  readonly #generations = new Map<string, number>()

  constructor(deps: RoomTurnDeps) {
    this.#deps = deps
  }

  /** @returns a hash of the caller's department and its reachable contacts; it moves when the roster changes. */
  async #rosterRevision(owner: OwnerId, botId: string): Promise<string> {
    const profile = await getBot(this.#deps.store, owner, botId)
    const contacts = await resolveBotContacts(this.#deps.store, owner, botId, this.#deps.defaultModel)
    const payload = JSON.stringify([profile?.department_id ?? null, contacts.map(c => [c.id, c.departmentId, c.department, c.name, c.handle, c.description])])
    return createHash('sha256').update(payload).digest('hex').slice(0, 16)
  }

  /** @returns the existing session for this room and bot, or a newly created idle one. */
  async #sessionFor(owner: OwnerId, roomId: string, botId: string): Promise<OAIAgentSession> {
    const profile = await getBot(this.#deps.store, owner, botId)
    const agent = await this.#deps.store.agents.get(owner, botId)
    const metadata = {
      room_id: roomId,
      bot_id: botId,
      kind: 'room_chat',
      bot_agent_revision: String(agent?.updated_at ?? ''),
      bot_social_revision: socialRevision(profile?.social_prompt),
      bot_environment_id: profile?.environment_id ?? '',
      bot_roster_revision: await this.#rosterRevision(owner, botId),
    }
    const page = await this.#deps.store.sessions.list({ owner, metadata: { room_id: roomId, bot_id: botId }, limit: 50 })
    // A session cannot move between environments, so only one made for the bot's current choice is reused.
    const existing = page.data.find(row => isRoomChatSession(row)
      && (row.body?.metadata.bot_environment_id ?? '') === metadata.bot_environment_id)
    if (existing !== undefined) {
      if (existing.body?.metadata.bot_agent_revision !== metadata.bot_agent_revision
        || existing.body?.metadata.bot_social_revision !== metadata.bot_social_revision
        || existing.body?.metadata.bot_roster_revision !== metadata.bot_roster_revision) {
        await this.#deps.refreshSession?.(owner, existing.id)
        await this.#deps.store.sessions.mergeMetadata(existing.id, owner, {
          bot_agent_revision: metadata.bot_agent_revision,
          bot_social_revision: metadata.bot_social_revision,
          bot_roster_revision: metadata.bot_roster_revision,
        })
      }
      return { id: existing.id } as OAIAgentSession
    }
    const environmentId = metadata.bot_environment_id
    return this.#deps.createSession(owner, {
      agent_id: botId,
      metadata,
      ...(environmentId === '' ? {} : { environment: { type: 'sandbox' as const, environment_id: environmentId } }),
    })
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

  /** @returns the current Stop generation; a canceled turn's generation no longer matches. */
  #generation(roomId: string): number { return this.#generations.get(roomId) ?? 0 }

  async #runNow(owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void> {
    const room = await getRoom(this.#deps.store, owner, roomId)
    if (room === undefined) return
    const generation = this.#generation(roomId)
    await setRoomBusy(this.#deps.store, owner, roomId, true)
    await updateBotProfile(this.#deps.store, owner, botId, { presence: 'working' })

    let session: OAIAgentSession | undefined
    const queued = await drainRoomQueue(this.#deps.store, owner, roomId, TURN_LINE_LIMIT)
    const prompt = await this.#promptFor(owner, roomId, queued, triggerMessageId)

    // A new session's setup emits an idle frame before `ensureLive` resolves.
    // Subscribing after it keeps that frame from settling the turn before the
    // user's line has been sent.
    let settled: TurnWait | undefined
    let failed = false
    try {
      session = await this.#sessionFor(owner, roomId, botId)
      await this.#deps.ensureLive(session.id)
      // Stop may have arrived while the session was starting.
      if (this.#generation(roomId) !== generation) return
      settled = this.#waitForTurn(session.id, prompt, async (approval) => {
        await appendRoomMessage(this.#deps.store, owner, roomId, { author: { kind: 'bot', bot_id: botId }, role: 'approval', text: `${approval.prompt} (${approval.id})`, session_id: session!.id })
      })
      await this.#deps.triggerTurn(session.id, prompt)
      const result = await settled.promise
      if (this.#generation(roomId) !== generation) return
      await this.#storeTurn(owner, roomId, botId, session.id, result)
    } catch (error: unknown) {
      if (this.#generation(roomId) === generation) {
        failed = true
        this.#deps.logger?.warn(`room ${roomId} turn failed: ${String(error)}`)
        const handle = this.#deps.cancelTurn
        if (session !== undefined) {
          if (handle !== undefined) await handle(session.id)
        } else {
          // Nothing ran: say why in the chat (a removed sandbox, for example).
          const name = (await getBot(this.#deps.store, owner, botId))?.name ?? 'the bot'
          await appendRoomMessage(this.#deps.store, owner, roomId, {
            author: { kind: 'bot', bot_id: botId },
            role: 'activity',
            text: `Could not start ${name}: ${error instanceof Error ? error.message : String(error)}`,
            session_id: null,
          })
        }
      }
    } finally {
      settled?.dispose()
      if (this.#generation(roomId) === generation) {
        await updateBotProfile(this.#deps.store, owner, botId, { presence: failed || settled?.needsYou !== true ? 'available' : 'needs_you' })
        await setRoomBusy(this.#deps.store, owner, roomId, false)
        // Do not await: the next turn is chained on this one's lock.
        void this.replay(owner, roomId).catch((error: unknown) => {
          this.#deps.logger?.warn(`room ${roomId} queued replay failed: ${String(error)}`)
        })
      }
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
    const text = lines.join('\n')
    const botId = (await getRoom(this.#deps.store, owner, roomId))?.member_bot_ids[0]
    return botId === undefined ? text : `${await this.#mentionNote(owner, botId, lines.at(-1) ?? '')}${text}`
  }

  /** A bracketed note when the newest line starts an `@handle` of a bot the caller can reach (or cannot). */
  async #mentionNote(owner: OwnerId, botId: string, line: string): Promise<string> {
    const found = [...line.matchAll(/(?:^|\s)@([\p{L}\p{N}_-]+)/gu)].map(match => match[1]!.toLowerCase())
    if (found.length === 0) return ''
    const contacts = await resolveBotContacts(this.#deps.store, owner, botId, this.#deps.defaultModel)
    const all = (await listBots(this.#deps.store, owner)).filter(bot => bot.id !== botId)
    const notes: string[] = []
    for (const handle of new Set(found)) {
      const contact = contacts.find(row => row.handle.toLowerCase() === handle || row.name.toLowerCase() === handle)
      if (contact !== undefined) notes.push(`[The user addressed @${contact.handle}. Hand this request to ${contact.name} with delegate_to_bot and answer with what ${contact.name} found. Do not answer on ${contact.name}'s behalf.]`)
      else if (all.some(bot => bot.handle.toLowerCase() === handle || bot.name.toLowerCase() === handle)) notes.push(`[The user addressed @${handle}, but you cannot reach that bot. Say so instead of answering for it.]`)
    }
    return notes.length === 0 ? '' : `${notes.join('\n')}\n`
  }

  /** Captures assistant text and approval cards from a turn's live frames. */
  #waitForTurn(sessionId: string, prompt: string, onApproval: (approval: { id: string; prompt: string }) => Promise<void>): TurnWait {
    const result: Settled = { text: '', approvals: [] }
    let pending = 0
    let done!: (value: Settled) => void
    let fail!: (error: unknown) => void
    const promise = new Promise<Settled>((resolve, reject) => { done = resolve; fail = reject })
    const expire = (): void => {
      dispose()
      fail(new Error(`room turn for session ${sessionId} timed out`))
    }
    let timer = setTimeout(expire, this.#deps.timeoutMs ?? 300_000)
    // An open approval card is the user's to answer: wait longer, and start over when it is answered.
    const restart = (ms: number): void => { clearTimeout(timer); timer = setTimeout(expire, ms) }
    const onEvent = (event: RoomTurnEvent): void => {
      if (event.type === 'agent.session.item.done' || event.type === 'agent.session.turn.item.done') {
        const item = assistantItem(event)
        if (item !== undefined && item.text.length > 0) {
          result.text = item.text
          if (item.itemId !== undefined) result.itemId = item.itemId
        }
      }
      if (event.type === 'agent.session.requires_action') {
        const approvals = (event.session?.required_actions ?? []).filter(action => action.type === 'approval' && action.id !== undefined)
        pending = approvals.length
        for (const action of approvals) {
          result.approvals.push({ id: action.id!, prompt: action.prompt ?? '' })
          void onApproval({ id: action.id!, prompt: action.prompt ?? '' }).catch(() => undefined)
        }
        restart(pending > 0 ? this.#deps.approvalTimeoutMs ?? 1_800_000 : this.#deps.timeoutMs ?? 300_000)
      }
      // Idle while a card is open is a pause, not the end of the turn.
      if (settles(event) && !(pending > 0 && (event.type === 'agent.session.idle' || event.type === 'agent.session.turn.completed'))) {
        dispose()
        done(result)
      }
    }
    const dispose = this.#deps.subscribe(sessionId, onEvent)
    const wrappedDispose = (): void => { clearTimeout(timer); dispose() }
    // Keep the prompt referenced: tests assert that the runner sent it, and a
    // future transport may need it to correlate frames with a turn.
    void prompt
    return { promise, dispose: wrappedDispose, get needsYou() { return pending > 0 } }
  }

  /** Writes the turn's assistant reply and any approval card to the transcript. */
  async #storeTurn(owner: OwnerId, roomId: string, botId: string, sessionId: string, result: Settled): Promise<void> {
    if (result.text.length > 0) {
      await appendRoomMessage(this.#deps.store, owner, roomId, {
        author: { kind: 'bot', bot_id: botId },
        role: 'assistant',
        text: result.text,
        session_id: sessionId,
        ...(result.itemId !== undefined ? { item_id: result.itemId } : {}),
      })
    }
  }

  /** Starts the next queued line, if any, after the current turn ends. */
  async replay(owner: OwnerId, roomId: string): Promise<void> {
    const room = await getRoom(this.#deps.store, owner, roomId)
    if (room === undefined || room.busy) return
    const queued = await drainRoomQueue(this.#deps.store, owner, roomId)
    if (queued.length === 0) return
    for (const message of queued) {
      if (message.role !== 'user') continue
      const { botIds, ambiguous } = respondersFor(room)
      if (ambiguous || botIds.length === 0) {
        const authorId = room.lead_bot_id ?? room.member_bot_ids[0]
        if (authorId !== null && authorId !== undefined) {
          await appendRoomMessage(this.#deps.store, owner, roomId, {
            author: { kind: 'bot', bot_id: authorId },
            role: 'activity',
            text: ambiguous
              ? 'A queued line was skipped: the mention is ambiguous; name one bot.'
              : 'A queued line was skipped: mention a bot or use @everyone.',
          })
        }
        continue
      }
      try {
        for (const botId of botIds) await this.run(owner, roomId, botId, message.id)
      } catch (error: unknown) {
        // The transcript line is durable; keep its follow-up entry until a turn starts.
        await queueRoomLine(this.#deps.store, owner, roomId, message.id)
        this.#deps.logger?.warn(`room ${roomId} queued line dispatch failed: ${String(error)}`)
      }
    }
  }

  /** Cancels the in-flight DSH turn; queued lines survive for the next turn. */
  async cancel(owner: OwnerId, roomId: string): Promise<void> {
    const room = await getRoom(this.#deps.store, owner, roomId)
    if (room === undefined) return
    // Invalidate any starting or in-flight turn before cancelling its DSH handle.
    this.#generations.set(room.id, this.#generation(room.id) + 1)
    if (this.#deps.cancelTurn === undefined) return
    const page = await this.#deps.store.sessions.list({ owner, metadata: { room_id: roomId }, limit: 50 })
    for (const row of page.data) {
      if (!isRoomChatSession(row)) continue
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

export function replayRoomQueue(engine: RoomTurnsLike, owner: OwnerId, roomId: string): Promise<void> {
  return engine.replay(owner, roomId)
}
