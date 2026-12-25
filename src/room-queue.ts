/**
 * Durable follow-up queue for a busy room.
 *
 * Lines are appended to the transcript first, then queued by message id. The
 * room is serialized in v1, so one drain at a time may list and delete its
 * snapshot; Task 4's turn engine holds that serialization.
 */

import type { OwnerId } from './auth/authenticator.ts'
import type { Store } from './store/store.ts'
import type { RoomMessage, RoomQueueEntry } from './types.ts'

const QUEUE_LIMIT = 1_000
const TRANSCRIPT_SCAN_LIMIT = 100_000

/** Invalid queue input, reported as a 400 by the gateway. */
export class RoomQueueError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RoomQueueError'
  }
}

/** @returns the owner's queued entries for a room, oldest first. */
async function entriesFor(store: Store, owner: OwnerId, roomId: string): Promise<RoomQueueEntry[]> {
  const page = await store.roomQueue.list(owner, { limit: QUEUE_LIMIT, order: 'asc' })
  return page.data
    .filter(entry => entry.room_id === roomId)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
}

/** Queue one already-appended transcript line. Re-queueing the same line is a no-op. */
export async function queueRoomLine(store: Store, owner: OwnerId, roomId: string, messageId: string): Promise<void> {
  if (await store.rooms.get(owner, roomId) === undefined) throw new RoomQueueError(`room "${roomId}" not found`)
  if (await store.roomMessages.get(owner, messageId) === undefined) throw new RoomQueueError(`room message "${messageId}" not found`)
  const transcript = await store.roomMessages.forRoom(owner, roomId, TRANSCRIPT_SCAN_LIMIT)
  const position = transcript.findIndex(message => message.id === messageId)
  if (position < 0) throw new RoomQueueError(`room message "${messageId}" is not in room "${roomId}"`)
  const entry: RoomQueueEntry = {
    id: `queue_${messageId}`,
    room_id: roomId,
    message_id: messageId,
    position,
    created_at: new Date().toISOString(),
  }
  try {
    await store.roomQueue.create(owner, entry)
  } catch (error) {
    // The id is derived from the message id, so a duplicate means it is queued already.
    if (!(error instanceof Error) || !error.message.includes('duplicate id')) throw error
  }
}

/**
 * @param limit - at most this many oldest entries are taken; the rest stay queued.
 * @returns the queued messages in order and removes their queue entries.
 */
export async function drainRoomQueue(store: Store, owner: OwnerId, roomId: string, limit: number = QUEUE_LIMIT): Promise<RoomMessage[]> {
  const messages: RoomMessage[] = []
  for (const entry of (await entriesFor(store, owner, roomId)).slice(0, Math.max(0, limit))) {
    const message = await store.roomMessages.get(owner, entry.message_id)
    if (message !== undefined) messages.push(message)
    await store.roomQueue.delete(owner, entry.id)
  }
  return messages
}

/**
 * Takes one line out of the queue.
 * @returns the line, or `undefined` when it is not waiting (another turn took it, or it never was).
 */
export async function takeQueuedLine(store: Store, owner: OwnerId, roomId: string, messageId: string): Promise<RoomMessage | undefined> {
  const entry = (await entriesFor(store, owner, roomId)).find(one => one.message_id === messageId)
  if (entry === undefined || !await store.roomQueue.delete(owner, entry.id)) return undefined
  return store.roomMessages.get(owner, messageId)
}

/** Stop never discards queued lines; this exists to make that contract explicit. */
export async function clearRoomQueueForStop(_store: Store, _owner: OwnerId, _roomId: string): Promise<number> {
  return 0
}

/** @returns how many lines are waiting for the room's next turn. */
export async function countRoomQueue(store: Store, owner: OwnerId, roomId: string): Promise<number> {
  return (await entriesFor(store, owner, roomId)).length
}

/** @returns the transcript message ids waiting in a room's queue. */
export async function queuedRoomMessageIds(store: Store, owner: OwnerId, roomId: string): Promise<Set<string>> {
  return new Set((await entriesFor(store, owner, roomId)).map(entry => entry.message_id))
}
