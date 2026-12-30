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
  it('a new file gets every upgrade, and a version 1 file gets the newer tables', async () => {
    const file = join(dir, 'a.db')
    const store = await openSqliteStore(file)
    await store.close()
    const db = new DatabaseSync(file)
    expect(db.prepare('select version from schema_version').all()).toEqual([{ version: SQLITE_SCHEMA_VERSION }])
    expect(db.prepare("select count(*) as n from sqlite_master where name in ('agents', 'addons')").get()).toEqual({ n: 2 })
    db.exec('drop index sessions_owner_updated_idx; drop table ops_settings; drop table sandbox_services; drop table addons; alter table published_sites drop column domain; alter table published_sites drop column domain_proof; alter table published_sites drop column domain_live_at; update schema_version set version = 1')
    db.close()
    await (await openSqliteStore(file)).close()
    const again = new DatabaseSync(file)
    expect(again.prepare("select count(*) as n from sqlite_master where name in ('addons', 'ops_settings')").get()).toEqual({ n: 2 })
    expect(again.prepare("select count(*) as n from pragma_table_info('published_sites') where name like 'domain%'").get()).toEqual({ n: 3 })
    again.close()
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
