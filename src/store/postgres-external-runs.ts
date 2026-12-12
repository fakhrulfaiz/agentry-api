/** The `external_runs` table behind `Store.externalRuns`. */

import type pg from 'pg'
import type { ExternalRun } from '../coding/runs.ts'
import type { ExternalRunCollection } from './store.ts'

/**
 * @param pool - connection pool.
 * @returns the external run collection over the `external_runs` table.
 */
export function externalRunCollection(pool: pg.Pool): ExternalRunCollection {
  return {
    async put(owner, run) {
      await pool.query(
        `insert into external_runs (id, owner_id, session_id, body, created_at) values ($1, $2, $3, $4, to_timestamp($5))
         on conflict (id) do update set body = excluded.body, updated_at = now() where external_runs.owner_id = excluded.owner_id`,
        [run.id, owner, run.session_id, run, run.created_at],
      )
    },
    async list(owner, sessionId) {
      const result = await pool.query<{ body: ExternalRun }>('select body from external_runs where owner_id = $1 and session_id = $2 order by created_at, id', [owner, sessionId])
      return result.rows.map(row => row.body)
    },
    async interruptRunning() {
      const result = await pool.query(
        `update external_runs
         set body = body || jsonb_build_object('status', 'interrupted', 'closed_at', extract(epoch from now())::bigint), updated_at = now()
         where body->>'status' = 'running'`,
      )
      return result.rowCount ?? 0
    },
  }
}
