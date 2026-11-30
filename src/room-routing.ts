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
const NOTE_MAX_BYTES = 500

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

/** @returns unique ids in first-seen order. */
function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)]
}

/** @returns whether an `@` at `at` starts a mention rather than an email address. */
function mentionStart(text: string, at: number): boolean {
  return at === 0 || !/[\p{L}\p{N}_@]/u.test(text.at(at - 1) ?? '')
}

/** @returns whether the character after a name ends that name. */
function nameEnd(text: string, at: number): boolean {
  return at >= text.length || !/[\p{L}\p{N}_-]/u.test(text.at(at) ?? '')
}

/** @returns the first word after an `@`, used when no full name matches. */
function firstWordAfter(text: string, at: number): string {
  return text.slice(at + 1).match(/^[\p{L}\p{N}_-]+/u)?.[0] ?? ''
}

/** @returns each member's mentionable name and handle, longest names first. */
function mentionKeys(members: readonly { id: string; name: string; handle: string }[]) {
  const keys = members.flatMap(member => [member.name, member.handle]
    .map(key => key.trim())
    .filter(key => key.length > 0)
    .map(key => ({ id: member.id, key })))
  return { members, keys, longest: [...keys].sort((a, b) => b.key.length - a.key.length) }
}

/**
 * Resolve `@Name`, `@handle` and `@everyone` against the owner's bot roster.
 * A partial name that several bots share is ambiguous; the caller must not guess.
 */
export function resolveMentions(text: string, members: readonly { id: string; name: string; handle: string }[]): {
  botIds: string[]
  ambiguous: boolean
} {
  if (members.length === 0) return { botIds: [], ambiguous: false }
  if (/(?:^|[^\p{L}\p{N}_@])@everyone(?:$|[^\p{L}\p{N}_-])/iu.test(text)) {
    return { botIds: members.map(member => member.id), ambiguous: false }
  }
  const { keys, longest } = mentionKeys(members)
  const found: string[] = []
  let ambiguous = false
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    if (!mentionStart(text, at)) continue
    const after = text.slice(at + 1)
    let candidates: string[] = []
    let matchedKey: string | undefined
    let best = 0
    for (const entry of longest) {
      if (entry.key.length < best) break
      if (after.slice(0, entry.key.length).toLowerCase() !== entry.key.toLowerCase()) continue
      if (!nameEnd(text, at + 1 + entry.key.length)) continue
      best = entry.key.length
      matchedKey = entry.key
      break
    }
    if (matchedKey !== undefined) {
      // A full name wins, but if a longer different name begins with it the
      // mention is still partial: the human must pick instead of us guessing.
      const prefix = matchedKey.toLowerCase()
      candidates = uniqueIds(keys.filter(entry => entry.key.toLowerCase().startsWith(prefix)).map(entry => entry.id))
    } else {
      const word = firstWordAfter(text, at).toLowerCase()
      if (word.length > 0) {
        candidates = uniqueIds(keys.filter(entry => entry.key.toLowerCase().startsWith(word)).map(entry => entry.id))
      }
    }
    if (candidates.length > 1) ambiguous = true
    for (const id of uniqueIds(candidates)) if (!found.includes(id)) found.push(id)
  }
  return { botIds: found, ambiguous }
}

/**
 * @returns the bots that should answer one line, in turn order. An ambiguous
 * mention returns no bots and `ambiguous: true`; the human must pick a name.
 */
export function respondersFor(room: Room, line: string, members: readonly { id: string; name: string; handle: string }[]): {
  botIds: string[]
  ambiguous: boolean
} {
  if (room.kind === 'dm') {
    return { botIds: room.member_bot_ids.slice(0, 1), ambiguous: false }
  }
  const mentions = resolveMentions(line, members)
  if (mentions.ambiguous) return { botIds: [], ambiguous: true }
  if (mentions.botIds.length > 0) {
    return { botIds: uniqueIds(mentions.botIds.filter(id => room.member_bot_ids.includes(id))), ambiguous: false }
  }
  if (room.active_bot_id !== null && room.member_bot_ids.includes(room.active_bot_id)) {
    return { botIds: [room.active_bot_id], ambiguous: false }
  }
  if (room.responder_mode === 'lead') {
    return { botIds: room.lead_bot_id !== null && room.member_bot_ids.includes(room.lead_bot_id) ? [room.lead_bot_id] : [], ambiguous: false }
  }
  if (room.responder_mode === 'everyone') return { botIds: uniqueIds(room.member_bot_ids), ambiguous: false }
  return { botIds: [], ambiguous: false }
}

