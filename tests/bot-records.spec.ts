/**
 * Bot evolution copies a saved agent into a separate bot row and profile.
 */

import { describe, expect, it } from 'vitest'
import { createSavedAgent } from '../src/agent-service.ts'
import { ownerId } from '../src/auth/authenticator.ts'
import { evolveAgentToBot, isBotAgent, updateBotProfile } from '../src/bot-records.ts'
import { MemoryStore } from './support/memory-store.ts'

describe('bot records', () => {
  it('evolves a saved agent into a separate bot without changing the source', async () => {
    const store = new MemoryStore()
    const owner = ownerId('alice')
    await store.ensureOwner(owner)
    const source = await createSavedAgent(store, owner, {
      model: 'deepseek-chat',
      name: 'Ada',
      description: 'Research helper',
      instructions: 'Be brief',
      metadata: { icon: 'sparkles', color: 'blue' },
    })
    const bot = await evolveAgentToBot(store, owner, { source_agent_id: source.id })

    expect(bot.source_agent_id).toBe(source.id)
    expect(bot.bot_id).toBe(bot.id)
    expect(bot.handle).toBeTruthy()
    expect(bot.presence).toBe('available')
    expect(bot.contact_scope).toBeNull()
    expect(bot.icon).toBe('sparkles')
    expect(bot.color).toBe('blue')

    const row = await store.agents.get(owner, bot.id)
    expect(row?.metadata.kind).toBe('bot')
    expect(row?.metadata.icon).toBe('sparkles')
    expect(row?.id).not.toBe(source.id)
    expect(row?.instructions).toBe('Be brief')
    expect((await store.agents.get(owner, source.id))?.instructions).toBe('Be brief')

    expect(isBotAgent({ metadata: { kind: 'bot' } })).toBe(true)
    expect(isBotAgent(source)).toBe(false)
  })

  it('refuses a handle already used by the owner and an agent owned by someone else', async () => {
    const store = new MemoryStore()
    const alice = ownerId('alice')
    const bob = ownerId('bob')
    await store.ensureOwner(alice)
    await store.ensureOwner(bob)
    const source = await createSavedAgent(store, alice, { model: 'deepseek-chat', name: 'Ada', description: 'Helper' })
    const first = await evolveAgentToBot(store, alice, { source_agent_id: source.id, handle: 'ada' })
    expect(first.handle).toBe('ada')

    await expect(evolveAgentToBot(store, alice, { source_agent_id: source.id, handle: 'ada' })).rejects.toThrow(/handle/)
    const bobAgent = await createSavedAgent(store, bob, { model: 'deepseek-chat', name: 'Bob', description: 'Helper' })
    await expect(evolveAgentToBot(store, alice, { source_agent_id: bobAgent.id })).rejects.toThrow(/not found/)
  })

  it('updates a bot avatar, validates values, and keeps the agent row in sync', async () => {
    const store = new MemoryStore()
    const owner = ownerId('alice')
    await store.ensureOwner(owner)
    const source = await createSavedAgent(store, owner, {
      model: 'deepseek-chat', name: 'Ada', description: 'Helper',
      metadata: { icon: 'sparkles', color: 'blue' },
    })
    const bot = await evolveAgentToBot(store, owner, { source_agent_id: source.id })

    const changed = await updateBotProfile(store, owner, bot.id, { icon: 'mail', color: 'teal' })
    expect(changed).toMatchObject({ icon: 'mail', color: 'teal' })
    expect(await updateBotProfile(store, owner, bot.id, { mascot_body: 'ghost', mascot_face: 'cool', mascot_texture: 'plush' })).toMatchObject({ mascot_body: 'ghost', mascot_face: 'cool', mascot_texture: 'plush' })
    await expect(updateBotProfile(store, owner, bot.id, { mascot_texture: 'gold' as never })).rejects.toThrow('mascot_texture must be one of')
    expect((await store.agents.get(owner, bot.id))?.metadata).toMatchObject({
      icon: 'mail', color: 'teal', kind: 'bot',
    })
    expect((await store.agents.get(owner, source.id))?.metadata).toMatchObject({
      icon: 'sparkles', color: 'blue',
    })

    await expect(updateBotProfile(store, owner, bot.id, { icon: 'nope' }))
      .rejects.toThrow(/icon must be one of/)
    await expect(updateBotProfile(store, owner, bot.id, { color: 'mauve' }))
      .rejects.toThrow(/color must be one of/)
  })
})
