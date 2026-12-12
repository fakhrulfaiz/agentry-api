/**
 * Bot chats stay free while work the bot handed over runs. When the bot's turn ends with delegated work still open,
 * the room follows the chat's session: a turn the room did not send (the result waking the bot) is a follow-up,
 * stored as a new bot line under the room's lock by the code that stores any turn. This module only watches the
 * session and decides who owns each turn; locking, storing and presence stay with the turn engine (`room-turns.ts`).
 *
 * Who owns a turn is decided from the frames alone, so exactly one party stores it:
 * - a turn that holds a user message belongs to the room turn that sent it;
 * - any other turn is a follow-up: captured at once when the room is free (so user lines queue behind it), else
 *   once it ended, after the turn that holds the lock.
 */
import type { OwnerId } from './auth/authenticator.ts'
import type { OpenDelegations } from './delegation/open.ts'
import type { RoomTurnEvent } from './room-turns.ts'

/** The chat a follow-up belongs to. `replyTo` is the room line that started the work last. */
export interface FollowedChat { owner: OwnerId; roomId: string; botId: string; sessionId: string; replyTo: string }

/** One turn's frames: everything so far on `attach`, then each new one, ending with the turn's last frame. */
export interface TurnFeed {
  readonly turnId: string
  /** @returns a function that stops listening. */
  attach(listener: (event: RoomTurnEvent) => void): () => void
}

export interface FollowUpDeps {
  subscribe(sessionId: string, listener: (event: RoomTurnEvent) => void): () => void
  open: Pick<OpenDelegations, 'isOpen' | 'onIdle'>
  /** Whether a turn of the room (or a capture) holds the room's lock. */
  locked(roomId: string): boolean
  /** Whether the session's agent is working (a result that wakes it sets this at once). */
  settling?: ((sessionId: string) => boolean) | undefined
  /** Resolves when the session's agent has nothing left to do; the follow looks again then. */
  whenQuiet?: ((sessionId: string) => Promise<void>) | undefined
  /**
   * Take the room's lock and store what the turn says. Called once per turn; must take the lock before it first
   * awaits, so that a line arriving afterwards queues behind it.
   */
  capture(chat: FollowedChat, feed: TurnFeed): Promise<void>
  /** Write the room line of an approval that arrived between turns. */
  approval(chat: FollowedChat, approval: { id: string; prompt: string }): Promise<void>
  /** The bot needs the owner (an approval is open) or is working again (it was answered). */
  needsYou(chat: FollowedChat, needs: boolean): void
  /** Nothing is open any more and the session is idle: following ended. */
  finished(chat: FollowedChat): void
  warn?: ((message: string) => void) | undefined
}

/** A turn that ended, as a feed that replays all its frames. */
export function endedFeed(turnId: string, events: readonly RoomTurnEvent[]): TurnFeed {
  const frames = [...events]
  return { turnId, attach: (listener) => { for (const event of frames) listener(event); return () => undefined } }
}

/** @returns the id of the turn a frame says is over, else `undefined`. */
function turnEnd(event: RoomTurnEvent): string | undefined {
  if (event.type !== 'agent.session.turn.completed' && event.type !== 'agent.session.turn.failed' && event.type !== 'agent.session.turn.cancelled') return undefined
  return (event as { turn?: { id?: string }; turn_id?: string }).turn?.id ?? (event as { turn_id?: string }).turn_id ?? ''
}

/** @returns whether a frame carries a message the user (not a schedule) sent. */
export function isUserMessage(event: RoomTurnEvent): boolean {
  const item = event.item as { type?: string; role?: string; source?: string } | undefined
  return item?.type === 'message' && item.role === 'user' && item.source !== 'schedule'
}

interface Watched {
  turnId: string
  events: RoomTurnEvent[]
  listeners: Set<(event: RoomTurnEvent) => void>
  user: boolean
  ended: boolean
  captured: boolean
}

