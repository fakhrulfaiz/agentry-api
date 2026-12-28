/**
 * Owner-scoped HTTP routes for rooms, their transcript and room controls.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { getBot } from '../bot-records.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import type { WireProjector } from '../history/projector.ts'
import { RoomQueueError, queueRoomLine } from '../room-queue.ts'
import {
  RoomInputError,
  appendRoomMessage,
  createRoom,
  deleteRoom,
  renameRoom,
  setRoomComputer,
  getRoom,
  listRoomMessages,
  listRooms,
  respondersFor,
  setRoomBusy,
  stopRoom,
  titleRoom,
} from '../room-routing.ts'
import type { RoomDirect } from '../room-direct.ts'
import { parsePage, parseScreen } from '../room-page.ts'
import type { RoomTurnsLike } from '../room-turns.ts'
import type { Store } from '../store/store.ts'
import type { OAISessionItem, Room, RoomFile, RoomMessage } from '../types.ts'
import type { GatewayHost } from './host.ts'
import { previewRoomRewind, rewindRoom, type RoomRewindHost } from './room-rewind.ts'

/** @returns a 400 for room input errors, else false. */
function rejectInput(res: ServerResponse, error: unknown): boolean {
  if (error instanceof AgentsApiRequestError) {
    writeRequestError(res, error)
    return true
  }
  if (!(error instanceof RoomInputError) && !(error instanceof RoomQueueError)) throw error
  badRequest(res, error.message)
  return true
}

/** @returns the public room shape, without the internal owner id. */
function roomWire(room: Room): Omit<Room, 'owner_id'> {
  const out: Record<string, unknown> = { ...room }
  delete out.owner_id
  out.computer = room.computer ?? null
  return out as Omit<Room, 'owner_id'>
}

/** Rooms and room turns. */
export class RoomRoutes {
  constructor(
    private readonly host: Pick<GatewayHost, 'store' | 'ctx' | 'schedule' | 'ingest' | 'outside'> & RoomRewindHost,
    private readonly turns: RoomTurnsLike,
    private readonly discardSession: (owner: OwnerId, sessionId: string) => Promise<void>,
  ) {}

  /** Coding mentions (`@codex ...`) go straight to the tool; set once the coding routes exist. */
  #direct: RoomDirect | undefined

  useDirect(direct: RoomDirect): void {
    this.#direct = direct
  }

  async rename(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    if (typeof body.name !== 'string' && body.computer === undefined) {
      badRequest(res, 'Field "name" is required')
      return
    }
    try {
      const id = routeParam(params, 'room_id')
      let room: Room | undefined
      if (body.computer !== undefined) room = await setRoomComputer(this.host.store, owner, id, body.computer)
      if (typeof body.name === 'string') room = await renameRoom(this.host.store, owner, id, body.name)
      if (room === undefined) notFound(res, 'Room not found')
      else json(res, 200, this.#wire(room))
    } catch (error) {
      rejectInput(res, error)
    }
  }

  /** Delete a chat and its sessions. A chat that a routine still posts into is kept. */
  async delete(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'room_id')
    if (await getRoom(this.host.store, owner, id) === undefined) {
      notFound(res, 'Room not found')
      return
    }
    const sessions = (await this.host.store.sessions.list({ owner, metadata: { room_id: id }, limit: 1_000 })).data
    const ids = new Set(sessions.map(row => row.id))
    const routines = await this.host.schedule()?.catalog() ?? []
    if (routines.some(entry => 'sessionId' in entry.target && ids.has(entry.target.sessionId))) {
      json(res, 409, { error: { type: 'invalid_request_error', code: 'chat_has_routines', message: 'A routine still posts into this chat. Delete the routine first.' } })
      return
    }
    await this.turns.cancel(owner, id)
    this.turns.forget?.(id)
    await deleteRoom(this.host.store, owner, id)
    for (const sessionId of ids) await this.discardSession(owner, sessionId)
    json(res, 200, { id, object: 'room.deleted', deleted: true })
  }

