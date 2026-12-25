/** A channel account paired with Agentry or a bot talks in that bot's own chat, the one Bot mode and the drawer show. */
import { describe, expect, it, vi } from 'vitest'
import { AGENTRY_BOT_ID } from '../src/agent-kind.ts'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { ensureAgentryBot } from '../src/agentry-bot.ts'
import { ChannelBotChats } from '../src/channels/bot-chat.ts'
import { appendRoomMessage, createRoom, ensureBotChat, listRooms } from '../src/room-routing.ts'
import { MemoryStore } from './support/memory-store.ts'

const owner = ownerId('alice')

async function setup() {
  const store = new MemoryStore()
  await store.ensureOwner(owner)
  const busy = { value: false }
  const answer = vi.fn(async (roomId: string, botId: string, messageId: string) => {
    await appendRoomMessage(store, owner, roomId, { author: { kind: 'bot', bot_id: botId }, text: 'Two meetings.', reply_to: messageId, session_id: 'sess_1' })
    await appendRoomMessage(store, owner, roomId, { author: { kind: 'bot', bot_id: botId }, role: 'files', text: JSON.stringify({ files: [{ path: 'out/plan.pdf' }] }), reply_to: messageId })
  })
  const turns = {
    run: vi.fn(async (_owner: unknown, roomId: string, botId: string, messageId: string) => { await answer(roomId, botId, messageId) }),
    replay: async () => {}, cancel: async () => {}, isRunning: () => busy.value, sessionOf: async () => 'sess_1',
  }
  const chats = new ChannelBotChats({ store: () => store, turns: () => turns, direct: () => undefined, defaultModel: () => 'm', pollMs: 5 })
  return { store, turns, chats, busy, answer }
}

describe('channels in a bot chat', () => {
  it('an account without a chosen agent talks in the latest Agentry chat and gets that turn as its answer', async () => {
    const { store, chats, turns } = await setup()
    expect(await chats.botOf(owner, null)).toBe(AGENTRY_BOT_ID)
    expect(await chats.botOf(owner, 'agentry')).toBe(AGENTRY_BOT_ID)
    const room = await createRoom(store, owner, { member_bot_ids: [AGENTRY_BOT_ID] })
    // The Ask Agentry button's chat is newer, and still not the one a channel writes in.
    await new Promise(resolve => setTimeout(resolve, 5))
    await createRoom(store, owner, { member_bot_ids: [AGENTRY_BOT_ID], place: 'app' })
    const onSession = vi.fn()
    expect(await chats.send(owner, AGENTRY_BOT_ID, 'what is on today?', onSession)).toEqual(['Two meetings.', 'Files in Agentry: plan.pdf'])
    expect(turns.run).toHaveBeenCalledWith(owner, room.id, AGENTRY_BOT_ID, expect.any(String))
    expect(onSession).toHaveBeenCalledWith('sess_1')
    expect((await listRooms(store, owner)).find(row => row.id === room.id)).toMatchObject({ id: room.id, name: 'what is on today?' })
  })

  it('leaves a plain saved agent to a session of its own', async () => {
    const { store, chats } = await setup()
    const agent = await createSavedAgent(store, owner, { model: 'm', name: 'Coder', description: 'x' })
    expect(await chats.botOf(owner, agent.id)).toBeUndefined()
  })

  it('waits for the turn at work, then answers once', async () => {
    const { store, chats, busy, answer } = await setup()
    await ensureAgentryBot(store, owner, 'm')
    busy.value = true
    const sent = chats.send(owner, AGENTRY_BOT_ID, 'and tomorrow?')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(answer).not.toHaveBeenCalled()
    busy.value = false
    await sent
    expect(answer).toHaveBeenCalledOnce()
  })

  it('a new chat becomes the one used next, and an empty one is kept', async () => {
    const { store, chats } = await setup()
    await ensureAgentryBot(store, owner, 'm')
    await chats.send(owner, AGENTRY_BOT_ID, 'hello')
    const before = (await ensureBotChat(store, owner, AGENTRY_BOT_ID)).room.id
    await new Promise(resolve => setTimeout(resolve, 5))
    await chats.startNew(owner, AGENTRY_BOT_ID)
    await chats.startNew(owner, AGENTRY_BOT_ID)
    expect((await ensureBotChat(store, owner, AGENTRY_BOT_ID)).room.id).not.toBe(before)
    expect(await listRooms(store, owner)).toHaveLength(2)
  })
})
