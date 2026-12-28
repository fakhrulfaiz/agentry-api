/**
 * Runs a room's bot turns. A room is serialized: one bot works at a time, and
 * lines that arrive while it works stay queued for the next turn. Every reply,
 * activity line and approval card is written to the durable room transcript.
 */

import { createHash } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import { textFromContent } from './input.ts'
import { runShowApp, ShowAppError, SHOW_APP_TOOL, type ShowAppKind } from './mount-show-app.ts'
import { messageNotes } from './room-page.ts'
import { drainRoomQueue, queueRoomLine, takeQueuedLine } from './room-queue.ts'
import {
  appendRoomMessage,
  getRoom,
  listRoomMessages,
  respondersFor,
  setRoomBusy,
} from './room-routing.ts'
import type { Store } from './store/store.ts'
import { BRIDGE_NAME } from './coding/agentry-tools.ts'
import type {
  CreateSessionParams,
  OAIAgentSession,
  RoomMessage,
} from './types.ts'
import { getBot, listBots, setLivePresence } from './bot-records.ts'
import { resolveBotContacts } from './bot-contacts.ts'
import { hasOpenWork } from './delegation/busy.ts'
import { endedFeed, isUserMessage, RoomFollowUps, type FollowedChat, type TurnFeed } from './room-followups.ts'

/** Structural view of a stream frame; the wire projector supplies more fields. */
export interface RoomTurnEvent {
  type: string
  item?: {
    id?: string
    type?: string
    role?: string
    content?: unknown
    /** `function_call`: the tool and its arguments; `function_call_output`: the result text. */
    name?: string
    call_id?: string
    /** Set on what a helper of the agent did or said. */
    parent_call_id?: string
    arguments?: unknown
    output?: unknown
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
    id?: string
    status?: string
    /** Why a failed turn failed. */
    error?: { message?: string } | null
  }
}

/** A whole agent says nothing while a command of it runs, however long that takes. */
const WHOLE_QUIET_MS = 1_800_000

/** Session and stream services the turn engine needs from the gateway. */
export interface RoomTurnDeps {
  store: Store
  createSession: (owner: OwnerId, params: CreateSessionParams) => Promise<OAIAgentSession>
  ensureLive: (sessionId: string) => Promise<void>
  /** `files`: staged file ids that go with the message. */
  triggerTurn: (sessionId: string, text: string, files?: readonly string[]) => Promise<void>
  /** Gives the running turn one more message, read at its next step. @returns false when no turn runs any more (nothing was sent). */
  steerTurn?: ((sessionId: string, text: string, files: readonly string[]) => Promise<boolean>) | undefined
  cancelTurn?: ((sessionId: string) => void | Promise<void>) | undefined
  /** Stops a live agent without deleting its log, so setup can be remounted on resume. */
  refreshSession?: ((owner: OwnerId, sessionId: string) => void | Promise<void>) | undefined
  /** @returns the session's workspace folder, so delivered paths can be given relative to it. */
  workspaceOf?: (sessionId: string) => Promise<string | undefined>
  /** Moves a chat's stored and live setup to another model. */
  retargetSession?: ((owner: OwnerId, sessionId: string, model: string | null) => Promise<void>) | undefined
  /**
   * Gives the chat the brain its bot has now. @returns whether that brain answers this turn as a whole agent.
   * @throws when the bot has one that cannot work in this chat; the message is safe to show.
   */
  settleBrain?: ((owner: OwnerId, sessionId: string) => Promise<boolean>) | undefined
  subscribe: (sessionId: string, listener: (event: RoomTurnEvent) => void) => () => void
  logger?: { warn: (message: string) => void } | undefined
  /**
   * How long a turn may go without any frame from its session (default 5 minutes). Every frame (an item, a
   * status) starts it over, so a bot that keeps working (a long computer task) is never cut off; a turn that
   * goes quiet without settling does not hold the room forever.
   */
  timeoutMs?: number | undefined
  /** The most a whole turn may take, however busy it stays (default 1 hour). */
  maxTurnMs?: number | undefined
  /**
   * Delegated work still running per chat. A turn ends at its first idle; while work is open the room follows the
   * session, and the turn its result starts is stored as a new line of the bot.
   */
  openDelegations?: Pick<import('./delegation/open.ts').OpenDelegations, 'isOpen' | 'onIdle'> | undefined
  /** Whether the session's agent is working (a result that wakes it sets this at once), so the room keeps following. */
  settling?: ((sessionId: string) => boolean) | undefined
  /** Resolves when the session's agent has nothing left to do. */
  whenQuiet?: ((sessionId: string) => Promise<void>) | undefined
  /** How long a turn waits while an approval card is open. */
  approvalTimeoutMs?: number | undefined
  /**
   * The environment a bot's turn in this chat runs in: the chat's own computer, else the bot's (made on first use for
   * `own` and `desktop`). `undefined` runs on the server. Without it the bot's `environment_id` is used.
   */
  botEnvironment?: ((owner: OwnerId, botId: string, roomId: string) => Promise<string | undefined>) | undefined
  /** The folder (relative to the workspace) a bot works in on that environment, when it shares it with other bots. */
  botDirectory?: ((owner: OwnerId, botId: string, environmentId: string) => Promise<string | undefined>) | undefined
  /** Stops a coding run of a chat (does not wait for it to close); used when a bot is deleted. */
  stopCodingRun?: ((owner: OwnerId, sessionId: string, runId: string) => Promise<void>) | undefined
  /**
   * Offers a queued line to the direct coding path (`@codex ...`): `done` when it took the line, `undefined` when it is
   * not for a tool. A line it took costs no bot turn.
   */
  direct?: ((owner: OwnerId, room: import('./types.ts').Room, message: RoomMessage) => Promise<{ done: Promise<void> } | undefined>) | undefined
  /** Used to create the crowned Agentry when contacts are resolved. */
  defaultModel?: string | undefined
}

