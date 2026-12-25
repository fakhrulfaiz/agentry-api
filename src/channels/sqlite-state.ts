/**
 * Chat SDK state on SQLite: thread subscriptions, locks, cache, lists and queues in the `chat_state_*`
 * tables of the local database. The operations follow `@chat-adapter/state-pg`; times are epoch milliseconds.
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Lock, QueueEntry, StateAdapter } from 'chat'

/**
 * @param db - open database with the v1 schema.
 * @param keyPrefix - namespace for every row (default `agentry-channels`, as the Postgres edition).
 * @returns a Chat SDK state adapter over the file.
 */
export function createSqliteState(db: DatabaseSync, keyPrefix = 'agentry-channels'): StateAdapter {
  const now = (): number => Date.now()
  const live = (column: string): string => `(${column} is null or ${column} > ?)`
  const one = (sql: string, ...params: Array<string | number | null>): Record<string, unknown> | undefined =>
    db.prepare(sql).get(...params) as Record<string, unknown> | undefined
  const run = (sql: string, ...params: Array<string | number | null>): number => Number(db.prepare(sql).run(...params).changes)

  return {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    subscribe(threadId) {
      run('insert or ignore into chat_state_subscriptions (key_prefix, thread_id) values (?, ?)', keyPrefix, threadId)
      return Promise.resolve()
    },
    unsubscribe(threadId) {
      run('delete from chat_state_subscriptions where key_prefix = ? and thread_id = ?', keyPrefix, threadId)
      return Promise.resolve()
    },
    isSubscribed(threadId) {
      return Promise.resolve(one('select 1 as x from chat_state_subscriptions where key_prefix = ? and thread_id = ?', keyPrefix, threadId) !== undefined)
    },
    acquireLock(threadId, ttlMs) {
      const token = `sq_${randomUUID()}`
      const expiresAt = now() + ttlMs
      const changed = run(
        `insert into chat_state_locks (key_prefix, thread_id, token, expires_at) values (?, ?, ?, ?)
         on conflict (key_prefix, thread_id) do update set token = excluded.token, expires_at = excluded.expires_at
         where chat_state_locks.expires_at <= ?`,
        keyPrefix, threadId, token, expiresAt, now(),
      )
      return Promise.resolve(changed === 0 ? null : { threadId, token, expiresAt })
    },
    forceReleaseLock(threadId) {
      run('delete from chat_state_locks where key_prefix = ? and thread_id = ?', keyPrefix, threadId)
      return Promise.resolve()
    },
    releaseLock(lock: Lock) {
      run('delete from chat_state_locks where key_prefix = ? and thread_id = ? and token = ?', keyPrefix, lock.threadId, lock.token)
      return Promise.resolve()
    },
    extendLock(lock: Lock, ttlMs) {
      return Promise.resolve(run(
        'update chat_state_locks set expires_at = ? where key_prefix = ? and thread_id = ? and token = ? and expires_at > ?',
        now() + ttlMs, keyPrefix, lock.threadId, lock.token, now(),
      ) > 0)
    },
    get<T = unknown>(key: string) {
      const row = one(`select value from chat_state_cache where key_prefix = ? and cache_key = ? and ${live('expires_at')}`, keyPrefix, key, now())
      if (row === undefined) {
        run('delete from chat_state_cache where key_prefix = ? and cache_key = ? and expires_at <= ?', keyPrefix, key, now())
        return Promise.resolve(null)
      }
      const text = row['value'] as string
      try { return Promise.resolve(JSON.parse(text) as T) } catch { return Promise.resolve(text as T) }
    },
    set(key, value, ttlMs) {
      run(
        `insert into chat_state_cache (key_prefix, cache_key, value, expires_at) values (?, ?, ?, ?)
         on conflict (key_prefix, cache_key) do update set value = excluded.value, expires_at = excluded.expires_at`,
        keyPrefix, key, JSON.stringify(value), ttlMs ? now() + ttlMs : null,
      )
      return Promise.resolve()
    },
    setIfNotExists(key, value, ttlMs) {
      return Promise.resolve(run(
        `insert into chat_state_cache (key_prefix, cache_key, value, expires_at) values (?, ?, ?, ?)
         on conflict (key_prefix, cache_key) do update set value = excluded.value, expires_at = excluded.expires_at
         where chat_state_cache.expires_at is not null and chat_state_cache.expires_at <= ?`,
        keyPrefix, key, JSON.stringify(value), ttlMs ? now() + ttlMs : null, now(),
      ) > 0)
    },
    delete(key) {
      run('delete from chat_state_cache where key_prefix = ? and cache_key = ?', keyPrefix, key)
      return Promise.resolve()
    },
    appendToList(key, value, options) {
      const expiresAt = options?.ttlMs ? now() + options.ttlMs : null
      run('insert into chat_state_lists (key_prefix, list_key, value, expires_at) values (?, ?, ?, ?)', keyPrefix, key, JSON.stringify(value), expiresAt)
      if (options?.maxLength) {
        run(
          `delete from chat_state_lists where key_prefix = ? and list_key = ? and seq in (
             select seq from chat_state_lists where key_prefix = ? and list_key = ? order by seq asc
             limit max((select count(*) from chat_state_lists where key_prefix = ? and list_key = ?) - ?, 0))`,
          keyPrefix, key, keyPrefix, key, keyPrefix, key, options.maxLength,
        )
      }
      if (expiresAt !== null) run('update chat_state_lists set expires_at = ? where key_prefix = ? and list_key = ?', expiresAt, keyPrefix, key)
      return Promise.resolve()
    },
    getList<T = unknown>(key: string) {
      const rows = db.prepare(`select value from chat_state_lists where key_prefix = ? and list_key = ? and ${live('expires_at')} order by seq asc`).all(keyPrefix, key, now()) as Array<{ value: string }>
      return Promise.resolve(rows.map(row => JSON.parse(row.value) as T))
    },
    enqueue(threadId, entry: QueueEntry, maxSize) {
      run('delete from chat_state_queues where key_prefix = ? and thread_id = ? and expires_at <= ?', keyPrefix, threadId, now())
      run('insert into chat_state_queues (key_prefix, thread_id, value, expires_at) values (?, ?, ?, ?)', keyPrefix, threadId, JSON.stringify(entry), entry.expiresAt)
      if (maxSize > 0) {
        run(
          `delete from chat_state_queues where key_prefix = ? and thread_id = ? and seq in (
             select seq from chat_state_queues where key_prefix = ? and thread_id = ? and expires_at > ? order by seq asc
             limit max((select count(*) from chat_state_queues where key_prefix = ? and thread_id = ? and expires_at > ?) - ?, 0))`,
          keyPrefix, threadId, keyPrefix, threadId, now(), keyPrefix, threadId, now(), maxSize,
        )
      }
      return Promise.resolve(Number(one('select count(*) as depth from chat_state_queues where key_prefix = ? and thread_id = ? and expires_at > ?', keyPrefix, threadId, now())!['depth']))
    },
    dequeue(threadId) {
      run('delete from chat_state_queues where key_prefix = ? and thread_id = ? and expires_at <= ?', keyPrefix, threadId, now())
      const row = one(
        `delete from chat_state_queues where key_prefix = ? and thread_id = ? and seq = (
           select seq from chat_state_queues where key_prefix = ? and thread_id = ? and expires_at > ? order by seq asc limit 1)
         returning value`,
        keyPrefix, threadId, keyPrefix, threadId, now(),
      )
      return Promise.resolve(row === undefined ? null : JSON.parse(row['value'] as string) as QueueEntry)
    },
    queueDepth(threadId) {
      return Promise.resolve(Number(one('select count(*) as depth from chat_state_queues where key_prefix = ? and thread_id = ? and expires_at > ?', keyPrefix, threadId, now())!['depth']))
    },
  }
}
