/**
 * Lines written while a bot works are durable and keep their order; Stop only
 * cancels the in-flight turn and never eats the queue.
 */

import { describe, expect, it } from 'vitest'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { evolveAgentToBot } from '../src/bot-records.ts'
import { appendRoomMessage, createRoom } from '../src/room-routing.ts'
import { clearRoomQueueForStop, drainRoomQueue, queueRoomLine } from '../src/room-queue.ts'
import { MemoryStore } from './support/memory-store.ts'

async function setup() {
  const store = new MemoryStore()
  const owner = ownerId('alice')
  await store.ensureOwner(owner)
  const source = await createSavedAgent(store, owner, { model: 'deepseek-chat', name: 'Ada source', description: 'Room queue test helper' })
  const bot = await evolveAgentToBot(store, owner, { source_agent_id: source.id, handle: 'ada' })
  const room = await createRoom(store, owner, {
    kind: 'dm',
    name: null,
    member_bot_ids: [bot.id],
  })
  return { store, owner, room }
}

describe('room follow-up queue', () => {
  it('drains queued lines in the order they were written', async () => {
    const { store, owner, room } = await setup()
    const first = await appendRoomMessage(store, owner, room.id, { author: { kind: 'you' }, text: 'first' })
    const second = await appendRoomMessage(store, owner, room.id, { author: { kind: 'you' }, text: 'second' })
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    await queueRoomLine(store, owner, room.id, first!.id)
    await queueRoomLine(store, owner, room.id, second!.id)

    const drained = await drainRoomQueue(store, owner, room.id)
    expect(drained.map(message => message.text)).toEqual(['first', 'second'])
    expect(await drainRoomQueue(store, owner, room.id)).toEqual([])
  })

  it('keeps queued lines when a turn is stopped', async () => {
    const { store, owner, room } = await setup()
    const line = await appendRoomMessage(store, owner, room.id, { author: { kind: 'you' }, text: 'still waiting' })
    await queueRoomLine(store, owner, room.id, line!.id)

    expect(await clearRoomQueueForStop(store, owner, room.id)).toBe(0)
    expect((await drainRoomQueue(store, owner, room.id)).map(message => message.text)).toEqual(['still waiting'])
  })
})