  /** Starts responders in order; `@everyone` is never run in parallel. */
  #startTurns(owner: OwnerId, roomId: string, botIds: string[], messageId: string): void {
    void (async () => {
      for (const botId of botIds) {
        try {
          await this.turns.run(owner, roomId, botId, messageId)
        } catch (error) {
          this.host.ctx.logger.warn(`room ${roomId} turn failed: ${String(error)}`)
        }
      }
    })()
  }

  async list(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    listQuery(url)
    json(res, 200, { object: 'list', data: (await listRooms(this.host.store, owner)).map(room => this.#wire(room)) })
  }

  async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const room = await getRoom(this.host.store, owner, routeParam(params, 'room_id'))
    if (room === undefined) {
      notFound(res, 'Room not found')
      return
    }
    json(res, 200, this.#wire(room))
  }

  /** A persisted busy flag with no in-memory turn (an API restart) is stale; report the room idle. */
  #wire(room: Room): Omit<Room, 'owner_id'> {
    return roomWire(this.turns.isRunning(room.id) ? room : { ...room, busy: false })
  }

  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    const members = body.member_bot_ids
    if (!Array.isArray(members) || !members.every(id => typeof id === 'string')) {
      badRequest(res, 'Field "member_bot_ids" must be an array of bot ids')
      return
    }
    try {
      const room = await createRoom(this.host.store, owner, {
        ...(typeof body.kind === 'string' ? { kind: body.kind as 'dm' } : {}),
        ...(typeof body.name === 'string' || body.name === null ? { name: body.name } : {}),
        member_bot_ids: members,
        ...(body.place === undefined || body.place === null ? {} : { place: body.place as 'app' }),
      })
      json(res, 200, roomWire(room))
    } catch (error) {
      rejectInput(res, error)
    }
  }

  async listMessages(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'room_id')
    if (await getRoom(this.host.store, owner, id) === undefined) {
      notFound(res, 'Room not found')
      return
    }
    json(res, 200, { object: 'list', data: await listRoomMessages(this.host.store, owner, id) })
  }

  /** `GET /rooms/{id}/rewind?message_id=`: what going back to before that line would take. */
  async getRewind(res: ServerResponse, url: URL, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const room = await getRoom(this.host.store, owner, routeParam(params, 'room_id'))
    if (room === undefined) return notFound(res, 'Room not found')
    const messageId = url.searchParams.get('message_id')
    if (messageId === null || messageId === '') return badRequest(res, 'Parameter "message_id" is needed')
    const botId = room.member_bot_ids[0]
    const agent = botId === undefined ? undefined : await this.host.store.agents.get(owner, botId)
    const preview = await previewRoomRewind(this.host, owner, room, messageId, { isRunning: this.turns.isRunning(room.id), isSupported: agent === undefined || this.host.outside.refusal(agent, 'files') === undefined })
    if (preview === undefined) return notFound(res, 'There is no such message to go back to.')
    json(res, 200, preview)
  }

  async postMessage(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'room_id')
    const room = await getRoom(this.host.store, owner, id)
    if (room === undefined) {
      notFound(res, 'Room not found')
      return
    }
    const body = await readBody(req)
    if (typeof body.text !== 'string') {
      badRequest(res, 'Field "text" is required')
      return
    }
    const ids: unknown = body.files ?? []
    if (!Array.isArray(ids) || !ids.every((one): one is string => typeof one === 'string')) {
      badRequest(res, 'Field "files" must be a list of file ids')
      return
    }
    const rewind = body.rewind as { message_id?: unknown; restore_files?: unknown; force?: unknown } | undefined | null
    if (rewind != null && (typeof rewind !== 'object' || typeof rewind.message_id !== 'string' || [rewind.restore_files, rewind.force].some(flag => flag !== undefined && typeof flag !== 'boolean'))) {
      badRequest(res, 'Field "rewind" needs "message_id", with "restore_files" and "force" as booleans')
      return
    }
    const botId = room.member_bot_ids[0]
    const agent = ids.length === 0 || botId === undefined ? undefined : await this.host.store.agents.get(owner, botId)
    const refusal = agent === undefined ? undefined : this.host.outside.refusal(agent, 'files')
    try {
      if (refusal !== undefined) throw refusal
      const files = (await this.host.ingest.validate(owner, ids)).map(row => ({ id: row.id, name: row.name, media_type: row.mediaType, bytes: row.bytes }))
      const page = parsePage(body.page)
      const screen = parseScreen(body.screen)
      let kept: RoomFile[] = []
      if (rewind != null) {
        if (this.turns.isRunning(id)) throw new AgentsApiRequestError('Wait until the chat has finished.', 409, 'turn_running')
        // Work the bot handed over before must not answer into what follows.
        this.turns.forget?.(id)
        kept = await rewindRoom(this.host, owner, room, rewind as { item_id: string; message_id: string; restore_files?: boolean; force?: boolean }, body.text)
      }
      const message = await appendRoomMessage(this.host.store, owner, id, { author: { kind: 'you' }, text: body.text, files: [...kept, ...files], ...(page === undefined ? {} : { page }), ...(screen === undefined ? {} : { screen }) })
      if (message === undefined) {
        notFound(res, 'Room not found')
        return
      }
      await titleRoom(this.host.store, owner, id, body.text.trim() === '' ? files[0]?.name ?? '' : body.text)
      // A persisted busy flag without an in-memory turn is stale (an API restart or a
      // failed start), so it must not keep every new line queued forever.
      const running = this.turns.isRunning(id)
      if (room.busy && running) {
        await queueRoomLine(this.host.store, owner, id, message.id)
        json(res, 200, { responders: [], queued: true, ambiguous: false, message })
        // The turn may have ended between the `busy` read and the queue write; if so,
        // its replay ran on an empty queue. Wake the queue again to be sure.
        void this.turns.replay(owner, id).catch((error: unknown) => {
          this.host.ctx.logger.warn(`room ${id} queued replay failed: ${String(error)}`)
        })
        return
      }
      if (room.busy) await setRoomBusy(this.host.store, owner, id, false)
      // A message that starts with a coding tool goes to it, with no bot turn.
      const direct = await this.#direct?.handle(owner, room, message)
      if (direct !== undefined) {
        json(res, 200, { responders: [], queued: false, ambiguous: false, message })
        void direct.done
        return
      }
      const route = respondersFor(room)
      json(res, 200, { responders: route.botIds, queued: false, ambiguous: route.ambiguous, message })
      if (!route.ambiguous && route.botIds.length > 0) this.#startTurns(owner, id, route.botIds, message.id)
    } catch (error) {
      rejectInput(res, error)
    }
  }

  /** A queued line goes into the running turn; `sent: false` means it waits as before (the turn just ended, or a card is open). */
  async sendNow(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'room_id')
    const messageId = routeParam(params, 'message_id')
    const room = await getRoom(this.host.store, owner, id)
    const line = room === undefined ? undefined : await this.host.store.roomMessages.get(owner, messageId)
    if (room === undefined || line === undefined || line.room_id !== id || line.role !== 'user') {
      notFound(res, 'Message not found')
      return
    }
    // A line for another agent (`@codex ...`, or a bot that runs on one) is never for the bot's own model.
    const forAgent = await this.#direct?.takes(owner, room, line) === true
    const sent = !forAgent && await this.turns.sendNow?.(owner, id, messageId) === true
    json(res, 200, { id: messageId, object: 'room.message.sent', sent })
  }

  async stop(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'room_id')
    const result = await stopRoom(this.host.store, owner, id)
    if (result === undefined) {
      notFound(res, 'Room not found')
      return
    }
    await this.turns.cancel(owner, id)
    json(res, 200, { id: result.room.id, object: 'room.stopped', stopped: true, queued: result.queued, room: roomWire(result.room) })
    void this.turns.replay(owner, id).catch((error: unknown) => {
      this.host.ctx.logger.warn(`room ${id} queued replay failed: ${String(error)}`)
    })
  }
}

