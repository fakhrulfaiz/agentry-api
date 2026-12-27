/**
 * Room text is additive prompt data: they must never replace
 * the copied agent instructions or a harness-owned section.
 */

import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  ROOM_SECTION,
  ROOM_TRANSCRIPT_LIMIT,
  mountRoomInstructions,
} from '../src/mount-bot-social.ts'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { evolveAgentToBot } from '../src/bot-records.ts'
import { createBotMounters } from '../src/bots-mounters.ts'
import { appendRoomMessage, createRoom } from '../src/room-routing.ts'
import { MemoryStore } from './support/memory-store.ts'

type Section = { name: string; order: number; text: string }


function capture() {
  const sections: Section[] = []
  const agentCtx = {
    get: (name: string) => name === 'systemPrompt' ? {} : undefined,
    systemPrompt: {
      section: (section: Section) => { sections.push(section) },
    },
  } as unknown as Context
  return { agentCtx, sections }
}

describe('bot prompt sections', () => {

  it('keeps only the last 30 transcript lines', () => {
    const { agentCtx, sections } = capture()
    const transcript = [
      ...Array.from({ length: 10 }, (_, index) => `old-${String(index)}`),
      ...Array.from({ length: 40 }, (_, index) => `new-${String(index)}`),
    ]
    mountRoomInstructions(agentCtx, { transcript })
    const room = sections.find(section => section.name === ROOM_SECTION)
    expect(room?.text).not.toContain('old-0')
    expect(room?.text).toContain('new-39')
    const roomLines = room?.text.split('\n') ?? []
    expect(roomLines.filter(line => line.startsWith('new-'))).toHaveLength(ROOM_TRANSCRIPT_LIMIT)
  })

  it('tells an agent that answers as the bot the same, and the chat up to the last answer', async () => {
    const store = new MemoryStore()
    const owner = ownerId('alice')
    await store.ensureOwner(owner)
    const source = await createSavedAgent(store, owner, { model: 'deepseek-chat', name: 'Ada source', description: 'Helper' })
    const ada = await evolveAgentToBot(store, owner, { source_agent_id: source.id, name: 'Ada', handle: 'ada' })
    const room = await createRoom(store, owner, { kind: 'dm', member_bot_ids: [ada.id] })
    const you = { author: { kind: 'you' as const } }
    await appendRoomMessage(store, owner, room.id, { ...you, text: 'hi' })
    await appendRoomMessage(store, owner, room.id, { author: { kind: 'bot', bot_id: ada.id }, text: 'hello' })
    await appendRoomMessage(store, owner, room.id, { ...you, text: 'the new one' })
    const bots = createBotMounters({ ctx: {} as Context, store, botComputerNote: async () => 'Your computer: box' })
    const agent = (await store.agents.get(owner, ada.id))!
    const { about, said } = await bots.brief({ owner, agent, environmentId: 'env_1', roomContext: { roomId: room.id, botId: ada.id } })
    expect(said).toBe('You: hi\nBot: hello')
    expect(about.join('\n')).toMatch(/You are Ada[^]*Bots you can ask|You are Ada[^]*no other bots/u)
    expect(about.at(-1)).toBe('Your computer: box')
  })
})
