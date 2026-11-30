/**
 * Owner-scoped HTTP routes for rooms, their transcript and room controls.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { getBot } from '../bot-records.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam } from '../http.ts'
import type { WireProjector } from '../history/projector.ts'
import { RoomQueueError, queueRoomLine } from '../room-queue.ts'
import {
  RoomInputError,
  appendRoomMessage,
  createRoom,
  getRoom,
  listRoomMessages,
  listRooms,
  respondersFor,
  stopRoom,
} from '../room-routing.ts'
import type { RoomTurnsLike } from '../room-turns.ts'
import type { Store } from '../store/store.ts'
import type { BotProfile, OAISessionItem, Room, RoomMessage } from '../types.ts'
import type { GatewayHost } from './host.ts'

/** @returns a 400 for room input errors, else false. */
function rejectInput(res: ServerResponse, error: unknown): boolean {
  if (!(error instanceof RoomInputError) && !(error instanceof RoomQueueError)) throw error
  badRequest(res, error.message)
  return true
}

/** @returns the public room shape, without the internal owner id. */
function roomWire(room: Room): Omit<Room, 'owner_id'> {
  const out: Record<string, unknown> = { ...room }
  delete out.owner_id
  return out as Omit<Room, 'owner_id'>
}

/** Rooms and room turns. */
export class RoomRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'store' | 'ctx'>, private readonly turns: RoomTurnsLike) {}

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
    json(res, 200, { object: 'list', data: (await listRooms(this.host.store, owner)).map(roomWire) })
  }

  async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const room = await getRoom(this.host.store, owner, routeParam(params, 'room_id'))
    if (room === undefined) {
      notFound(res, 'Room not found')
      return
    }
    json(res, 200, roomWire(room))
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
        ...(body.kind === 'dm' || body.kind === 'group' ? { kind: body.kind } : {}),
        ...(typeof body.name === 'string' || body.name === null ? { name: body.name } : {}),
        ...(body.responder_mode === 'mentions' || body.responder_mode === 'lead' || body.responder_mode === 'everyone'
          ? { responder_mode: body.responder_mode } : {}),
        ...(typeof body.lead_bot_id === 'string' ? { lead_bot_id: body.lead_bot_id } : {}),
        member_bot_ids: members,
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
    try {
      const message = await appendRoomMessage(this.host.store, owner, id, { author: { kind: 'you' }, text: body.text })
      if (message === undefined) {
        notFound(res, 'Room not found')
        return
      }
      if (room.busy) {
        await queueRoomLine(this.host.store, owner, id, message.id)
        json(res, 200, { responders: [], queued: true, ambiguous: false, message })
        return
      }
      const members = (await Promise.all(room.member_bot_ids.map(botId => getBot(this.host.store, owner, botId))))
        .filter((bot): bot is BotProfile => bot !== undefined)
      const route = respondersFor(room, body.text, members)
      json(res, 200, { responders: route.botIds, queued: false, ambiguous: route.ambiguous, message })
      if (!route.ambiguous && route.botIds.length > 0) this.#startTurns(owner, id, route.botIds, message.id)
    } catch (error) {
      rejectInput(res, error)
    }
  }

  async handoff(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'room_id')
    const body = await readBody(req)
    if (typeof body.target_bot_id !== 'string' || body.target_bot_id === '') {
      badRequest(res, 'Field "target_bot_id" is required')
      return
    }
    try {
      const current = await getRoom(this.host.store, owner, id)
      if (current === undefined) {
        notFound(res, 'Room not found')
        return
      }
      const room = await this.turns.handoff(
        owner,
        id,
        current.active_bot_id ?? current.lead_bot_id ?? '',
        body.target_bot_id,
        typeof body.note === 'string' ? body.note : '',
      )
      json(res, 200, roomWire(room))
    } catch (error) {
      rejectInput(res, error)
    }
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
