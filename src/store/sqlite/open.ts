/** Open a SQLite database file for the local edition: private permissions, WAL, one process at a time. */

import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Store } from '../store.ts'
import { storeOnDatabase } from '../sqlite-store.ts'
import { migrateSqlite } from './migrate.ts'

/** Another process has the database file open. */
export class StoreLockedError extends Error {
  /** @param file - the database path. */
  constructor(file: string) {
    super(`The database file ${file} is in use by another Agentry process (database is locked). Stop it, or use a different file.`)
    this.name = 'StoreLockedError'
  }
}

/** Options for `openSqliteStore`. */
export interface OpenSqliteOptions {
  /** How long to wait for another process's lock, in ms. Default 5000. */
  busyTimeoutMs?: number
}

/**
 * Open (and create when new) a SQLite store. A file is created mode 0600 in a directory created 0700. WAL with
 * `synchronous=NORMAL` keeps the file openable after a crash; an exclusive lock makes a second process fail
 * with `StoreLockedError` instead of sharing the file.
 * @param file - database file path, or `:memory:`.
 * @param options - tuning.
 * @returns the store; `close()` closes the file.
 * @throws StoreVersionError when the file is from a newer build; StoreLockedError when in use.
 */
export async function openSqliteStore(file: string, options: OpenSqliteOptions = {}): Promise<Store> {
  const memory = file === ':memory:'
  if (!memory) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    closeSync(openSync(file, 'a', 0o600))
    chmodSync(file, 0o600)
  }
  const db = new DatabaseSync(file)
  try {
    db.exec(`pragma busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`)
    if (!memory) db.exec('pragma journal_mode = wal; pragma locking_mode = exclusive')
    db.exec('pragma foreign_keys = on; pragma synchronous = normal')
    migrateSqlite(db)
  } catch (error) {
    db.close()
    if (error instanceof Error && /database is locked|SQLITE_BUSY/i.test(error.message)) throw new StoreLockedError(file)
    throw error
  }
  return storeOnDatabase(db)
}
