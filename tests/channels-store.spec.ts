import { describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { MemoryStore } from './support/memory-store.ts'

describe('channel pairing store', () => {
  it('redeems a pair code once and keeps the provider identity owner-scoped', async () => {
    const store = new MemoryStore()
    const alice = ownerId('alice')
    const bob = ownerId('bob')
    await store.ensureOwner(alice)
    await store.ensureOwner(bob)
    const now = new Date()
    await store.channelCodes.create({ id: 'chc_1', ownerId: alice, provider: 'telegram', agentId: null, codeHash: 'hash-1', expiresAt: new Date(now.getTime() + 60_000), consumedAt: null, createdAt: now })
    const [first, replay] = await Promise.all([
      store.channelCodes.consume('hash-1', 'telegram', 'platform-user-1'),
      store.channelCodes.consume('hash-1', 'telegram', 'platform-user-1'),
    ])
    expect([first, replay].filter(Boolean)).toHaveLength(1)
    expect((await store.channelBindings.list(alice)).map(row => row.platformUserId)).toEqual(['platform-user-1'])
    const rebound = await store.channelBindings.bind(bob, 'telegram', 'platform-user-1', null)
    expect(rebound.ownerId).toBe(bob)
    expect(rebound.sessionId).toBeNull()
    expect(await store.channelBindings.list(alice)).toEqual([])
  })

  it('does not redeem an expired code', async () => {
    const store = new MemoryStore()
    const alice = ownerId('alice')
    await store.ensureOwner(alice)
    const now = new Date()
    await store.channelCodes.create({ id: 'chc_expired', ownerId: alice, provider: 'telegram', agentId: null, codeHash: 'expired', expiresAt: new Date(now.getTime() - 1), consumedAt: null, createdAt: now })
    expect(await store.channelCodes.consume('expired', 'telegram', 'platform-user-1')).toBeUndefined()
  })
})
