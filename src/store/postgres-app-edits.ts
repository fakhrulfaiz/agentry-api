/** The `app_edits` table behind `Store.appEdits`. */

import type pg from 'pg'
import type { OwnerId } from '../auth/authenticator.ts'
import type { AppEditCollection, AppEditRow } from './store.ts'

const COLUMNS = 'owner_id, session_id, app_id, title, kind, html, created_at'

interface EditDbRow {
  owner_id: string
  session_id: string
  app_id: string
  title: string
  kind: AppEditRow['kind']
  html: string
  created_at: Date
}

function fromDb(row: EditDbRow): AppEditRow {
  return { owner: row.owner_id as OwnerId, sessionId: row.session_id, appId: row.app_id, title: row.title, kind: row.kind, html: row.html, createdAtMs: row.created_at.getTime() }
}

/**
 * @param pool - connection pool.
 * @returns the app edit collection over the `app_edits` table.
 */
export function appEditCollection(pool: pg.Pool): AppEditCollection {
  return {
    async put(row) {
      await pool.query(
        `insert into app_edits (${COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (session_id, app_id) do update set title = excluded.title, kind = excluded.kind, html = excluded.html, created_at = excluded.created_at`,
        [row.owner, row.sessionId, row.appId, row.title, row.kind, row.html, new Date(row.createdAtMs)])
    },
    async get(owner, sessionId, appId) {
      const result = await pool.query<EditDbRow>(`select ${COLUMNS} from app_edits where owner_id = $1 and session_id = $2 and app_id = $3`, [owner, sessionId, appId])
      return result.rows[0] === undefined ? undefined : fromDb(result.rows[0])
    },
    async list(owner, sessionId) {
      const result = await pool.query<EditDbRow>(`select ${COLUMNS} from app_edits where owner_id = $1 and session_id = $2`, [owner, sessionId])
      return result.rows.map(fromDb)
    },
  }
}