interface Follow {
  chat: FollowedChat
  off: () => void
  /** The session is between turns (its last frame was an idle). */
  idle: boolean
  watched?: Watched | undefined
  captures: number
  disarm?: (() => void) | undefined
  /** A look-again after the agent goes quiet is already waiting. */
  rechecking?: boolean | undefined
  /** An approval that arrived between turns is still open, so the bot shows as needing the owner. */
  needsYou?: boolean | undefined
}

/** Turn ids kept per session so none is stored twice. */
const CLAIMED_LIMIT = 200

export class RoomFollowUps {
  readonly #deps: FollowUpDeps
  readonly #follows = new Map<string, Follow>()
  readonly #claimed = new Map<string, Set<string>>()
  readonly #approvals = new Map<string, Set<string>>()

  constructor(deps: FollowUpDeps) {
    this.#deps = deps
  }

  /** Follow the chat's session until nothing is open any more. Calling it again only updates `replyTo`. */
  follow(chat: FollowedChat): void {
    const existing = this.#follows.get(chat.sessionId)
    if (existing !== undefined) {
      existing.chat = chat
      this.#arm(existing)
      return
    }
    const follow: Follow = { chat, off: () => undefined, idle: true, captures: 0 }
    this.#follows.set(chat.sessionId, follow)
    follow.off = this.#deps.subscribe(chat.sessionId, event => { this.#onEvent(follow, event) })
    this.#arm(follow)
  }