/** The room operations the gateway routes call. */
export interface RoomTurnsLike {
  /** Write what a bot's brain asks while it works into the room; returns what stops it. */
  watchRun?(chat: { owner: OwnerId; roomId: string; botId: string; sessionId: string; replyTo: string }): () => void
  run(owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void>
  replay(owner: OwnerId, roomId: string): Promise<void>
  cancel(owner: OwnerId, roomId: string): Promise<void>
  /** @returns whether this process owns an in-flight turn; a persisted `busy` alone may be stale. */
  isRunning(roomId: string): boolean
  /** Gives a queued line to the turn that runs now. @returns whether it went in; if not, it waits as before. */
  sendNow?(owner: OwnerId, roomId: string, messageId: string): Promise<boolean>
  /** @returns the id of the bot's current chat in the room (made when there is none). */
  sessionOf?(owner: OwnerId, roomId: string, botId: string): Promise<string>
  /** The room was deleted: stop listening for results of work it handed over. */
  forget?(roomId: string): void
  /** The bot was deleted: stop following its chats and stop its open coding runs. */
  forgetBot?(owner: OwnerId, botId: string): Promise<void>
}

interface Settled {
  /** Why the turn failed, when it did. */
  error?: string
  /**
   * What the bot said, in order. A result that arrives while the turn still runs makes it speak again, so there can be
   * more than one answer. `working`: a tool call followed it, so the next text takes its place.
   */
  replies: Array<{ text: string; itemId?: string; working?: boolean; replyTo?: string }>
  approvals: Array<{ id: string; prompt: string }>
  /** `show_app` calls of the turn, in order (`appId` once the tool's result named it). */
  apps: Array<{ itemId?: string; callId: string; title: string; kind: ShowAppKind; html: string; appId?: string; replyTo?: string }>
  /** `present` and `publish_site` calls of the turn; `output` once the call answered. */
  deliveries: Array<{ callId: string; tool: 'present' | 'publish_site'; args: unknown; output?: string }>
  /** The line the turn answers now, when one was sent into it while it ran; else the line that started it. */
  replyTo?: string
}

/** Stands for the line that started the turn, which the reader of its frames does not know. */
const STARTED_BY = 'started-by'

/** The live frames for one turn, disposed when it settles or fails. */
interface TurnWait {
  promise: Promise<Settled>
  /** A line went into this turn: what the bot says after reading it answers that line. */
  steered: (messageId: string) => void
  dispose: () => void
  readonly needsYou: boolean
}

/** @returns the text and stable item id carried by an assistant message item. */
function assistantItem(event: RoomTurnEvent): { text: string; itemId?: string } | undefined {
  // What a helper of a whole agent says is said to that agent.
  if (event.item?.type !== 'message' || event.item.role !== 'assistant' || event.item.parent_call_id !== undefined) return undefined
  const text = textFromContent(event.item.content).trim()
  return {
    text,
    ...(typeof event.item.id === 'string' && event.item.id !== '' ? { itemId: event.item.id } : {}),
  }
}

/** Agentry's own tools as an agent brain names them. */
const BRIDGED = `mcp__${BRIDGE_NAME}__`

/** Remember a `show_app` call, and its result's id, so the turn can leave the app in the transcript. */
function collectApp(result: Settled, event: RoomTurnEvent): void {
  const item = event.item
  if (item === undefined || typeof item.call_id !== 'string') return
  if (item.type === 'function_call' && item.name === `${BRIDGED}${SHOW_APP_TOOL}`) {
    // By an agent brain: its arguments are cut short here, and the app itself is saved with the chat.
    if (!result.apps.some(entry => entry.callId === item.call_id)) result.apps.push({ callId: item.call_id, title: '', kind: 'app', html: '', ...(typeof item.id === 'string' && item.id !== '' ? { itemId: item.id } : {}) })
  } else if (item.type === 'function_call' && item.name === SHOW_APP_TOOL) {
    let args: unknown = item.arguments
    if (typeof args === 'string') { try { args = JSON.parse(args) } catch { return } }
    try {
      const shown = runShowApp((args ?? {}) as Record<string, unknown>)
      result.apps.push({
        callId: item.call_id,
        title: shown.title,
        kind: shown.kind,
        html: (args as { html: string }).html,
        ...(typeof (args as { app_id?: unknown }).app_id === 'string' ? { appId: (args as { app_id: string }).app_id } : {}),
        ...(typeof item.id === 'string' && item.id !== '' ? { itemId: item.id } : {}),
      })
    } catch (error) {
      if (!(error instanceof ShowAppError)) throw error
    }
  } else if (item.type === 'function_call_output') {
    const app = result.apps.find(entry => entry.callId === item.call_id)
    if (app === undefined) return
    try {
      const out = typeof item.output === 'string' ? JSON.parse(item.output) as { app_id?: unknown } : undefined
      if (typeof out?.app_id === 'string') app.appId = out.app_id
    } catch { /* keep the id from the call, if any */ }
  }
}

/** Remember what a turn hands the user (`present`, `publish_site`), so it stays in the transcript. */
function collectDelivery(result: Settled, event: RoomTurnEvent): void {
  const item = event.item
  if (item === undefined || typeof item.call_id !== 'string') return
  const name = item.name?.startsWith(BRIDGED) === true ? item.name.slice(BRIDGED.length) : item.name
  if (item.type === 'function_call' && (name === 'present' || name === 'publish_site')) {
    if (!result.deliveries.some(entry => entry.callId === item.call_id)) {
      result.deliveries.push({ callId: item.call_id, tool: name, args: parsed(item.arguments) })
    }
  } else if (item.type === 'function_call_output' && typeof item.output === 'string') {
    const delivery = result.deliveries.find(entry => entry.callId === item.call_id)
    if (delivery !== undefined) delivery.output = item.output
  }
}

/** @returns `value` read as JSON when it is a JSON string; anything else as it is. */
function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

/** @returns the files a successful `present` named, with paths inside the workspace made relative. */
function presentedFiles(args: unknown, output: string, workspace: string | undefined): Array<{ path: string; description?: string }> {
  // A failed call answers with an error instead of one `Presented <path>` line per file.
  const paths = output.split('\n').flatMap(text => text.startsWith('Presented ') ? [text.slice('Presented '.length)] : [])
  const asked = (args as { files?: unknown } | undefined)?.files
  const root = workspace === undefined ? undefined : `${workspace.replace(/\/+$/, '')}/`
  return paths.map((path, index) => {
    const description = Array.isArray(asked) ? (asked[index] as { description?: unknown } | undefined)?.description : undefined
    return {
      path: root !== undefined && path.startsWith(root) ? path.slice(root.length) : path,
      ...(typeof description === 'string' && description !== '' ? { description } : {}),
    }
  })
}

/**
 * @returns whether a session is an interactive room chat, not a schedule's
 * delivery session. Legacy `kind: 'room'` rows without `schedule` stay usable.
 */
export function isRoomChatSession(row: { body: { metadata: Record<string, string> } | null }): boolean {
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
  /** The turn each room runs now, once its message was sent and until it settles. */
  readonly #live = new Map<string, { sessionId: string; wait: TurnWait }>()
  /** One replay loop per room; requests during it run it again instead of racing. */
  readonly #replays = new Map<string, { promise: Promise<void>; again: boolean }>()

  readonly #followUps: RoomFollowUps

  constructor(deps: RoomTurnDeps) {
    this.#deps = deps
    const never = { isOpen: () => false, onIdle: () => () => undefined }
    this.#followUps = new RoomFollowUps({
      subscribe: deps.subscribe,
      open: deps.openDelegations ?? never,
      locked: roomId => this.#locks.has(roomId),
      settling: deps.settling,
      whenQuiet: deps.whenQuiet,
      capture: (chat, feed) => this.#capture(chat, feed),
      approval: (chat, approval) => this.#approvalLine(chat)(approval),
      needsYou: (chat, needs) => { void this.#presence(chat, needs ? 'needs_you' : 'working') },
      finished: (chat) => { void this.#followFinished(chat) },
      warn: message => deps.logger?.warn(message),
    })
  }

  /**
   * Watch a chat while an agent works in it as the bot's brain (no turn of its own runs): what it asks is written into the room and
   * the bot shows as needing you until it is answered.
   * @returns stops watching.
   */
  watchRun(chat: FollowedChat): () => void {
    let needs = false
    const off = this.#deps.subscribe(chat.sessionId, (event) => {
      if (event.session === undefined) return
      const asked = (event.session.required_actions ?? []).filter(action => action.type === 'approval' && action.id !== undefined)
      for (const action of asked) {
        if (this.#followUps.claimApproval(chat.sessionId, action.id!)) void this.#approvalLine(chat)({ id: action.id!, prompt: action.prompt ?? '' }).catch((error: unknown) => { this.#deps.logger?.warn(`room ${chat.roomId} approval line failed: ${String(error)}`) })
      }
      if (needs === asked.length > 0) return
      needs = asked.length > 0
      void this.#presence(chat, needs ? 'needs_you' : 'available')
    })
    return () => {
      off()
      if (needs) void this.#presence(chat, 'available')
    }
  }

