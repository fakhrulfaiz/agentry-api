import type pg from 'pg'
import type { OpsSetting, OpsSettingsStore } from '../ops/store.ts'

/** @returns the collection over `ops_settings`. */
export function opsSettingsStore(pool: pg.Pool): OpsSettingsStore {
  return {
    async get(key) {
      return (await pool.query<OpsSetting>('select body, sealed from ops_settings where key = $1', [key])).rows[0]
    },
    async put(key, { body, sealed }) {
      await pool.query(
        'insert into ops_settings (key, body, sealed, updated_at) values ($1, $2::jsonb, $3, now()) on conflict (key) do update set body = excluded.body, sealed = excluded.sealed, updated_at = excluded.updated_at',
        [key, JSON.stringify(body), sealed],
      )
    },
    async list(prefix) {
      const rows = (await pool.query<OpsSetting & { key: string }>('select key, body, sealed from ops_settings order by key')).rows
      return rows.filter(row => row.key.startsWith(prefix))
    },
  }
}
