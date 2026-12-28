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
import { countRoomQueue, queuedRoomMessageIds } from './room-queue.ts'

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
  place?: Room['place'] | undefined
}): Promise<Room> {
  if (input.place !== undefined && input.place !== 'app') throw new RoomInputError('place can only be "app"')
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
    ...(input.place === undefined ? {} : { place: input.place }),
    created_at: at,
    updated_at: at,
  }
  return store.rooms.create(owner, room)
}

/** @returns the renamed chat, or `undefined` for a missing or foreign id. */
export async function renameRoom(store: Store, owner: OwnerId, id: string, name: string): Promise<Room | undefined> {
  const room = await getRoom(store, owner, id)
  const title = name.trim()
  if (room === undefined) return undefined
  if (title === '' || title.length > 120) throw new RoomInputError('a chat name must be 1 to 120 characters')
  return store.rooms.update(owner, id, { ...room, name: title, updated_at: room.updated_at })
}

/**
 * Set or clear a chat's own computer. `null` uses the bot's.
 * @throws RoomInputError for a bad value or a sandbox that is not the owner's.
 */
export async function setRoomComputer(store: Store, owner: OwnerId, id: string, computer: unknown): Promise<Room | undefined> {
  const room = await getRoom(store, owner, id)
  if (room === undefined) return undefined
  if (computer === null) {
    const { computer: _cleared, ...rest } = room
    return store.rooms.update(owner, id, { ...rest, computer: null })
  }
  const value = computer as { kind?: unknown; environment_id?: unknown; service_id?: unknown }
  if (typeof computer !== 'object' || Array.isArray(computer) || (value.kind !== 'shared' && value.kind !== 'sandbox' && value.kind !== 'server')) {
    throw new RoomInputError('computer.kind must be shared, sandbox or server')
  }
  if (value.kind === 'server' || value.kind === 'shared') return store.rooms.update(owner, id, { ...room, computer: { kind: value.kind, environment_id: null, ...(value.kind === 'shared' && typeof value.service_id === 'string' ? { service_id: value.service_id } : {}) } })
  if (typeof value.environment_id !== 'string') throw new RoomInputError('a sandbox computer needs environment_id')
  const environment = await store.environments.get(owner, value.environment_id)
  if (environment === undefined || (environment.provider !== 'sandbox' && environment.provider !== 'host')) throw new RoomInputError('environment_id must be one of your sandbox environments')
  return store.rooms.update(owner, id, { ...room, computer: { kind: 'sandbox', environment_id: value.environment_id } })
}

/** Remove a chat with its transcript and waiting lines. The bot is not touched. */
export async function deleteRoom(store: Store, owner: OwnerId, id: string): Promise<void> {
  for (const message of await store.roomMessages.forRoom(owner, id, Number.MAX_SAFE_INTEGER)) {
    await store.roomQueue.delete(owner, `queue_${message.id}`)
    await store.roomMessages.delete(owner, message.id)
  }
  await store.rooms.delete(owner, id)
}

function titleFrom(text: string): string {
  const title = text.replace(/\s+/gu, ' ').trim()
  return title.length > 60 ? `${title.slice(0, 59)}…` : title
}

/** Titles a still-unnamed chat after its first line, so a bot's chats can be told apart. */
export async function titleRoom(store: Store, owner: OwnerId, id: string, text: string): Promise<void> {
  const room = await getRoom(store, owner, id)
  const title = titleFrom(text)
  if (room === undefined || room.name !== null || title === '') return
  await store.rooms.update(owner, id, { ...room, name: title })
}

/**
 * Takes a chat's lines from `messageId` on back. A chat named after that first line is named after what replaces it.
 * @param lines - the chat's lines in conversation order.
 */
export async function takeBackRoomLines(store: Store, owner: OwnerId, roomId: string, lines: readonly RoomMessage[], messageId: string, text: string): Promise<void> {
  const at = lines.findIndex(line => line.id === messageId)
  const first = lines.findIndex(line => line.role === 'user' && line.taken_back !== true) === at
  const room = await getRoom(store, owner, roomId)
  for (const { queued: _queued, ...line } of lines.slice(at)) {
    await store.roomQueue.delete(owner, `queue_${line.id}`)
    await store.roomMessages.update(owner, line.id, { ...line, taken_back: true })
  }
  if (first && room !== undefined && room.name === titleFrom(lines[at]!.text)) {
    await store.rooms.update(owner, roomId, { ...room, name: null })
    await titleRoom(store, owner, roomId, text)
  }
}

