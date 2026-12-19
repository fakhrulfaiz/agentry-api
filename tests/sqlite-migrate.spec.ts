/** SQLite file lifecycle: schema versions, reopening, version refusal, locking, permissions. */

import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { migrateSqlite, SQLITE_SCHEMA_VERSION, StoreVersionError } from '../src/store/sqlite/migrate.ts'
import { openSqliteStore, StoreLockedError } from '../src/store/sqlite/open.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agentry-sqlite-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('SQLite file lifecycle', () => {
  it('a new file gets the v1 schema and schema_version 1', async () => {
    const file = join(dir, 'a.db')
    const store = await openSqliteStore(file)
    await store.close()
    const db = new DatabaseSync(file)
    expect(db.prepare('select version from schema_version').all()).toEqual([{ version: 1 }])
    expect(SQLITE_SCHEMA_VERSION).toBe(1)
    expect(db.prepare("select count(*) as n from sqlite_master where name = 'agents'").get()).toEqual({ n: 1 })
    db.close()
  })

  it('reopening the same file keeps the data', async () => {
    const file = join(dir, 'a.db')
    const first = await openSqliteStore(file)
    await first.ensureOwner(ownerId('local'))
    await first.close()
    const second = await openSqliteStore(file)
    expect(await second.ensureOwner(ownerId('local'))).toBeUndefined()
    await second.close()
    const db = new DatabaseSync(file)
    expect(db.prepare('select id from owners').all()).toEqual([{ id: 'local' }])
    db.close()
  })

  it('a file with a newer schema_version refuses to open (StoreVersionError)', async () => {
    const file = join(dir, 'a.db')
    await (await openSqliteStore(file)).close()
    const db = new DatabaseSync(file)
    db.exec('update schema_version set version = 99')
    db.close()
    await expect(openSqliteStore(file)).rejects.toBeInstanceOf(StoreVersionError)
  })

  it('migrating twice is idempotent', () => {
    const db = new DatabaseSync(':memory:')
    migrateSqlite(db)
    migrateSqlite(db)
    expect(db.prepare('select version from schema_version').all()).toEqual([{ version: SQLITE_SCHEMA_VERSION }])
    db.close()
  })

  it('a second open of a locked file fails with a named error within busy_timeout', async () => {
    const file = join(dir, 'a.db')
    const first = await openSqliteStore(file)
    const started = Date.now()
    await expect(openSqliteStore(file, { busyTimeoutMs: 200 })).rejects.toBeInstanceOf(StoreLockedError)
    expect(Date.now() - started).toBeLessThan(3000)
    await first.close()
    await (await openSqliteStore(file)).close()
  })

  it('the file mode is 0600 and its directory 0700', async () => {
    const file = join(dir, 'sub', 'a.db')
    await (await openSqliteStore(file)).close()
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'sub')).mode & 0o777).toBe(0o700)
  })
})
