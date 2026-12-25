import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { QueueEntry } from 'chat'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSqliteState } from '../src/channels/sqlite-state.ts'
import { migrateSqlite } from '../src/store/sqlite/migrate.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agentry-state-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function open(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  migrateSqlite(db)
  return db
}

const entry = (text: string, expiresAt = Date.now() + 60_000): QueueEntry => ({ enqueuedAt: Date.now(), expiresAt, message: { text } as unknown as QueueEntry['message'] })

describe('SQLite channel state', () => {
  it('thread subscriptions survive closing and reopening the SQLite file', async () => {
    const file = join(dir, 'a.db')
    const first = open(file)
    await createSqliteState(first).subscribe('telegram:1')
    first.close()
    const second = open(file)
    const state = createSqliteState(second)
    expect(await state.isSubscribed('telegram:1')).toBe(true)
    expect(await state.isSubscribed('telegram:2')).toBe(false)
    await state.unsubscribe('telegram:1')
    expect(await state.isSubscribed('telegram:1')).toBe(false)
    second.close()
  })

  it('a queued message is dequeued once, in order, and expired ones are dropped', async () => {
    const state = createSqliteState(open(join(dir, 'a.db')))
    expect(await state.enqueue('t', entry('one'), 10)).toBe(1)
    expect(await state.enqueue('t', entry('two'), 10)).toBe(2)
    await state.enqueue('t', entry('stale', Date.now() - 1), 10)
    expect(await state.queueDepth('t')).toBe(2)
    expect((await state.dequeue('t'))?.message).toMatchObject({ text: 'one' })
    expect((await state.dequeue('t'))?.message).toMatchObject({ text: 'two' })
    expect(await state.dequeue('t')).toBeNull()
  })

  it('a full queue keeps the newest entries', async () => {
    const state = createSqliteState(open(join(dir, 'a.db')))
    for (const text of ['a', 'b', 'c']) await state.enqueue('t', entry(text), 2)
    expect((await state.dequeue('t'))?.message).toMatchObject({ text: 'b' })
  })

  it('a lock is held until released or expired', async () => {
    const state = createSqliteState(open(join(dir, 'a.db')))
    const lock = await state.acquireLock('t', 60_000)
    expect(lock).not.toBeNull()
    expect(await state.acquireLock('t', 60_000)).toBeNull()
    expect(await state.extendLock(lock!, 60_000)).toBe(true)
    await state.releaseLock(lock!)
    expect(await state.acquireLock('t', 1)).not.toBeNull()
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(await state.acquireLock('t', 60_000)).not.toBeNull()
  })

  it('cache values expire, setIfNotExists does not overwrite a live value, lists keep a maximum', async () => {
    const state = createSqliteState(open(join(dir, 'a.db')))
    await state.set('k', { a: 1 })
    expect(await state.get('k')).toEqual({ a: 1 })
    expect(await state.setIfNotExists('k', 2)).toBe(false)
    await state.set('short', 'x', 1)
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(await state.get('short')).toBeNull()
    expect(await state.setIfNotExists('short', 'y')).toBe(true)
    await state.delete('k')
    expect(await state.get('k')).toBeNull()
    for (const n of [1, 2, 3]) await state.appendToList('l', n, { maxLength: 2 })
    expect(await state.getList('l')).toEqual([2, 3])
  })
})
