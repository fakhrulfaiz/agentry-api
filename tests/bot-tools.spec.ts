/**
 * The maker's evolution tools: all steps are owner-scoped, approval-gated,
 * and write profile/room data rather than harness instructions.
 */

import { describe, expect, it, vi } from 'vitest'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { builtinAgent } from '../src/builtin-agents.ts'
import { deleteBot, evolveAgentToBot, getBot } from '../src/bot-records.ts'
import { deliverRoomScheduleResult, roomScheduleResultOf } from '../src/gateway/rooms.ts'
import type { WireProjector } from '../src/history/projector.ts'
import { BOT_TOOL_NAMES, mountBotTools, type BotToolsDeps } from '../src/mount-bot-tools.ts'
import { createRoom, getRoom, listRoomMessages } from '../src/room-routing.ts'
import { MemoryStore } from './support/memory-store.ts'

interface RegisteredTool {
  name: string
  parameters?: unknown
  execute(args: unknown, exec?: { agent?: unknown }): Promise<unknown>
}

type ApprovalHandler = (exec: { name: string; arguments: unknown }, next: () => Promise<unknown>) => Promise<unknown>

async function harness(who = 'alice', overrides: Partial<BotToolsDeps> = {}) {
  const store = new MemoryStore()
  const owner = ownerId(who)
  await store.ensureOwner(owner)
  const registered = new Map<string, RegisteredTool>()
  let handler: ApprovalHandler | undefined
  const ctx = {
    tools: {
      register(def: RegisteredTool) { registered.set(def.name, def); return () => undefined },
      schemas: () => [] as { name: string }[],
    },
    on(_event: string, fn: ApprovalHandler) { handler = fn; return () => undefined },
  }
  const seedMemory = vi.fn(async () => ({ notes: 2 }))
  const createRoomSchedule = vi.fn(async () => ({ id: 'sched_1' }))
  const deps: BotToolsDeps = { owner, store, seedMemory, createRoomSchedule, ...overrides }
  mountBotTools(ctx as never, deps)
  const call = async (name: string, args: unknown) => JSON.parse((await registered.get(name)!.execute(args)) as string) as Record<string, any>
  const ask = async (name: string, args: unknown) => await handler!({ name, arguments: args }, async () => ({ kind: 'allow' }))
  return { store, owner, registered, call, ask, seedMemory, createRoomSchedule }
}

async function sourceAgent(store: MemoryStore, owner = ownerId('alice'), name = 'Ada') {
  return await createSavedAgent(store, owner, { model: 'deepseek-chat', name, description: 'A helper', instructions: 'Be brief' })
}

/** The projection a delivered schedule prompt and its final answer leave behind. */
function scheduledTurn(text: string): Pick<WireProjector, 'items' | 'turns'> {
  return {
    items: [
      { id: 'item_user', type: 'message', role: 'user', source: 'schedule', status: 'completed', turn_id: 'turn_1', content: [{ type: 'input_text', text: 'Summarise' }] },
      { id: 'item_assistant', type: 'message', role: 'assistant', status: 'completed', turn_id: 'turn_1', content: [{ type: 'output_text', text }] },
    ],
    turns: [{ id: 'turn_1', status: 'completed' }],
  } as unknown as Pick<WireProjector, 'items' | 'turns'>
}

