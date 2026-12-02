/**
 * Room records, durable transcript lines, and explicit responder routing.
 *
 * Routing is deterministic: shared or partial names refuse to answer, `@everyone`
 * is an ordered list, and a normal line has one responder chosen by the room's
 * active bot or responder mode. Bots never gain authority from room text.
 */

import { randomUUID } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import { getBot } from './bot-records.ts'
import type { Store } from './store/store.ts'
import type { Room, RoomMessage, RoomMessageAuthor, RoomMessageRole } from './types.ts'
import { countRoomQueue } from './room-queue.ts'

const ROOM_LIMIT = 200
const MESSAGE_LIMIT = 500
const MESSAGE_MAX_BYTES = 20_000

/** Invalid room input, with a message the caller can act on. */
export class RoomInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RoomInputError'
  }
}

/** @returns an ISO timestamp; room wire timestamps are strings. */
function now(): string {
  return new Date().toISOString()
}

/** @returns text cut to a byte budget without leaving a partial UTF-8 character. */
function boundBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= max) return text
  return bytes.subarray(0, max).toString('utf8').replace(/\uFFFD$/u, '')
}

/** @returns the one bot of a 1:1 chat; a line always runs the chat's bot. */
export function respondersFor(room: Room): { botIds: string[]; ambiguous: boolean } {
  return { botIds: room.member_bot_ids.slice(0, 1), ambiguous: false }
}

/** @returns the owner's rooms, newest first. */
export async function listRooms(store: Store, owner: OwnerId): Promise<Room[]> {
  return (await store.rooms.list(owner, { limit: ROOM_LIMIT })).data.filter(room => room.kind === 'dm')
}

/** @returns the owner's room, or `undefined` for a missing or foreign id. */
export async function getRoom(store: Store, owner: OwnerId, id: string): Promise<Room | undefined> {
  const room = await store.rooms.get(owner, id)
  return room?.kind === 'dm' ? room : undefined
}

/** Create a bot's 1:1 chat. Group rooms are not supported. The source agents are never changed. */
export async function createRoom(store: Store, owner: OwnerId, input: {
  kind?: Room['kind']
  name?: string | null
  member_bot_ids: string[]
}): Promise<Room> {
  if (input.kind !== undefined && input.kind !== 'dm') throw new RoomInputError('only 1:1 chats are supported')
  const members = [...new Set(input.member_bot_ids)]
  if (members.length !== 1) throw new RoomInputError('a chat needs exactly one bot')
  const botId = members[0]!
  if (await getBot(store, owner, botId) === undefined) throw new RoomInputError(`bot "${botId}" not found`)
  const at = now()
  const room: Room = {
    id: `room_${randomUUID().replaceAll('-', '')}`,
    object: 'room',
    owner_id: owner,
    kind: 'dm',
    name: input.name ?? null,
    responder_mode: 'lead',
    lead_bot_id: botId,
    member_bot_ids: members,
    active_bot_id: botId,
    busy: false,
    created_at: at,
    updated_at: at,
  }
  return store.rooms.create(owner, room)
}

/** @returns the bot's 1:1 chat, creating it when it does not exist. */
export async function ensureBotChat(store: Store, owner: OwnerId, botId: string): Promise<{ room: Room; created: boolean }> {
  const existing = (await listRooms(store, owner)).find(room => room.member_bot_ids.length === 1 && room.member_bot_ids[0] === botId)
  if (existing !== undefined) return { room: existing, created: false }
  return { room: await createRoom(store, owner, { member_bot_ids: [botId] }), created: true }
}

/** @returns the newest transcript lines for a room, oldest first. */
export async function listRoomMessages(store: Store, owner: OwnerId, roomId: string, limit = MESSAGE_LIMIT): Promise<RoomMessage[]> {
  const page = await store.roomMessages.list(owner, { limit: 2_000, order: 'asc' })
  return page.data.filter(message => message.room_id === roomId).slice(-limit)
}

/** Append one line to a room transcript. @returns `undefined` for a foreign room. */
export async function appendRoomMessage(store: Store, owner: OwnerId, roomId: string, input: {
  author: RoomMessageAuthor
  text: string
  role?: RoomMessageRole
  session_id?: string | null
  item_id?: string
}): Promise<RoomMessage | undefined> {
  if (await getRoom(store, owner, roomId) === undefined) return undefined
  const text = boundBytes(input.text, MESSAGE_MAX_BYTES)
  if (text.trim().length === 0) throw new RoomInputError('a room line must not be empty')
  const role = input.role ?? (input.author.kind === 'you' ? 'user' : 'assistant')
  const message: RoomMessage = {
    id: `msg_${randomUUID().replaceAll('-', '')}`,
    object: 'room.message',
    room_id: roomId,
    author: input.author,
    role,
    text,
    session_id: input.session_id ?? null,
    ...(input.item_id !== undefined ? { item_id: input.item_id } : {}),
    created_at: now(),
  }
  return store.roomMessages.create(owner, message)
}

/** @returns whether the room was found; used by the turn engine and Stop. */
export async function setRoomBusy(store: Store, owner: OwnerId, id: string, busy: boolean): Promise<boolean> {
  const room = await getRoom(store, owner, id)
  if (room === undefined) return false
  await store.rooms.update(owner, id, { ...room, busy, updated_at: now() })
  return true
}

/**
 * End a deleted bot's room membership. An empty room is removed; otherwise a
 * deleted lead falls back to the first remaining member and a deleted active
 * responder is cleared.
 * @returns the rooms that still exist after the cleanup.
 */
export async function removeBotFromRooms(store: Store, owner: OwnerId, botId: string): Promise<Room[]> {
  const changed: Room[] = []
  for (const room of await listRooms(store, owner)) {
    if (!room.member_bot_ids.includes(botId)) continue
    const members = room.member_bot_ids.filter(id => id !== botId)
    if (members.length === 0) {
      await store.rooms.delete(owner, room.id)
      continue
    }
    const lead = room.lead_bot_id === botId || !members.includes(room.lead_bot_id ?? '') ? members[0]! : room.lead_bot_id
    const active = room.active_bot_id !== null && members.includes(room.active_bot_id) ? room.active_bot_id : null
    const saved = await store.rooms.update(owner, room.id, { ...room, member_bot_ids: members, lead_bot_id: lead, active_bot_id: active, updated_at: now() })
    if (saved !== undefined) changed.push(saved)
  }
  return changed
}

/**
 * Cancel the in-flight turn only. Queued lines stay in the room queue and are
 * fed to the next turn; the turn engine cancels its DSH handle separately.
 */
export async function stopRoom(store: Store, owner: OwnerId, id: string): Promise<{ room: Room; queued: number } | undefined> {
  const room = await getRoom(store, owner, id)
  if (room === undefined) return undefined
  const queued = await countRoomQueue(store, owner, id)
  const saved = await store.rooms.update(owner, id, { ...room, busy: false, updated_at: now() })
  if (saved === undefined) return undefined
  await appendRoomMessage(store, owner, id, { author: { kind: 'you' }, role: 'activity', text: 'Stopped the current turn.' })
  return { room: saved, queued }
}
