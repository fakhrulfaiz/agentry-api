/**
 * The maker's evolution tools: all steps are owner-scoped, approval-gated,
 * and write profile/room data rather than harness instructions.
 */

import { describe, expect, it, vi } from 'vitest'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { builtinAgent } from '../src/builtin-agents.ts'
import { evolveAgentToBot } from '../src/bot-records.ts'
import { BOT_TOOL_NAMES, mountBotTools, type BotToolsDeps } from '../src/mount-bot-tools.ts'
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

  it('does not offer bot_create: the dialog has already made the separate bot copy', async () => {
    const h = await harness()
    expect(h.registered.has('bot_create')).toBe(false)
    expect(BOT_TOOL_NAMES).not.toContain('bot_create')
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




})
