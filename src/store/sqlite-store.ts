/**
 * `Store` over SQLite (`node:sqlite`, no native add-on), for the single-user local edition.
 *
 * The Postgres store files are reused through `sqlite/pg-compat.ts`; only recall search and one `distinct on`
 * query are written for SQLite (`sqlite/learning.ts`). The schema is `sqlite/schema.sql`, versioned by
 * `sqlite/migrate.ts`; `sqlite/open.ts` opens a file.
 */

import type { DatabaseSync } from 'node:sqlite'
import type pg from 'pg'
import { openCompat } from './sqlite/pg-compat.ts'
import { sqliteLearningData, sqliteUsage } from './sqlite/learning.ts'
import { createSqliteState } from '../channels/sqlite-state.ts'
import { storeOverPool } from './postgres.ts'
import type { Store } from './store.ts'

/**
 * @param db - open database with the schema applied.
 * @returns the store; `close()` closes the database.
 */
export function storeOnDatabase(db: DatabaseSync): Store {
  const { pool, close } = openCompat(db)
  const base = storeOverPool(pool as unknown as pg.Pool, () => { close(); return Promise.resolve() })
  return {
    ...base,
    databaseInfo: () => {
      const one = (name: string): number => Number(Object.values(db.prepare(`pragma ${name}`).get() ?? {})[0] ?? 0)
      return Promise.resolve({ name: 'SQLite', bytes: one('page_count') * one('page_size') })
    },
    learningData: sqliteLearningData(base.learningData, pool),
    usage: sqliteUsage(base.usage, pool),
    channelState: keyPrefix => createSqliteState(db, keyPrefix),
  }
}