describe('maker bot tools', () => {
  it('registers every evolution tool and asks before all of them', async () => {
    const h = await harness()
    expect([...h.registered.keys()].sort()).toEqual([...BOT_TOOL_NAMES].sort())
    for (const name of BOT_TOOL_NAMES) {
      expect(await h.ask(name, {})).toMatchObject({ kind: 'ask' })
    }
  })

  it('ships the maker as a built-in with only the evolution tools', () => {
    const maker = builtinAgent('maker', 'deepseek-chat')
    expect(maker?.built_in).toBe(true)
    expect(maker?.instructions).toMatch(/bot/i)
    expect(maker?.host_tools?.allow).toEqual(expect.arrayContaining([...BOT_TOOL_NAMES]))
    expect(maker?.host_tools?.allow).not.toContain('web_search')
  })

  it('uses a byte-safe social_prompt length in the tool schema', async () => {
    const h = await harness()
    const schema = h.registered.get('bot_social')?.parameters as {
      properties?: Record<string, { maxLength?: number }>
    } | undefined
    const maxLength = schema?.properties?.social_prompt?.maxLength
    expect(maxLength).toBeGreaterThan(0)
    expect(maxLength!).toBeLessThanOrEqual(600)
  })

  it('does not offer bot_create: the dialog has already made the separate bot copy', async () => {
    const h = await harness()
    expect(h.registered.has('bot_create')).toBe(false)
    expect(BOT_TOOL_NAMES).not.toContain('bot_create')
  })

  it('bot_social writes only the social prompt, not the profile or agent prompt', async () => {
    const h = await harness()
    const source = await sourceAgent(h.store)
    const bot = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Ada', greeting: 'Hello' })
    const original = { ...(await getBot(h.store, h.owner, bot.id))! }

    const result = await h.call('bot_social', {
      bot_id: bot.id,
      social_prompt: 'Speak softly in rooms.',
      name: 'Hacked',
      presence: 'paused',
      greeting: 'Hacked greeting',
    })

    expect(result.social_prompt).toBe('Speak softly in rooms.')
    const after = (await getBot(h.store, h.owner, bot.id))!
    expect(after.social_prompt).toBe('Speak softly in rooms.')
    expect(after.name).toBe(original.name)
    expect(after.presence).toBe(original.presence)
    expect(after.greeting).toBe(original.greeting)
    expect((await h.store.agents.get(h.owner, bot.id))?.instructions).toBe('Be brief')
    expect((await h.call('bot_social', { bot_id: bot.id, social_prompt: 'x'.repeat(2_001) })).error).toMatch(/2,000 bytes|at most/)
  })

  it('bot_handoff refuses a target outside the room', async () => {
    const h = await harness()
    const source = await sourceAgent(h.store)
    const ada = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Ada', handle: 'ada' })
    const eve = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Eve', handle: 'eve' })
    const room = await createRoom(h.store, h.owner, { kind: 'group', member_bot_ids: [ada.id] })

    expect((await h.call('bot_handoff', { room_id: room.id, target_bot_id: eve.id, note: 'your turn' })).error).toMatch(/member/)

    const both = await createRoom(h.store, h.owner, { kind: 'group', member_bot_ids: [ada.id, eve.id] })
    const handed = await h.call('bot_handoff', { room_id: both.id, target_bot_id: eve.id, note: 'your turn' })
    expect(handed.active_bot_id).toBe(eve.id)
    expect((await getRoom(h.store, h.owner, both.id))?.active_bot_id).toBe(eve.id)
  })

  it('creates a DM with the bot greeting and adds a bot to an existing room', async () => {
    const h = await harness()
    const source = await sourceAgent(h.store)
    const ada = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Ada', handle: 'ada', greeting: 'Hello from Ada' })
    const eve = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Eve', handle: 'eve' })

    const dm = await h.call('bot_room_create', { bot_id: ada.id, kind: 'dm', name: 'Ada' })
    expect(dm.member_bot_ids).toEqual([ada.id])
    expect((await listRoomMessages(h.store, h.owner, dm.id as string)).map(message => message.text)).toContain('Hello from Ada')

    const group = await createRoom(h.store, h.owner, { kind: 'group', member_bot_ids: [ada.id] })
    const added = await h.call('bot_room_add', { room_id: group.id, bot_id: eve.id })
    expect(added.member_bot_ids).toEqual([ada.id, eve.id])
    expect((await h.call('bot_room_add', { room_id: group.id, bot_id: eve.id })).error).toMatch(/already/)
  })

  it('seeds memory from the source and refuses a foreign source', async () => {
    const h = await harness()
    const source = await sourceAgent(h.store)
    const bot = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id })
    await h.store.ensureOwner(ownerId('bob'))
    const foreign = await createSavedAgent(h.store, ownerId('bob'), { model: 'deepseek-chat', name: 'Bob', description: 'Foreign' })

    expect(await h.call('bot_memory_seed', { bot_id: bot.id })).toMatchObject({ bot_id: bot.id, notes: 2 })
    expect(h.seedMemory).toHaveBeenCalledWith(source.id, bot.id)
    expect((await h.call('bot_memory_seed', { bot_id: bot.id, source_agent_id: foreign.id })).error).toMatch(/not found/)
  })

  it('schedules only for a member bot of an existing room', async () => {
    const h = await harness()
    const source = await sourceAgent(h.store)
    const ada = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Ada', handle: 'ada' })
    const eve = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Eve', handle: 'eve' })
    const room = await createRoom(h.store, h.owner, { kind: 'group', member_bot_ids: [ada.id] })
    const timing = { kind: 'daily', time: '09:00' }

    expect((await h.call('bot_schedule', { room_id: room.id, bot_id: eve.id, title: 'Brief', prompt: 'Summarise', timing })).error).toMatch(/member/)
    const made = await h.call('bot_schedule', { room_id: room.id, bot_id: ada.id, title: 'Brief', prompt: 'Summarise', timing })
    expect(made.id).toBe('sched_1')
    expect(h.createRoomSchedule).toHaveBeenCalledWith({
      title: 'Brief',
      prompt: 'Summarise',
      timing,
      delivery: { kind: 'room', room_id: room.id, bot_id: ada.id },
    })
  })

  it('posts one result card when a scheduled room turn completes with text', async () => {
    const h = await harness()
    const source = await sourceAgent(h.store)
    const ada = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Ada', handle: 'ada' })
    const room = await createRoom(h.store, h.owner, { kind: 'group', member_bot_ids: [ada.id] })

    const result = roomScheduleResultOf(scheduledTurn('Daily summary'), 'turn_1')
    expect(result).toBe('Daily summary')
    const posted = await deliverRoomScheduleResult(h.store, h.owner, {
      room_id: room.id, bot_id: ada.id, session_id: 'sess_schedule_1', text: result ?? '',
    })
    expect(posted).toMatchObject({
      author: { kind: 'bot', bot_id: ada.id },
      role: 'assistant',
      text: 'Daily summary',
      session_id: 'sess_schedule_1',
    })
    expect((await listRoomMessages(h.store, h.owner, room.id)).map(message => message.text)).toEqual(['Daily summary'])
  })

  it('does not post a deleted bot\'s scheduled result into a room', async () => {
    const h = await harness()
    const source = await sourceAgent(h.store)
    const ada = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Ada', handle: 'ada' })
    const room = await createRoom(h.store, h.owner, { kind: 'group', member_bot_ids: [ada.id] })
    await deleteBot(h.store, h.owner, ada.id)

    expect(await deliverRoomScheduleResult(h.store, h.owner, {
      room_id: room.id, bot_id: ada.id, session_id: 'sess_schedule_1', text: 'Daily summary',
    })).toBeUndefined()
    expect(await listRoomMessages(h.store, h.owner, room.id)).toHaveLength(0)
  })

  it('leaves a quiet scheduled turn out of the room transcript', async () => {
    const h = await harness()
    const source = await sourceAgent(h.store)
    const ada = await evolveAgentToBot(h.store, h.owner, { source_agent_id: source.id, name: 'Ada', handle: 'ada' })
    const room = await createRoom(h.store, h.owner, { kind: 'group', member_bot_ids: [ada.id] })

    const result = roomScheduleResultOf(scheduledTurn('   '), 'turn_1')
    expect(result).toBeUndefined()
    expect(await deliverRoomScheduleResult(h.store, h.owner, {
      room_id: room.id, bot_id: ada.id, session_id: 'sess_schedule_1', text: result ?? '',
    })).toBeUndefined()
    expect(await listRoomMessages(h.store, h.owner, room.id)).toHaveLength(0)
  })
})