  isFollowing(sessionId: string): boolean { return this.#follows.has(sessionId) }

  /**
   * Claim a turn for storing.
   * @returns `false` when the turn was claimed before.
   */
  claim(sessionId: string, turnId: string): boolean {
    let ids = this.#claimed.get(sessionId)
    if (ids === undefined) this.#claimed.set(sessionId, ids = new Set())
    if (ids.has(turnId)) return false
    ids.add(turnId)
    if (ids.size > CLAIMED_LIMIT) ids.delete(ids.values().next().value as string)
    return true
  }

  /**
   * Claim an approval card for storing: one line per approval id of a session, whoever sees it first (a turn being
   * read, or a status frame between turns).
   * @returns `false` when it was claimed before.
   */
  claimApproval(sessionId: string, id: string): boolean {
    let ids = this.#approvals.get(sessionId)
    if (ids === undefined) this.#approvals.set(sessionId, ids = new Set())
    if (ids.has(id)) return false
    ids.add(id)
    if (ids.size > CLAIMED_LIMIT) ids.delete(ids.values().next().value as string)
    return true
  }

  /** Stop following one session. */
  stop(sessionId: string): void {
    const follow = this.#follows.get(sessionId)
    if (follow === undefined) return
    this.#follows.delete(sessionId)
    follow.off()
    follow.disarm?.()
    follow.watched = undefined
  }

  /** Stop following every session of a room. */
  stopRoom(roomId: string): void {
    for (const [sessionId, follow] of [...this.#follows]) if (follow.chat.roomId === roomId) this.stop(sessionId)
  }

  /** Stop following every session of a bot (the bot was deleted). */
  stopBot(owner: string, botId: string): void {
    for (const [sessionId, follow] of [...this.#follows]) if (follow.chat.botId === botId && String(follow.chat.owner) === owner) this.stop(sessionId)
  }

  /** The room's lock was released: end any follow that has nothing left to wait for. */
  check(roomId: string): void {
    for (const follow of [...this.#follows.values()]) if (follow.chat.roomId === roomId) this.#maybeFinish(follow)
  }

  dispose(): void {
    for (const sessionId of [...this.#follows.keys()]) this.stop(sessionId)
  }

  /** Be told when the last open delegation closes (once per wait). */
  #arm(follow: Follow): void {
    if (follow.disarm !== undefined || !this.#deps.open.isOpen(follow.chat.sessionId)) return
    follow.disarm = this.#deps.open.onIdle(follow.chat.sessionId, () => { follow.disarm = undefined; this.#maybeFinish(follow) })
  }

  #maybeFinish(follow: Follow): void {
    const { chat } = follow
    if (this.#follows.get(chat.sessionId) !== follow) return
    this.#arm(follow)
    if (follow.captures > 0 || follow.watched !== undefined || !follow.idle) return
    if (this.#deps.open.isOpen(chat.sessionId) || this.#deps.locked(chat.roomId)) return
    if (this.#deps.settling?.(chat.sessionId) === true) {
      // The agent is still working (its last turn is closing, or a result just woke it): look again when it is quiet.
      if (follow.rechecking !== true && this.#deps.whenQuiet !== undefined) {
        follow.rechecking = true
        void this.#deps.whenQuiet(chat.sessionId).catch(() => undefined).then(() => { follow.rechecking = false; this.#maybeFinish(follow) })
      }
      return
    }
    this.stop(chat.sessionId)
    this.#deps.finished(chat)
  }

  #onEvent(follow: Follow, event: RoomTurnEvent): void {
    if (event.type === 'agent.session.turn.created') {
      follow.idle = false
      const turnId = (event as { turn?: { id?: string } }).turn?.id
      if (turnId === undefined) return
      const watched: Watched = { turnId, events: [event], listeners: new Set(), user: false, ended: false, captured: false }
      follow.watched = watched
      // The room is free, so no user turn can be starting: this one is the result waking the bot.
      if (!this.#deps.locked(follow.chat.roomId)) this.#capture(follow, watched)
      return
    }
    const watched = follow.watched
    // A status frame between turns (an asked bot or agent needs an approval): nobody is reading a turn, so it is stored here.
    if (watched === undefined) this.#between(follow, event)
    if (watched !== undefined) {
      watched.events.push(event)
      if (isUserMessage(event)) watched.user = true
      for (const listener of [...watched.listeners]) listener(event)
      const ended = turnEnd(event)
      if (ended !== undefined && (ended === '' || ended === watched.turnId)) {
        watched.ended = true
        follow.watched = undefined
        // A turn that held a user message is the room turn's; anything else the room had no hand in is a follow-up.
        if (!watched.captured && !watched.user) this.#capture(follow, watched)
        else if (follow.captures === 0) this.#maybeFinish(follow)
      }
    }
    if (event.type === 'agent.session.idle') {
      follow.idle = true
      this.#maybeFinish(follow)
    }
  }

  #between(follow: Follow, event: RoomTurnEvent): void {
    if (event.session === undefined) return
    const { chat } = follow
    const approvals = (event.session.required_actions ?? []).filter(action => action.type === 'approval' && action.id !== undefined)
    for (const action of approvals) {
      if (!this.claimApproval(chat.sessionId, action.id!)) continue
      void this.#deps.approval({ ...chat }, { id: action.id!, prompt: action.prompt ?? '' }).catch((error: unknown) => { this.#deps.warn?.(`room ${chat.roomId} approval line failed: ${String(error)}`) })
    }
    const needs = approvals.length > 0
    if (needs !== (follow.needsYou === true)) {
      follow.needsYou = needs
      this.#deps.needsYou({ ...chat }, needs)
    }
  }

  #capture(follow: Follow, watched: Watched): void {
    watched.captured = true
    const { chat } = follow
    if (!this.claim(chat.sessionId, watched.turnId)) return
    follow.captures += 1
    const feed: TurnFeed = {
      turnId: watched.turnId,
      attach: (listener) => {
        for (const event of [...watched.events]) listener(event)
        if (watched.ended) return () => undefined
        watched.listeners.add(listener)
        return () => { watched.listeners.delete(listener) }
      },
    }
    // `capture` takes the room's lock before it awaits anything.
    const done = this.#deps.capture({ ...chat }, feed)
    void done.catch((error: unknown) => { this.#deps.warn?.(`room ${chat.roomId} follow-up failed: ${String(error)}`) }).finally(() => {
      follow.captures -= 1
      this.#maybeFinish(follow)
    })
  }
}