  /** The room was deleted: nothing it handed over can be answered any more. */
  forget(roomId: string): void { this.#followUps.stopRoom(roomId) }

  /** The bot was deleted: following its chats stops and the coding runs still open in them are stopped. */
  async forgetBot(owner: OwnerId, botId: string): Promise<void> {
    this.#followUps.stopBot(owner, botId)
    if (this.#deps.stopCodingRun === undefined) return
    const store = this.#deps.store
    let cursor: string | undefined
    for (;;) {
      const page = await store.sessions.list({ owner, metadata: { bot_id: botId }, limit: 100, ...(cursor === undefined ? {} : { cursor }) })
      for (const row of page.data) {
        for (const run of await store.externalRuns.list(owner, row.id)) {
          if (run.status === 'running') await this.#deps.stopCodingRun(owner, row.id, run.id).catch(() => undefined)
        }
      }
      if (page.nextCursor === null) return
      cursor = page.nextCursor
    }
  }

  async sessionOf(owner: OwnerId, roomId: string, botId: string): Promise<string> {
    return (await this.#sessionFor(owner, roomId, botId)).id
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
    const environment = this.#deps.botEnvironment === undefined ? profile?.environment_id : await this.#deps.botEnvironment(owner, botId, roomId)
    const place = (await getRoom(this.#deps.store, owner, roomId))?.place
    const metadata = {
      room_id: roomId,
      bot_id: botId,
      ...(place === undefined ? {} : { bot_place: place }),
      kind: 'room_chat',
      bot_agent_revision: String(agent?.updated_at ?? ''),
      bot_social_revision: socialRevision(profile?.social_prompt),
      bot_environment_id: environment ?? '',
      bot_roster_revision: await this.#rosterRevision(owner, botId),
    }
    const page = await this.#deps.store.sessions.list({ owner, metadata: { room_id: roomId, bot_id: botId }, limit: 50 })
    // A session cannot move between environments, so only one made for the bot's current choice is reused.
    const existing = page.data.find(row => isRoomChatSession(row)
      && (row.body?.metadata.bot_environment_id ?? '') === metadata.bot_environment_id)
    if (existing !== undefined) {
      if ((existing.body?.metadata.bot_agent_revision !== metadata.bot_agent_revision
        || existing.body?.metadata.bot_social_revision !== metadata.bot_social_revision
        || existing.body?.metadata.bot_roster_revision !== metadata.bot_roster_revision)
        // While the chat has a turn or work it handed over, its agent stays: a new one would never hear the result
        // (DSH answers only the same parent object). The old revision stays in the metadata, so the next message after
        // the work ends refreshes it.
        && !await hasOpenWork({ open: this.#deps.openDelegations ?? { isOpen: () => false }, settling: this.#deps.settling, store: this.#deps.store }, owner, existing.id)
        && !this.#followUps.isFollowing(existing.id)) {
        await this.#deps.refreshSession?.(owner, existing.id)
        await this.#deps.store.sessions.mergeMetadata(existing.id, owner, {
          bot_agent_revision: metadata.bot_agent_revision,
          bot_social_revision: metadata.bot_social_revision,
          bot_roster_revision: metadata.bot_roster_revision,
        })
      }
      // A chat keeps the model it was made with, so a bot's new model is applied to it here. It also stays where it runs:
      // a bot moved to or from an outside agent since keeps this chat as it is.
      if (agent !== undefined && existing.body !== null && existing.body.agent.model !== agent.model && (existing.body.agent.runs_on ?? null) === (agent.runs_on ?? null)) {
        await this.#deps.retargetSession?.(owner, existing.id, agent.model)
      }
      return { id: existing.id } as OAIAgentSession
    }
    const environmentId = metadata.bot_environment_id
    const directory = environmentId === '' ? undefined : await this.#deps.botDirectory?.(owner, botId, environmentId)
    return this.#deps.createSession(owner, {
      agent_id: botId,
      metadata,
      ...(environmentId === '' ? {} : { environment: { type: 'sandbox' as const, environment_id: environmentId, ...(directory === undefined ? {} : { directory }) } }),
    })
  }

  /** Runs one turn, then lets the next queued line start. */
  async run(owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void> {
    return this.#chain(roomId, () => this.#runNow(owner, roomId, botId, triggerMessageId))
  }

  /** Runs `work` once the room's earlier work (a turn or a follow-up) is done. The lock is taken before this returns. */
  #chain(roomId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#locks.get(roomId) ?? Promise.resolve()
    const task = previous.then(work, work)
    const tracked = task.finally(() => {
      if (this.#locks.get(roomId) === tracked) this.#locks.delete(roomId)
      this.#followUps.check(roomId)
    })
    this.#locks.set(roomId, tracked)
    return tracked
  }

  /** @returns the current Stop generation; a canceled turn's generation no longer matches. */
  #generation(roomId: string): number { return this.#generations.get(roomId) ?? 0 }

  /** @returns whether a turn for the room is queued or running in this process. */
  isRunning(roomId: string): boolean { return this.#locks.has(roomId) }

  async #runNow(owner: OwnerId, roomId: string, botId: string, triggerMessageId: string): Promise<void> {
    const room = await getRoom(this.#deps.store, owner, roomId)
    if (room === undefined) return
    const generation = this.#generation(roomId)
    await setRoomBusy(this.#deps.store, owner, roomId, true)

    let session: OAIAgentSession | undefined
    // A new session's setup emits an idle frame before `ensureLive` resolves.
    // Subscribing after it keeps that frame from settling the turn before the
    // user's line has been sent.
    let settled: TurnWait | undefined
    let failed = false
    try {
      await setLivePresence(this.#deps.store, owner, botId, 'working')
      const drained = await drainRoomQueue(this.#deps.store, owner, roomId, TURN_LINE_LIMIT)
      // A line with files keeps a turn of its own: its files stay with its words and under the limit per message.
      const own = drained.findIndex(message => message.files !== undefined && message.id !== triggerMessageId)
      const queued = own === -1 ? drained : drained.slice(0, own)
      for (const message of own === -1 ? [] : drained.slice(own)) await queueRoomLine(this.#deps.store, owner, roomId, message.id)
      const { text: prompt, files } = await this.#promptFor(owner, roomId, queued, triggerMessageId)
      const started = await this.#sessionFor(owner, roomId, botId)
      session = started
      const sessionId = started.id
      const isWhole = await this.#deps.settleBrain?.(owner, sessionId) === true
      await this.#deps.ensureLive(sessionId)
      // Stop may have arrived while the session was starting.
      if (this.#generation(roomId) !== generation) return
      const chat: FollowedChat = { owner, roomId, botId, sessionId, replyTo: triggerMessageId }
      settled = this.#waitForTurn(listener => this.#deps.subscribe(sessionId, listener), this.#approvalLine(chat), {
        mode: 'room',
        sessionId,
        ...(isWhole ? { quietMs: WHOLE_QUIET_MS } : {}),
        // Decided in the same step as the turn ends, so a result that wakes the bot next is not missed.
        onSettle: () => {
          this.#live.delete(roomId)
          if (this.#deps.openDelegations?.isOpen(sessionId) === true) this.#followUps.follow(chat)
        },
        // A turn the room did not send, ended while this one waited: someone has to store it.
        onForeign: (feed) => { if (!this.#followUps.isFollowing(sessionId) && this.#followUps.claim(sessionId, feed.turnId)) void this.#capture(chat, feed).catch(() => undefined) },
      })
      let ended = false
      void settled.promise.then(() => { ended = true }, () => { ended = true })
      await (files.length === 0 ? this.#deps.triggerTurn(sessionId, prompt) : this.#deps.triggerTurn(sessionId, prompt, files))
      if (!ended && this.#generation(roomId) === generation) this.#live.set(roomId, { sessionId, wait: settled })
      const result = await settled.promise
      if (this.#generation(roomId) !== generation) return
      await this.#storeTurn(owner, roomId, botId, sessionId, result, triggerMessageId)
    } catch (error: unknown) {
      if (this.#generation(roomId) === generation) {
        failed = true
        this.#deps.logger?.warn(`room ${roomId} turn failed: ${String(error)}`)
        if (session !== undefined && this.#deps.cancelTurn !== undefined) {
          try {
            await this.#deps.cancelTurn(session.id)
          } catch {
            // The session may already have ended.
          }
        }
        // A failed turn must not leave the room silent; say why in the chat.
        const name = (await getBot(this.#deps.store, owner, botId))?.name ?? 'the bot'
        const detail = error instanceof Error ? error.message : String(error)
        await appendRoomMessage(this.#deps.store, owner, roomId, {
          author: { kind: 'bot', bot_id: botId },
          role: 'activity',
          text: session === undefined ? `Could not start ${name}: ${detail}` : `${name} could not finish this turn: ${detail}`,
          session_id: session?.id ?? null,
          reply_to: triggerMessageId,
        }).catch(() => undefined)
      }
    } finally {
      settled?.dispose()
      if (settled !== undefined && this.#live.get(roomId)?.wait === settled) this.#live.delete(roomId)
      if (session !== undefined && this.#deps.openDelegations?.isOpen(session.id) === true) {
        this.#followUps.follow({ owner, roomId, botId, sessionId: session.id, replyTo: triggerMessageId })
      }
      if (this.#generation(roomId) === generation) {
        // The bot stays "working" while the room waits for what it handed over.
        const following = session !== undefined && this.#followUps.isFollowing(session.id)
        const presence = settled?.needsYou === true && !failed ? 'needs_you' : following && !failed ? 'working' : 'available'
        await setLivePresence(this.#deps.store, owner, botId, presence)
        await setRoomBusy(this.#deps.store, owner, roomId, false)
        // Do not await: the next turn is chained on this one's lock.
        void this.replay(owner, roomId).catch((error: unknown) => {
          this.#deps.logger?.warn(`room ${roomId} queued replay failed: ${String(error)}`)
        })
      }
    }
  }

  /** One line of the queue goes into the running turn. It stays queued when no turn runs. */
  async sendNow(owner: OwnerId, roomId: string, messageId: string): Promise<boolean> {
    const live = this.#live.get(roomId)
    // An open card holds the turn: the bot reads nothing before the person answered it.
    if (live === undefined || live.wait.needsYou || this.#deps.steerTurn === undefined) return false
    const line = await takeQueuedLine(this.#deps.store, owner, roomId, messageId)
    if (line === undefined) return false
    let sent = false
    try {
      const { text, files } = await this.#promptFor(owner, roomId, [line], messageId)
      if (this.#live.get(roomId) === live) sent = await this.#deps.steerTurn(live.sessionId, text, files)
    } finally {
      if (sent) live.wait.steered(messageId)
      else {
        await queueRoomLine(this.#deps.store, owner, roomId, messageId)
        void this.replay(owner, roomId).catch((error: unknown) => {
          this.#deps.logger?.warn(`room ${roomId} queued replay failed: ${String(error)}`)
        })
      }
    }
    return sent
  }

  /** Builds one prompt from queued lines and the line that woke the room, with the files that line carries. */
  async #promptFor(owner: OwnerId, roomId: string, queued: RoomMessage[], triggerMessageId: string): Promise<{ text: string; files: string[] }> {
    const messages = await listRoomMessages(this.#deps.store, owner, roomId)
    const byId = new Map(messages.map(message => [message.id, message]))
    const ids = queued.map(message => message.id)
    if (!ids.includes(triggerMessageId)) ids.push(triggerMessageId)
    const sent = ids
      .map(id => byId.get(id))
      .filter((message): message is RoomMessage => message !== undefined && message.role === 'user')
    const lines = sent.map(message => message.text)
    // Only the newest page and screen count: the notes go before all the lines, so the prompt still ends with what was typed.
    // A slash command must stay first in its message.
    const text = `${lines[0]?.trimStart().startsWith('/') === true ? '' : messageNotes(sent.at(-1))}${lines.join('\n')}`
    const files = sent.flatMap(message => (message.files ?? []).filter(file => file.carried !== true).map(file => file.id))
    const botId = (await getRoom(this.#deps.store, owner, roomId))?.member_bot_ids[0]
    return { text: botId === undefined ? text : `${await this.#mentionNote(owner, botId, lines.at(-1) ?? '')}${text}`, files }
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
      if (contact !== undefined) notes.push(`[The user addressed @${contact.handle}. Hand this request to ${contact.name} with delegate (to: "@${contact.handle}") and answer with what ${contact.name} found. Do not answer on ${contact.name}'s behalf.]`)
      else if (all.some(bot => bot.handle.toLowerCase() === handle || bot.name.toLowerCase() === handle)) notes.push(`[The user addressed @${handle}, but you cannot reach that bot. Say so instead of answering for it.]`)
    }
    return notes.length === 0 ? '' : `${notes.join('\n')}\n`
  }

  /** The line a pending approval of this chat leaves in the room. */
  #approvalLine(chat: FollowedChat): (approval: { id: string; prompt: string }) => Promise<void> {
    return async (approval) => {
      await appendRoomMessage(this.#deps.store, chat.owner, chat.roomId, {
        author: { kind: 'bot', bot_id: chat.botId },
        role: 'approval',
        text: approval.prompt.trim() || 'Approval needed',
        action: { id: approval.id },
        session_id: chat.sessionId,
        reply_to: chat.replyTo,
      })
    }
  }

  /**
   * Captures assistant text and approval cards from a turn's live frames, up to the end of one turn: the first turn
   * that holds a user message (`room`), or the turn it is given (`follow`). Work the bot handed over is not waited
   * for here; the room follows the session afterwards and stores what its result starts.
   */
  #waitForTurn(
    attach: (listener: (event: RoomTurnEvent) => void) => () => void,
    onApproval: (approval: { id: string; prompt: string }) => Promise<void>,
    options: { mode: 'room' | 'follow'; sessionId: string; quietMs?: number; onSettle?: () => void; onForeign?: (feed: TurnFeed) => void },
  ): TurnWait {
    const fresh = (): Settled => ({ replies: [], approvals: [], apps: [], deliveries: [] })
    let result = fresh()
    let pending = 0
    /** Lines sent into the turn that it has not read yet, and how many messages it has read (the first started it). */
    const steered: string[] = []
    const read = new Set<string>()
    /** The turn being read, once its `turn.created` was seen; without one (a stream that never names turns) everything counts. */
    let turn: { id: string; events: RoomTurnEvent[]; user: boolean } | undefined
    /** A turn that was not ours ended: ignore frames until the next one is created. */
    let between = false
    /** Approval ids already written to the room, so a repeated status frame cannot duplicate the card line. */
    const seen = new Set<string>()
    let done!: (value: Settled) => void
    let fail!: (error: unknown) => void
    const promise = new Promise<Settled>((resolve, reject) => { done = resolve; fail = reject })
    // The limit can expire while the turn is still being sent, before anyone awaits this; the caller still sees it.
    promise.catch(() => undefined)
    /** The feed's own stop; set once `attach` returns (a feed replays its frames while attaching). */
    let detach: () => void = () => undefined
    let over = false
    const dispose = (): void => { over = true; detach() }
    const expire = (): void => {
      stopTimers()
      dispose()
      fail(new Error('room turn timed out'))
    }
    const quietMs = this.#deps.timeoutMs ?? options.quietMs ?? 300_000
    let timer = setTimeout(expire, quietMs)
    const cap = setTimeout(expire, this.#deps.maxTurnMs ?? 3_600_000)
    function stopTimers(): void { clearTimeout(timer); clearTimeout(cap) }
    // An open approval card is the user's to answer: wait longer, and start over when it is answered.
    const restart = (ms: number): void => { clearTimeout(timer); timer = setTimeout(expire, ms) }
    const onEvent = (event: RoomTurnEvent): void => {
      // Any frame is a sign of life: the quiet limit starts over (an open card keeps its longer wait).
      if (pending === 0) restart(quietMs)
      if (event.type === 'agent.session.turn.created') {
        const id = (event as { turn?: { id?: string } }).turn?.id
        result = fresh()
        pending = 0
        between = false
        turn = id === undefined ? undefined : { id, events: [], user: false }
      }
      if (between) return
      if (turn !== undefined) {
        turn.events.push(event)
        if (isUserMessage(event)) turn.user = true
      }
      if (isUserMessage(event)) {
        read.add(event.item?.id ?? `line ${String(read.size)}`)
        const line = read.size > 1 ? steered.shift() : undefined
        if (line !== undefined) {
          // What was said so far answers the line before.
          for (const one of [...result.replies, ...result.apps]) one.replyTo ??= result.replyTo ?? STARTED_BY
          result.replyTo = line
        }
      }
      // A tool call is announced as `added` (it waits for its output); its result and replies as `done`.
      if (event.type === 'agent.session.turn.item.added') {
        collectApp(result, event)
        collectDelivery(result, event)
        const last = result.replies.at(-1)
        if (event.item?.type === 'function_call' && last !== undefined) last.working = true
      }
      if (event.type === 'agent.session.item.done' || event.type === 'agent.session.turn.item.done') {
        collectApp(result, event)
        collectDelivery(result, event)
        const item = assistantItem(event)
        if (item !== undefined && item.text.length > 0) {
          const last = result.replies.at(-1)
          if (last?.working === true || (last !== undefined && last.itemId === item.itemId)) result.replies.pop()
          result.replies.push({ text: item.text, ...(item.itemId === undefined ? {} : { itemId: item.itemId }) })
        }
      }
      // Every status frame carries the session's current actions. An answered card
      // comes back as `in_progress` with none, so this is what clears `pending`;
      // waiting only on `requires_action` would leave the turn open forever.
      if (event.session !== undefined) {
        const approvals = (event.session.required_actions ?? []).filter(action => action.type === 'approval' && action.id !== undefined)
        pending = approvals.length
        for (const action of approvals) {
          if (seen.has(action.id!)) continue
          seen.add(action.id!)
          // One line per approval of the session, whichever frame shows it first.
          if (!this.#followUps.claimApproval(options.sessionId, action.id!)) { result.approvals.push({ id: action.id!, prompt: action.prompt ?? '' }); continue }
          result.approvals.push({ id: action.id!, prompt: action.prompt ?? '' })
          void onApproval({ id: action.id!, prompt: action.prompt ?? '' }).catch(() => undefined)
        }
        if (event.type === 'agent.session.requires_action') {
          restart(pending > 0 ? this.#deps.approvalTimeoutMs ?? 1_800_000 : quietMs)
        }
      }
      // Idle while a card is open is a pause, not the end of the turn.
      const paused = event.type === 'agent.session.idle' || event.type === 'agent.session.turn.completed'
      if (settles(event) && !(pending > 0 && paused)) {
        if (options.mode === 'room' && turn !== undefined && !turn.user) {
          // A turn nobody here sent (the result of work handed over): it is not this turn's answer.
          options.onForeign?.(endedFeed(turn.id, turn.events))
          result = fresh()
          turn = undefined
          between = true
          pending = 0
          return
        }
        const error = event.type === 'agent.session.turn.failed' ? event.turn?.error?.message : undefined
        if (error) result.error = error
        stopTimers()
        options.onSettle?.()
        dispose()
        done(result)
      }
    }
    detach = attach(onEvent)
    if (over) detach()
    const wrappedDispose = (): void => { stopTimers(); dispose() }
    return { promise, dispose: wrappedDispose, steered: (messageId) => { steered.push(messageId) }, get needsYou() { return pending > 0 } }
  }

  /**
   * Store a turn the room did not send (the result of work the bot handed over) as a new bot line, under the room's
   * lock. The caller has claimed the turn, so it is stored once. A user line that arrives meanwhile queues and is sent after it.
   */
  #capture(chat: FollowedChat, feed: TurnFeed): Promise<void> {
    const { owner, roomId, botId, sessionId } = chat
    const generation = this.#generation(roomId)
    return this.#chain(roomId, async () => {
      let wait: TurnWait | undefined
      let failed = false
      try {
        // A deleted chat or bot has nobody to tell.
        const room = await getRoom(this.#deps.store, owner, roomId)
        if (room === undefined || !room.member_bot_ids.includes(botId) || await getBot(this.#deps.store, owner, botId) === undefined) {
          this.#followUps.stop(sessionId)
          return
        }
        if (this.#generation(roomId) !== generation) return
        await setRoomBusy(this.#deps.store, owner, roomId, true)
        await setLivePresence(this.#deps.store, owner, botId, 'working')
        // The room shows a reply right after the user line it answers, so the late result goes after the latest line
        // the bot has been given, not after the one that started the work (that would put it above what came since).
        const replyTo = await this.#latestSentLine(owner, roomId) ?? chat.replyTo
        wait = this.#waitForTurn(feed.attach, this.#approvalLine({ ...chat, replyTo }), { mode: 'follow', sessionId })
        const result = await wait.promise
        if (this.#generation(roomId) !== generation) return
        await this.#storeTurn(owner, roomId, botId, sessionId, result, replyTo)
      } catch (error: unknown) {
        if (this.#generation(roomId) === generation) {
          failed = true
          this.#deps.logger?.warn(`room ${roomId} follow-up failed: ${String(error)}`)
          const name = (await getBot(this.#deps.store, owner, botId))?.name ?? 'the bot'
          const detail = error instanceof Error ? error.message : String(error)
          await appendRoomMessage(this.#deps.store, owner, roomId, {
            author: { kind: 'bot', bot_id: botId },
            role: 'activity',
            text: `${name} could not finish reporting the result: ${detail}`,
            session_id: sessionId,
            reply_to: chat.replyTo,
          }).catch(() => undefined)
        }
      } finally {
        wait?.dispose()
        if (this.#generation(roomId) === generation) {
          if (wait?.needsYou === true && !failed) await setLivePresence(this.#deps.store, owner, botId, 'needs_you').catch(() => undefined)
          // Nobody follows the chat: `#followFinished` will not reset the presence this capture set to working.
          else if (!this.#followUps.isFollowing(sessionId)) await this.#followFinished(chat)
          await setRoomBusy(this.#deps.store, owner, roomId, false).catch(() => undefined)
          // Do not await: the next turn is chained on this one's lock.
          void this.replay(owner, roomId).catch((error: unknown) => {
            this.#deps.logger?.warn(`room ${roomId} queued replay failed: ${String(error)}`)
          })
        }
      }
    })
  }

  /** @returns the id of the newest user line that is not waiting in the queue. */
  async #latestSentLine(owner: OwnerId, roomId: string): Promise<string | undefined> {
    const messages = await listRoomMessages(this.#deps.store, owner, roomId)
    return messages.findLast(message => message.role === 'user' && message.queued !== true)?.id
  }

  /** Set a followed bot's presence; a deleted bot has none to set. */
  async #presence(chat: FollowedChat, presence: 'needs_you' | 'working' | 'available'): Promise<void> {
    try {
      await setLivePresence(this.#deps.store, chat.owner, chat.botId, presence)
    } catch (error: unknown) {
      this.#deps.logger?.warn(`room ${chat.roomId} presence not set: ${String(error)}`)
    }
  }

  /** Following ended: the bot has nothing more to report. */
  async #followFinished(chat: FollowedChat): Promise<void> {
    try {
      const bot = await getBot(this.#deps.store, chat.owner, chat.botId)
      if (bot?.presence === 'working') await setLivePresence(this.#deps.store, chat.owner, chat.botId, 'available')
    } catch (error: unknown) {
      this.#deps.logger?.warn(`room ${chat.roomId} presence not reset: ${String(error)}`)
    }
  }

  /** Writes the turn's assistant reply to the transcript, tied to the line it answers. */
  async #storeTurn(owner: OwnerId, roomId: string, botId: string, sessionId: string, result: Settled, startedBy: string): Promise<void> {
    // A line sent into the running turn takes over: what comes after it is its answer.
    const triggerMessageId = result.replyTo ?? startedBy
    const lineOf = (line: string | undefined): string => line === STARTED_BY ? startedBy : line ?? triggerMessageId
    // Mini apps the bot showed stay in the chat: one `app` line each, before the reply.
    for (const app of result.apps) {
      if (app.appId === undefined) continue
      if (app.html === '') {
        const saved = await this.#deps.store.appEdits.get(owner, sessionId, app.appId)
        if (saved === undefined) continue
        Object.assign(app, { title: saved.title, kind: saved.kind, html: saved.html })
      }
      await appendRoomMessage(this.#deps.store, owner, roomId, {
        author: { kind: 'bot', bot_id: botId },
        role: 'app',
        text: JSON.stringify({ app_id: app.appId, title: app.title, kind: app.kind, html: app.html }),
        session_id: sessionId,
        reply_to: lineOf(app.replyTo),
        ...(app.itemId !== undefined ? { item_id: app.itemId } : {}),
      })
    }
    for (const reply of result.replies) {
      await appendRoomMessage(this.#deps.store, owner, roomId, {
        author: { kind: 'bot', bot_id: botId },
        role: 'assistant',
        text: reply.text,
        session_id: sessionId,
        reply_to: lineOf(reply.replyTo),
        ...(reply.itemId !== undefined ? { item_id: reply.itemId } : {}),
      })
    }
    await this.#storeDeliveries(owner, roomId, botId, sessionId, result, triggerMessageId)
    // A model call that failed ends the turn without an answer: the chat says why.
    if (result.error !== undefined) {
      const name = (await getBot(this.#deps.store, owner, botId))?.name ?? 'the bot'
      await appendRoomMessage(this.#deps.store, owner, roomId, {
        author: { kind: 'bot', bot_id: botId },
        role: 'activity',
        text: `${name} could not finish this turn: ${result.error}`,
        session_id: sessionId,
        reply_to: triggerMessageId,
      })
    }
  }

  /** Delivered files and published sites follow the reply that talks about them. */
  async #storeDeliveries(owner: OwnerId, roomId: string, botId: string, sessionId: string, result: Settled, triggerMessageId: string): Promise<void> {
    const append = (role: 'files' | 'site', body: unknown) => appendRoomMessage(this.#deps.store, owner, roomId, {
      author: { kind: 'bot', bot_id: botId },
      role,
      text: JSON.stringify(body),
      session_id: sessionId,
      reply_to: triggerMessageId,
    })
    const answered = result.deliveries.filter(delivery => delivery.output !== undefined)
    const presents = answered.filter(delivery => delivery.tool === 'present')
    if (presents.length > 0) {
      const workspace = await this.#deps.workspaceOf?.(sessionId)
      // One line per turn; a file presented again keeps its latest description.
      const files = new Map(presents.flatMap(delivery => presentedFiles(delivery.args, delivery.output!, workspace)).map(file => [file.path, file]))
      if (files.size > 0) await append('files', { files: [...files.values()] })
    }
    for (const delivery of answered) {
      if (delivery.tool !== 'publish_site') continue
      const site = parsed(delivery.output) as { url?: unknown } | undefined
      if (typeof site?.url === 'string') await append('site', site)
    }
  }

  /** Starts the next queued line, if any, after the current turn ends. */
  replay(owner: OwnerId, roomId: string): Promise<void> {
    const active = this.#replays.get(roomId)
    if (active !== undefined) {
      // A turn can finish while this replay is draining; run it once more after
      // the current pass so a line queued in that window is not missed.
      active.again = true
      return active.promise
    }
    const state = { promise: Promise.resolve(), again: false }
    state.promise = (async () => {
      do {
        state.again = false
        await this.#replayNow(owner, roomId)
      } while (state.again)
    })().finally(() => {
      if (this.#replays.get(roomId) === state) this.#replays.delete(roomId)
    })
    this.#replays.set(roomId, state)
    return state.promise
  }

  /** One replay pass: drain and dispatch every line waiting for an idle room. */
  async #replayNow(owner: OwnerId, roomId: string): Promise<void> {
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
        // A line for a coding tool goes to the tool as it would have if the bot had been free (no bot turn, no model cost).
        const direct = await this.#deps.direct?.(owner, room, message)
        if (direct !== undefined) {
          void direct.done.catch(() => undefined)
          continue
        }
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
    this.#live.delete(roomId)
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
