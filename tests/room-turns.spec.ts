/**
 * Room turns: queued lines, stored replies, handoff, approvals, and the
 * continuity that makes a bot independent of the agent it came from.
 */

import { describe, expect, it, vi } from 'vitest'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId, type OwnerId } from '../src/auth/authenticator.ts'
import { evolveAgentToBot, getBot, updateBotProfile } from '../src/bot-records.ts'
import { queueRoomLine } from '../src/room-queue.ts'
import { appendRoomMessage, createRoom, listRoomMessages } from '../src/room-routing.ts'
import { RoomTurns, type RoomTurnDeps, type RoomTurnEvent } from '../src/room-turns.ts'
import type { OAIAgentSession } from '../src/types.ts'
import { MemoryStore } from './support/memory-store.ts'

type Listener = (event: RoomTurnEvent) => void

async function harness() {
  const store = new MemoryStore()
  const owner = ownerId('alice')
  await store.ensureOwner(owner)
  const prompts: Array<{ agent_id?: string; metadata: Record<string, string> }> = []
  const sent: string[] = []
  const socialAtCreate: Array<string | null | undefined> = []
  const refresh = vi.fn(async () => {})
  let listener: Listener | undefined
  let reply = 'A reply from the bot'
  let approval = false
  let duringTurn: (() => void | Promise<void>) | undefined
  let duringEnsure: (() => void | Promise<void>) | undefined

  const deps: RoomTurnDeps = {
    store,
    createSession: async (_owner, params) => {
      prompts.push({
        ...(typeof params.agent_id === 'string' ? { agent_id: params.agent_id } : {}),
        metadata: params.metadata ?? {},
      })
      const id = `sess_${String(prompts.length)}`
      await store.sessions.insert({
        id,
        ownerId: owner,
        agentId: typeof params.agent_id === 'string' ? params.agent_id : null,
        environmentId: null,
        projectId: null,
        dshSessionId: id,
        status: 'idle',
        lastError: null,
        model: 'deepseek-chat',
        reasoningEffort: null,
        body: {
          agent: {} as never,
          environment: { type: 'local' } as never,
          metadata: params.metadata ?? {},
          vault_ids: [],
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      return { id } as OAIAgentSession
    },
    ensureLive: async () => {
      const pending = duringEnsure
      duringEnsure = undefined
      if (pending !== undefined) await pending()
    },
    triggerTurn: async (_sessionId, text) => {
      sent.push(text)
      listener?.({
        type: 'agent.session.item.done',
        item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] },
      })
      if (approval) {
        listener?.({
          type: 'agent.session.requires_action',
          session: {
            required_actions: [{
              type: 'approval',
              id: 'appr_1',
              kind: 'tool_approval',
              prompt: 'Approve sending the message?',
              options: ['approve', 'deny'],
              tool_name: 'gmail_send_email',
            }],
          },
        })
      }
      const pending = duringTurn
      duringTurn = undefined
      if (pending !== undefined) await pending()
      listener?.({ type: 'agent.session.idle' })
    },
    cancelTurn: vi.fn(),
    refreshSession: refresh,
    subscribe: (_sessionId, fn) => {
      listener = fn
      return () => {
        if (listener === fn) listener = undefined
      }
    },
    logger: { warn: vi.fn() },
  }
  const turns = new RoomTurns(deps)

  const bot = async (name: string, handle: string, socialPrompt?: string) => {
    const source = await createSavedAgent(store, owner, {
      model: 'deepseek-chat',
      name: `${name} source`,
      description: `${name} helper`,
    })
    const profile = await evolveAgentToBot(store, owner, { source_agent_id: source.id, name, handle })
    if (socialPrompt !== undefined) await updateBotProfile(store, owner, profile.id, { social_prompt: socialPrompt })
    return { source, profile }
  }

  return {
    store, owner, turns, bot, prompts, sent, refresh,
    setReply: (text: string) => { reply = text },
    setApproval: (value: boolean) => { approval = value },
    setDuringTurn: (fn: (() => void | Promise<void>) | undefined) => { duringTurn = fn },
    setDuringEnsure: (fn: (() => void | Promise<void>) | undefined) => { duringEnsure = fn },
    emit: (event: RoomTurnEvent) => { listener?.(event) },
    /** The fake session setup reads the current profile, just like `buildAgentSetup` does. */
    noteSocial: async (botId: string) => {
      socialAtCreate.push((await getBot(store, owner, botId))?.social_prompt)
    },
    socialAtCreate,
  }
}

async function line(store: MemoryStore, owner: OwnerId, roomId: string, text: string) {
  const message = await appendRoomMessage(store, owner, roomId, { author: { kind: 'you' }, text })
  if (message === undefined) throw new Error(`room ${roomId} not found`)
  return message
}

describe('room turns', () => {
  it('feeds queued lines into the next prompt and stores the bot reply with the session id', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const queued = await line(h.store, h.owner, room.id, 'queued earlier')
    await queueRoomLine(h.store, h.owner, room.id, queued.id)
    const trigger = await line(h.store, h.owner, room.id, 'now answer')

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    expect(h.prompts[0]).toMatchObject({ agent_id: profile.id, metadata: { room_id: room.id, bot_id: profile.id } })
    expect(h.sent[0]).toContain('queued earlier')
    expect(h.sent[0]).toContain('now answer')
    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        author: { kind: 'bot', bot_id: profile.id },
        role: 'assistant',
        text: 'A reply from the bot',
        session_id: 'sess_1',
      }),
    ]))
  })

  it('ignores the setup idle frame before the first turn is triggered', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const first = await line(h.store, h.owner, room.id, 'first message')
    // A new session's setup emits idle before ensureLive resolves; that frame
    // must not settle the turn before the user's line is even sent.
    h.setDuringEnsure(() => h.emit({ type: 'agent.session.idle' }))

    await h.turns.run(h.owner, room.id, profile.id, first.id)

    expect(h.sent).toEqual(['first message'])
    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages.find(message => message.role === 'assistant')?.text).toBe('A reply from the bot')
  })

  it('bounds a coalesced prompt and leaves the rest of the backlog for later turns', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })

    const texts = Array.from({ length: 30 }, (_, i) => `line ${String(i).padStart(3, '0')}`)
    for (const text of texts) {
      const message = await line(h.store, h.owner, room.id, text)
      await queueRoomLine(h.store, h.owner, room.id, message.id)
    }
    const trigger = await line(h.store, h.owner, room.id, 'wake up')

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    // One turn coalesces a bounded prefix, not the whole backlog.
    const firstLines = h.sent[0]?.split('\n') ?? []
    expect(firstLines.length).toBeLessThan(texts.length)
    expect(firstLines).toContain('line 000')
    expect(firstLines).not.toContain('line 029')
    expect(firstLines).toContain('wake up')

    // Nothing is lost: the remaining lines are answered by later turns.
    await vi.waitFor(() => {
      expect(h.sent.flatMap(prompt => prompt.split('\n'))).toEqual(expect.arrayContaining(texts))
    })
  })

  it('replays a line that arrived while the room was busy', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'first turn')
    h.setDuringTurn(async () => {
      const queued = await line(h.store, h.owner, room.id, 'arrived while busy')
      await queueRoomLine(h.store, h.owner, room.id, queued.id)
    })

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    await vi.waitFor(() => expect(h.sent).toContain('arrived while busy'))
    expect(await h.store.roomQueue.list(h.owner, { limit: 20 })).toMatchObject({ data: [] })
  })

  it('hands off to a room member and the next turn uses the target bot', async () => {
    const h = await harness()
    const { profile: ada } = await h.bot('Ada', 'ada')
    const { profile: bob } = await h.bot('Bob', 'bob')
    const room = await createRoom(h.store, h.owner, {
      kind: 'group', member_bot_ids: [ada.id, bob.id], lead_bot_id: ada.id,
    })
    const trigger = await line(h.store, h.owner, room.id, '@Bob take it')

    const handed = await h.turns.handoff(h.owner, room.id, ada.id, bob.id, 'your turn')
    expect(handed.active_bot_id).toBe(bob.id)
    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'activity', text: expect.stringContaining('your turn') }),
    ]))

    await h.turns.run(h.owner, room.id, bob.id, trigger.id)
    expect(h.prompts[0]?.agent_id).toBe(bob.id)
  })

  it('stores approval cards against the acting bot session', async () => {
    const h = await harness()
    h.setApproval(true)
    const { profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const trigger = await line(h.store, h.owner, room.id, 'send it')

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        author: { kind: 'bot', bot_id: profile.id },
        role: 'approval',
        text: expect.stringContaining('Approve sending the message?'),
        session_id: 'sess_1',
      }),
    ]))
    expect(messages.find(message => message.role === 'approval')?.text).toContain('appr_1')
  })

  it('keeps working after the source agent is deleted', async () => {
    const h = await harness()
    const { source, profile } = await h.bot('Ada', 'ada')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    await h.store.agents.delete(h.owner, source.id)
    const trigger = await line(h.store, h.owner, room.id, 'still there?')

    await h.turns.run(h.owner, room.id, profile.id, trigger.id)

    expect(h.prompts[0]?.agent_id).toBe(profile.id)
    expect(await getBot(h.store, h.owner, profile.id)).toBeDefined()
  })

  it('reads a social-prompt edit on the next turn without rewriting an earlier reply', async () => {
    const h = await harness()
    const { profile } = await h.bot('Ada', 'ada', 'old social text')
    const room = await createRoom(h.store, h.owner, { kind: 'dm', member_bot_ids: [profile.id] })
    const first = await line(h.store, h.owner, room.id, 'first')
    h.setReply('old stored reply')
    await h.noteSocial(profile.id)
    await h.turns.run(h.owner, room.id, profile.id, first.id)
    const before = (await h.store.sessions.get('sess_1', h.owner))?.body?.metadata.bot_social_revision

    await updateBotProfile(h.store, h.owner, profile.id, { social_prompt: 'new social text' })
    const second = await line(h.store, h.owner, room.id, 'second')
    h.setReply('new stored reply')
    await h.noteSocial(profile.id)
    await h.turns.run(h.owner, room.id, profile.id, second.id)

    expect(h.socialAtCreate).toEqual(['old social text', 'new social text'])
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.prompts).toHaveLength(1)
    const after = (await h.store.sessions.get('sess_1', h.owner))?.body?.metadata.bot_social_revision
    expect(after).not.toBe(before)
    const messages = await listRoomMessages(h.store, h.owner, room.id)
    expect(messages.find(message => message.text === 'old stored reply')).toMatchObject({ role: 'assistant' })
    expect(messages.find(message => message.text === 'new stored reply')).toMatchObject({ role: 'assistant' })
  })
})