/** @returns the bot's latest chat in Bot mode, creating it when there is none; chats of the Ask Agentry button are left alone. */
export async function ensureBotChat(store: Store, owner: OwnerId, botId: string): Promise<{ room: Room; created: boolean }> {
  const existing = (await listRooms(store, owner))
    .filter(room => room.place === undefined && room.member_bot_ids.length === 1 && room.member_bot_ids[0] === botId)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]
  if (existing !== undefined) return { room: existing, created: false }
  return { room: await createRoom(store, owner, { member_bot_ids: [botId] }), created: true }
}

/**
 * Moves each bot line directly after the user line it answers. A follow-up
 * written while the bot worked is stored before that turn's reply, so write
 * order alone would show the follow-up above the answer it waited for.
 * Replies whose trigger fell outside the returned window keep write order.
 */
function logicalOrder(messages: readonly RoomMessage[]): RoomMessage[] {
  const userIds = new Set(messages.filter(message => message.role === 'user').map(message => message.id))
  const replies = new Map<string, RoomMessage[]>()
  for (const message of messages) {
    const target = message.reply_to
    if (target === undefined || !userIds.has(target)) continue
    const group = replies.get(target)
    if (group === undefined) replies.set(target, [message])
    else group.push(message)
  }
  if (replies.size === 0) return [...messages]
  const out: RoomMessage[] = []
  const placed = new Set<string>()
  for (const message of messages) {
    if (placed.has(message.id)) continue
    out.push(message)
    placed.add(message.id)
    if (message.role !== 'user') continue
    for (const reply of replies.get(message.id) ?? []) {
      if (placed.has(reply.id)) continue
      out.push(reply)
      placed.add(reply.id)
    }
  }
  return out
}

/**
 * @returns the newest transcript lines for a room in conversation order,
 * oldest first, with queued follow-ups marked.
 */
export async function listRoomMessages(store: Store, owner: OwnerId, roomId: string, limit = MESSAGE_LIMIT): Promise<RoomMessage[]> {
  const messages = await store.roomMessages.forRoom(owner, roomId, limit)
  const queued = await queuedRoomMessageIds(store, owner, roomId)
  return logicalOrder(messages).map(message => queued.has(message.id) ? { ...message, queued: true } : message)
}

/** Append one line to a room transcript. @returns `undefined` for a foreign room. */
export async function appendRoomMessage(store: Store, owner: OwnerId, roomId: string, input: {
  author: RoomMessageAuthor
  text: string
  role?: RoomMessageRole
  session_id?: string | null
  item_id?: string
  reply_to?: string
  action?: RoomMessage['action']
  files?: RoomMessage['files']
  page?: RoomMessage['page']
  screen?: RoomMessage['screen']
}): Promise<RoomMessage | undefined> {
  if (await getRoom(store, owner, roomId) === undefined) return undefined
  const text = boundBytes(input.text, MESSAGE_MAX_BYTES)
  const files = input.files ?? []
  if (text.trim().length === 0 && files.length === 0) throw new RoomInputError('a room line must not be empty')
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
    ...(input.reply_to !== undefined ? { reply_to: input.reply_to } : {}),
    ...(input.action !== undefined ? { action: input.action } : {}),
    ...(files.length === 0 ? {} : { files }),
    ...(input.page === undefined ? {} : { page: input.page }),
    ...(input.screen === undefined ? {} : { screen: input.screen }),
    created_at: now(),
  }
  return store.roomMessages.create(owner, message)
}

/** Writes how an action ended onto the transcript line that asked it, if a transcript holds one. */
export async function recordRoomActionOutcome(store: Store, owner: OwnerId, sessionId: string, actionId: string, outcome: Omit<NonNullable<RoomMessage['action']>, 'id'>): Promise<void> {
  const page = await store.roomMessages.list(owner, { limit: 2_000, order: 'desc' })
  const message = page.data.find(row => row.session_id === sessionId && row.action?.id === actionId)
  if (message === undefined) return
  await store.roomMessages.update(owner, message.id, { ...message, action: { id: actionId, ...outcome } })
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