/** @returns the owner's rooms, newest first. */
export async function listRooms(store: Store, owner: OwnerId): Promise<Room[]> {
  return (await store.rooms.list(owner, { limit: ROOM_LIMIT })).data
}

/** @returns the owner's room, or `undefined` for a missing or foreign id. */
export async function getRoom(store: Store, owner: OwnerId, id: string): Promise<Room | undefined> {
  return store.rooms.get(owner, id)
}

/** Create a room over the owner's bots. The source agents are never changed. */
export async function createRoom(store: Store, owner: OwnerId, input: {
  kind?: Room['kind']
  name?: string | null
  responder_mode?: Room['responder_mode']
  member_bot_ids: string[]
  lead_bot_id?: string | null
}): Promise<Room> {
  const kind = input.kind ?? 'group'
  if (kind !== 'dm' && kind !== 'group') throw new RoomInputError('kind must be dm or group')
  const members = uniqueIds(input.member_bot_ids)
  if (members.length === 0) throw new RoomInputError('a room needs at least one bot member')
  if (kind === 'dm' && members.length !== 1) throw new RoomInputError('a DM needs exactly one bot member')
  for (const id of members) {
    if (await getBot(store, owner, id) === undefined) throw new RoomInputError(`bot "${id}" not found`)
  }
  const mode = input.responder_mode ?? (kind === 'dm' ? 'lead' : 'mentions')
  if (mode !== 'mentions' && mode !== 'lead' && mode !== 'everyone') {
    throw new RoomInputError('responder_mode must be mentions, lead or everyone')
  }
  const lead = input.lead_bot_id ?? members[0]!
  if (!members.includes(lead)) throw new RoomInputError('lead_bot_id must be a room member')
  const at = now()
  const room: Room = {
    id: `room_${randomUUID().replaceAll('-', '')}`,
    object: 'room',
    owner_id: owner,
    kind,
    name: input.name ?? null,
    responder_mode: mode,
    lead_bot_id: lead,
    member_bot_ids: members,
    active_bot_id: kind === 'dm' ? lead : null,
    busy: false,
    created_at: at,
    updated_at: at,
  }
  return store.rooms.create(owner, room)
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
 * Transfer the room to another member. The target must be in the room and in
 * the acting bot's contact scope; approvals still belong to that bot's session.
 */
export async function handoffRoom(store: Store, owner: OwnerId, id: string, targetBotId: string, note?: string): Promise<Room | undefined> {
  const room = await getRoom(store, owner, id)
  if (room === undefined) return undefined
  const target = await getBot(store, owner, targetBotId)
  if (target === undefined) throw new RoomInputError(`bot "${targetBotId}" not found`)
  if (!room.member_bot_ids.includes(target.id)) throw new RoomInputError('handoff target must be a room member')
  const sourceId = room.active_bot_id ?? room.lead_bot_id
  if (sourceId !== null && sourceId !== target.id) {
    const source = await getBot(store, owner, sourceId)
    if (source === undefined) throw new RoomInputError('the acting bot no longer exists')
    if (source.contact_scope !== null && !source.contact_scope.includes(target.id)) {
      throw new RoomInputError('target is outside the acting bot contact scope')
    }
  }
  const bounded = note === undefined ? '' : boundBytes(note.trim(), NOTE_MAX_BYTES)
  const next: Room = { ...room, active_bot_id: target.id, busy: false, updated_at: now() }
  const saved = await store.rooms.update(owner, id, next)
  if (saved === undefined) return undefined
  const suffix = bounded.length > 0 ? ` ${bounded}` : ''
  await appendRoomMessage(store, owner, id, {
    author: { kind: 'bot', bot_id: sourceId ?? target.id },
    role: 'activity',
    text: `Handed off to @${target.name}.${suffix}`,
  })
  return saved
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
