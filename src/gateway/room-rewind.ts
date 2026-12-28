/**
 * Going back in a bot's chat. The room keeps its own lines; what the bot remembers is in its sessions, so each session
 * that was sent one of the taken-back lines is rewound to before the first of them (`rewinds.ts`), and the lines are
 * marked.
 */
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { listRoomMessages, takeBackRoomLines } from '../room-routing.ts'
import { isRoomChatSession } from '../room-turns.ts'
import { baseOf } from '../session-resource.ts'
import type { SessionIndexRow } from '../store/store.ts'
import type { OAIRewind, Room, RoomFile, RoomMessage } from '../types.ts'
import type { GatewayHost } from './host.ts'
import type { RewindPreview } from './rewinds.ts'

export type RoomRewindHost = Pick<GatewayHost, 'ensureLive' | 'history' | 'rewinds' | 'sessionRegistry' | 'store'>

export interface RoomRewindPreview extends Omit<RewindPreview, 'object' | 'item_id'> {
  object: 'room.rewind'
  message_id: string
}

interface Target { row: SessionIndexRow; itemId: string }

/** The chosen line, the chat's lines, and where each of its sessions first heard of one of the lines from it on. */
async function find(host: RoomRewindHost, owner: OwnerId, room: Room, messageId: string): Promise<{ lines: RoomMessage[]; taken: RoomMessage[]; targets: Target[] } | undefined> {
  const lines = await listRoomMessages(host.store, owner, room.id, Number.MAX_SAFE_INTEGER)
  const at = lines.findIndex(line => line.id === messageId)
  const chosen = lines[at]
  if (chosen?.role !== 'user' || chosen.taken_back === true) return undefined
  const taken = lines.slice(at).filter(line => line.taken_back !== true)
  const texts = taken.flatMap(line => line.role === 'user' ? [line.text.trim()] : [])
  const since = Date.parse(chosen.created_at)
  const targets: Target[] = []
  const rows = (await host.store.sessions.list({ owner, metadata: { room_id: room.id }, limit: 1_000 })).data
  for (const row of rows.filter(isRoomChatSession)) {
    const projector = host.sessionRegistry.get(row.id)?.projector ?? await host.history.fold(baseOf(row))
    // The turn's prompt holds the line as typed (with notes before it, and other lines that waited with it).
    const first = projector.items.find(item => item.type === 'message' && item.role === 'user' && item.source === undefined && item.taken_back !== true
      && (item.timing?.completed_at_ms ?? 0) >= since
      && texts.some(text => item.content.some(part => 'text' in part && part.text.includes(text))))
    if (first !== undefined) targets.push({ row, itemId: first.id })
  }
  return { lines, taken, targets }
}

/** @returns what going back to before the line `messageId` would take, or `undefined` when there is no such line. */
export async function previewRoomRewind(host: RoomRewindHost, owner: OwnerId, room: Room, messageId: string, state: { isRunning: boolean; isSupported: boolean }): Promise<RoomRewindPreview | undefined> {
  const found = await find(host, owner, room, messageId)
  if (found === undefined) return undefined
  const previews: RewindPreview[] = []
  for (const { row, itemId } of found.targets) {
    const preview = await host.rewinds.preview(owner, row, itemId)
    if (preview !== undefined) previews.push(preview)
  }
  const files = previews.flatMap(preview => preview.files)
  return {
    object: 'room.rewind',
    message_id: messageId,
    messages: found.taken.filter(line => line.role === 'user' || line.role === 'assistant').length,
    files,
    total: files.length,
    can_restore: previews.some(preview => preview.can_restore),
    reason: !state.isSupported ? 'not_supported' : state.isRunning ? 'turn_running' : previews.find(preview => preview.reason !== null)?.reason ?? null,
  }
}

/**
 * Takes the chat back to before a line of the person's.
 * @param text - the line that follows.
 * @returns the files of the chosen line, to go with the line that follows.
 * @throws AgentsApiRequestError when it cannot be done.
 */
export async function rewindRoom(host: RoomRewindHost, owner: OwnerId, room: Room, rewind: OAIRewind & { message_id: string }, text: string): Promise<RoomFile[]> {
  const found = await find(host, owner, room, rewind.message_id)
  if (found === undefined) throw new AgentsApiRequestError('There is no such message to go back to.', 404, 'resource_not_found')
  // Every session is asked first, so that a refusal by one leaves all as they were.
  for (const { row, itemId } of found.targets) await host.rewinds.check(owner, row, itemId)
  for (const { row, itemId } of found.targets) {
    await host.ensureLive(row)
    await host.rewinds.locked(row.id, () => host.rewinds.goBack(owner, row, { ...rewind, item_id: itemId }))
  }
  await takeBackRoomLines(host.store, owner, room.id, found.lines, rewind.message_id, text)
  const files = found.taken[0]!.files ?? []
  // A line no session got has its files still waiting to be attached.
  return found.targets.length === 0 ? files : files.map(file => ({ ...file, carried: true }))
}
