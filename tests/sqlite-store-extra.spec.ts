/** SPIKE: SQLite store checks for areas the shared contract does not cover (channels, external runs, file persistence, close). */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { openSqliteStore } from '../src/store/sqlite-store.ts'

const A = ownerId('alice')
const B = ownerId('bob')

describe('SQLite store extras', () => {
  it('channels: pair code is redeemed once under concurrency; bind re-points an identity and clears the session', async () => {
    const store = await openSqliteStore(':memory:')
    await store.ensureOwner(A)
    await store.ensureOwner(B)
    const now = new Date()
    await store.channelCodes.create({ id: 'chc_1', ownerId: A, provider: 'telegram', agentId: null, codeHash: 'h1', expiresAt: new Date(now.getTime() + 60_000), consumedAt: null, createdAt: now })
    const [x, y] = await Promise.all([store.channelCodes.consume('h1', 'telegram', 'u1'), store.channelCodes.consume('h1', 'telegram', 'u1')])
    expect([x, y].filter(Boolean)).toHaveLength(1)
    const rebound = await store.channelBindings.bind(B, 'telegram', 'u1', null)
    expect(rebound.ownerId).toBe(B)
    expect(rebound.createdAt).toBeInstanceOf(Date)
    expect(await store.channelBindings.list(A)).toEqual([])
    await store.channelCodes.create({ id: 'chc_2', ownerId: A, provider: 'telegram', agentId: null, codeHash: 'h2', expiresAt: new Date(now.getTime() - 1000), consumedAt: null, createdAt: now })
    expect(await store.channelCodes.consume('h2', 'telegram', 'u2')).toBeUndefined()
    await store.channelConfigs.put({ provider: 'telegram', sealed: 's', last4: '1234', updatedBy: 'x', updatedAt: new Date() })
    expect((await store.channelConfigs.get('telegram'))?.last4).toBe('1234')
    await store.close()
  })

  it('external runs: put is owner guarded, interruptRunning flips running runs', async () => {
    const store = await openSqliteStore(':memory:')
    await store.ensureOwner(A)
    await store.sessions.insert({ id: 's1', ownerId: A, agentId: null, environmentId: null, projectId: null, dshSessionId: 's1', status: 'idle', lastError: null, model: 'm', reasoningEffort: null, body: null, createdAt: new Date(), updatedAt: new Date() })
    const run = { id: 'r1', session_id: 's1', status: 'running', created_at: 1_800_000_000 } as never
    await store.externalRuns.put(A, run)
    expect(await store.externalRuns.interruptRunning()).toBe(1)
    const [got] = await store.externalRuns.list(A, 's1') as unknown as Array<{ status: string; closed_at: number }>
    expect(got?.status).toBe('interrupted')
    expect(typeof got?.closed_at).toBe('number')
    await store.close()
  })

  it('persists to a file across reopen, and rejects calls after close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentry-sqlite-'))
    try {
      const file = join(dir, 'agentry.db')
      const first = await openSqliteStore(file)
      await first.ensureOwner(A)
      await first.secrets.put(A, 'vault:X', { sealed: 'sealed', last4: '1234' })
      await first.close()
      const second = await openSqliteStore(file)
      expect((await second.secrets.get(A, 'vault:X'))?.last4).toBe('1234')
      await second.close()
      await expect(second.ensureOwner(A)).rejects.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
