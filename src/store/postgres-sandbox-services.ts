import type pg from 'pg'
import type { SandboxServiceRow, SandboxServiceStore } from '../sandbox/services.ts'

export function sandboxServiceStore(pool: pg.Pool): SandboxServiceStore {
  return {
    async list() {
      return (await pool.query<SandboxServiceRow>('select id, body, sealed from sandbox_services order by created_at, id')).rows
    },
    async put(row) {
      await pool.query('insert into sandbox_services (id, body, sealed) values ($1, $2, $3) on conflict (id) do update set body = excluded.body, sealed = excluded.sealed', [row.id, JSON.stringify(row.body), row.sealed])
    },
    async delete(id) {
      await pool.query('delete from sandbox_services where id = $1', [id])
    },
    async sandboxes() {
      const rows = (await pool.query<{ body: { provider_metadata?: Record<string, string> } }>("select body from environments where provider = 'sandbox'")).rows
      return rows.flatMap(({ body: { provider_metadata: meta = {} } }) => (meta['sandbox_id'] === undefined ? [] : [{ sandbox_id: meta['sandbox_id'], service_id: meta['service_id'] ?? null }]))
    },
  }
}
