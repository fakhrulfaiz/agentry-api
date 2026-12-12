import type pg from 'pg'
import { randomUUID } from 'node:crypto'
import type { OwnerId } from '../auth/authenticator.ts'
import type { ChannelBinding, ChannelBindingStore, ChannelCodeStore, ChannelPairCode, ChannelConfigRecord, ChannelConfigStore } from '../channels/types.ts'

interface BindingRow { id: string; owner_id: string; provider: string; platform_user_id: string; agent_id: string | null; session_id: string | null; created_at: Date; updated_at: Date }
function binding(row: BindingRow): ChannelBinding {
  return { id: row.id, ownerId: row.owner_id as OwnerId, provider: row.provider, platformUserId: row.platform_user_id, agentId: row.agent_id, sessionId: row.session_id, createdAt: row.created_at, updatedAt: row.updated_at }
}
const COLUMNS = 'id, owner_id, provider, platform_user_id, agent_id, session_id, created_at, updated_at'
const newId = (): string => `chb_${randomUUID().replaceAll('-', '')}`

export function channelBindingStore(pool: pg.Pool): ChannelBindingStore {
  return {
    async list(owner) {
      const result = await pool.query<BindingRow>(`select ${COLUMNS} from channel_bindings where owner_id = $1 order by created_at desc, id`, [owner])
      return result.rows.map(binding)
    },
    async find(provider, platformUserId) {
      const result = await pool.query<BindingRow>(`select ${COLUMNS} from channel_bindings where provider = $1 and platform_user_id = $2`, [provider, platformUserId])
      return result.rows[0] ? binding(result.rows[0]) : undefined
    },
    async bind(owner, provider, platformUserId, agentId) {
      const result = await pool.query<BindingRow>(`insert into channel_bindings (id, owner_id, provider, platform_user_id, agent_id) values ($1, $2, $3, $4, $5) on conflict (provider, platform_user_id) do update set owner_id = excluded.owner_id, agent_id = excluded.agent_id, session_id = case when channel_bindings.owner_id = excluded.owner_id then channel_bindings.session_id else null end, updated_at = now() returning ${COLUMNS}`, [newId(), owner, provider, platformUserId, agentId])
      return binding(result.rows[0]!)
    },
    async setSession(owner, id, sessionId) {
      await pool.query('update channel_bindings set session_id = $3, updated_at = now() where owner_id = $1 and id = $2', [owner, id, sessionId])
    },
    async setAgent(owner, id, agentId) {
      await pool.query('update channel_bindings set agent_id = $3, session_id = null, updated_at = now() where owner_id = $1 and id = $2', [owner, id, agentId])
    },
    async delete(owner, id) {
      const result = await pool.query('delete from channel_bindings where owner_id = $1 and id = $2', [owner, id])
      return (result.rowCount ?? 0) > 0
    },
  }
}

export function channelCodeStore(pool: pg.Pool): ChannelCodeStore {
  return {
    async create(code: ChannelPairCode) {
      await pool.query('insert into channel_pairing_codes (id, owner_id, provider, agent_id, code_hash, expires_at, created_at) values ($1, $2, $3, $4, $5, $6, $7)', [code.id, code.ownerId, code.provider, code.agentId, code.codeHash, code.expiresAt, code.createdAt])
    },
    async consume(codeHash, provider, platformUserId) {
      const client = await pool.connect()
      try {
        await client.query('begin')
        const code = await client.query<{ owner_id: string; agent_id: string | null }>('select owner_id, agent_id from channel_pairing_codes where code_hash = $1 and provider = $2 and consumed_at is null and expires_at > now() for update', [codeHash, provider])
        const row = code.rows[0]
        if (!row) { await client.query('rollback'); return undefined }
        await client.query('update channel_pairing_codes set consumed_at = now() where code_hash = $1', [codeHash])
        const result = await client.query<BindingRow>(`insert into channel_bindings (id, owner_id, provider, platform_user_id, agent_id) values ($1, $2, $3, $4, $5) on conflict (provider, platform_user_id) do update set owner_id = excluded.owner_id, agent_id = excluded.agent_id, session_id = case when channel_bindings.owner_id = excluded.owner_id and channel_bindings.agent_id is not distinct from excluded.agent_id then channel_bindings.session_id else null end, updated_at = now() returning ${COLUMNS}`, [newId(), row.owner_id, provider, platformUserId, row.agent_id])
        await client.query('commit')
        return binding(result.rows[0]!)
      } catch (error) {
        await client.query('rollback').catch(() => undefined)
        throw error
      } finally { client.release() }
    },
    async deleteForOwner(owner, id) {
      const result = await pool.query('delete from channel_pairing_codes where owner_id = $1 and id = $2 and consumed_at is null', [owner, id])
      return (result.rowCount ?? 0) > 0
    },
  }
}

interface ChannelConfigRow { provider: string; sealed: string; last4: string | null; updated_by: string; updated_at: Date }
const channelConfig = (row: ChannelConfigRow): ChannelConfigRecord => ({ provider: row.provider, sealed: row.sealed, last4: row.last4, updatedBy: row.updated_by, updatedAt: row.updated_at })

export function channelConfigStore(pool: pg.Pool): ChannelConfigStore {
  const columns = 'provider, sealed, last4, updated_by, updated_at'
  return {
    async list() {
      const result = await pool.query<ChannelConfigRow>(`select ${columns} from channel_configs order by provider`)
      return result.rows.map(channelConfig)
    },
    async get(provider) {
      const result = await pool.query<ChannelConfigRow>(`select ${columns} from channel_configs where provider = $1`, [provider])
      return result.rows[0] ? channelConfig(result.rows[0]) : undefined
    },
    async put(value) {
      const result = await pool.query<ChannelConfigRow>(`insert into channel_configs (provider, sealed, last4, updated_by) values ($1, $2, $3, $4) on conflict (provider) do update set sealed = excluded.sealed, last4 = excluded.last4, updated_by = excluded.updated_by, updated_at = now() returning ${columns}`, [value.provider, value.sealed, value.last4, value.updatedBy])
      return channelConfig(result.rows[0]!)
    },
    async delete(provider) {
      const result = await pool.query('delete from channel_configs where provider = $1', [provider])
      return (result.rowCount ?? 0) > 0
    },
  }
}
