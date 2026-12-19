/**
 * SPIKE: `Store` over SQLite (`node:sqlite`, no native add-on). Single-user local edition.
 *
 * The Postgres store files are reused through `sqlite/pg-compat.ts`; only recall search and one `distinct on`
 * query are written for SQLite (`sqlite/learning.ts`). The schema is one file, `sqlite/schema.sql`.
 */

import { readFileSync } from 'node:fs'
import type pg from 'pg'
import { openCompat } from './sqlite/pg-compat.ts'
import { sqliteLearningData, sqliteUsage } from './sqlite/learning.ts'
import { storeOverPool } from './postgres.ts'
import type { Store } from './store.ts'

const SCHEMA = readFileSync(new URL('./sqlite/schema.sql', import.meta.url), 'utf8')

/**
 * Open (and create when new) a SQLite store.
 * @param file - database file path, or `:memory:`.
 * @returns the store; `close()` closes the file.
 */
export function openSqliteStore(file: string): Promise<Store> {
  const { pool, close } = openCompat(file, SCHEMA)
  const base = storeOverPool(pool as unknown as pg.Pool, () => { close(); return Promise.resolve() })
  return Promise.resolve({
    ...base,
    learningData: sqliteLearningData(base.learningData, pool),
    usage: sqliteUsage(base.usage, pool),
  })
}