/**
 * Pick the final answer of a completed scheduled turn only when its prompt came from a schedule.
 * @param projector - live projection of the schedule's idle session.
 * @param turnId - turn that just ended, captured before the projector clears it.
 * @returns trimmed answer text, or `undefined` for a quiet or non-scheduled turn.
 */
export function roomScheduleResultOf(
  projector: Pick<WireProjector, 'items' | 'turns'>,
  turnId: string | undefined,
): string | undefined {
  if (turnId === undefined) return undefined
  if (projector.turns.find(turn => turn.id === turnId)?.status !== 'completed') return undefined
  const messages = projector.items.filter(
    (item): item is Extract<OAISessionItem, { type: 'message' }> => item.type === 'message' && item.turn_id === turnId,
  )
  if (!messages.some(item => item.role === 'user' && item.source === 'schedule')) return undefined
  return messages
    .filter(item => item.role === 'assistant')
    .flatMap(item => item.content.flatMap(part => part.type === 'output_text' ? [part.text] : []))
    .map(text => text.trim())
    .filter(text => text.length > 0)
    .at(-1)
}

/**
 * Post one scheduled answer into its room. Quiet runs and rooms that no longer include the bot stay silent.
 * @param store - owner-scoped store.
 * @param owner - room owner.
 * @param input - delivery target already stored on the schedule's session.
 * @returns the transcript line, or `undefined` when nothing was posted.
 */
export async function deliverRoomScheduleResult(store: Store, owner: OwnerId, input: {
  room_id: string
  bot_id: string
  session_id: string
  text: string
}): Promise<RoomMessage | undefined> {
  const text = input.text.trim()
  if (text === '') return undefined
  const room = await getRoom(store, owner, input.room_id)
  if (room === undefined || !room.member_bot_ids.includes(input.bot_id)) return undefined
  // A deleted bot's schedule may still fire; it must never post into a room.
  if (await getBot(store, owner, input.bot_id) === undefined) return undefined
  return await appendRoomMessage(store, owner, input.room_id, {
    author: { kind: 'bot', bot_id: input.bot_id },
    role: 'assistant',
    text,
    session_id: input.session_id,
  })
}

/** @returns the room record for callers that need its resolved type. */
export type ResolvedRoom = Room
