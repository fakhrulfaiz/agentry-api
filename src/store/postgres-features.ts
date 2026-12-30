/** The `notification_settings`, `published_sites` and `replays` tables behind `Store.notifications`, `Store.published` and `Store.replays`. */

import type pg from 'pg'
import type { OwnerId } from '../auth/authenticator.ts'
import type { ModelKindCollection } from './store.ts'
import type { NotificationCollection, NotificationData } from '../notify/types.ts'
import type { PublishDestination, PublishedCollection, PublishedSiteRow } from '../publish/types.ts'
import type { ReplayCollection, ReplayRow } from '../replay/types.ts'

const date = (seconds: number): Date => new Date(seconds * 1000)
const seconds = (value: Date): number => Math.floor(value.getTime() / 1000)

/** @returns the collection over `model_kinds`. */
export function modelKindCollection(pool: pg.Pool): ModelKindCollection {
  return {
    async all() {
      const result = await pool.query<{ model: string; kind: 'decision' | 'embedding' }>('select model, kind from model_kinds')
      return Object.fromEntries(result.rows.map(row => [row.model, row.kind]))
    },
    async set(kinds) {
      for (const [model, kind] of Object.entries(kinds)) {
        if (kind === 'chat') await pool.query('delete from model_kinds where model = $1', [model])
        else await pool.query('insert into model_kinds (model, kind) values ($1, $2) on conflict (model) do update set kind = excluded.kind', [model, kind])
      }
    },
    async forget(models) {
      if (models.length > 0) await pool.query('delete from model_kinds where model = any($1::text[])', [models])
    },
  }
}

/** @returns the settings collection over `notification_settings`. */
export function notificationCollection(pool: pg.Pool): NotificationCollection {
  return {
    async get(owner) {
      const result = await pool.query<{ data: NotificationData }>('select data from notification_settings where owner_id = $1', [owner])
      return result.rows[0]?.data
    },
    async put(owner, data) {
      await pool.query('insert into notification_settings (owner_id, data) values ($1, $2::jsonb) on conflict (owner_id) do update set data = excluded.data', [owner, JSON.stringify(data)])
    },
  }
}

interface SiteRecord {
  id: string; owner_id: string; name: string; destination: PublishDestination; url: string; site_ref: string; files: number; size_bytes: string
  created_at: Date; updated_at: Date; session_id: string | null; agent_id: string | null; bot_id: string | null; app_id: string | null
  domain: string | null; domain_proof: string | null; domain_live_at: Date | null
}

const SITE_COLUMNS = 'id, owner_id, name, destination, url, site_ref, files, size_bytes, created_at, updated_at, session_id, agent_id, bot_id, app_id, domain, domain_proof, domain_live_at'

function siteOf(row: SiteRecord): PublishedSiteRow {
  return {
    id: row.id, owner: row.owner_id as OwnerId, name: row.name, destination: row.destination, url: row.url, siteRef: row.site_ref, files: row.files,
    sizeBytes: Number(row.size_bytes), createdAt: seconds(row.created_at), updatedAt: seconds(row.updated_at), sessionId: row.session_id, agentId: row.agent_id, botId: row.bot_id, appId: row.app_id, domain: row.domain, domainProof: row.domain_proof,
    domainLiveAt: row.domain_live_at === null ? null : seconds(row.domain_live_at),
  }
}

/** @returns the collection over `published_sites`. */
export function publishedCollection(pool: pg.Pool): PublishedCollection {
  return {
    async list(owner) {
      const result = await pool.query<SiteRecord>(`select ${SITE_COLUMNS} from published_sites where owner_id = $1 order by updated_at desc, id`, [owner])
      return result.rows.map(siteOf)
    },
    async get(owner, id) {
      const result = await pool.query<SiteRecord>(`select ${SITE_COLUMNS} from published_sites where owner_id = $1 and id = $2`, [owner, id])
      return result.rows[0] === undefined ? undefined : siteOf(result.rows[0])
    },
    async findByName(owner, name, destination) {
      const result = await pool.query<SiteRecord>(`select ${SITE_COLUMNS} from published_sites where owner_id = $1 and name = $2 and destination = $3`, [owner, name, destination])
      return result.rows[0] === undefined ? undefined : siteOf(result.rows[0])
    },
    async findBySlug(slug) {
      const result = await pool.query<SiteRecord>(`select ${SITE_COLUMNS} from published_sites where destination = 'agentry' and site_ref = $1`, [slug])
      return result.rows[0] === undefined ? undefined : siteOf(result.rows[0])
    },
    async put(row) {
      await pool.query(
        `insert into published_sites (${SITE_COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         on conflict (id) do update set name = excluded.name, url = excluded.url, site_ref = excluded.site_ref, files = excluded.files, size_bytes = excluded.size_bytes,
           updated_at = excluded.updated_at, session_id = excluded.session_id, agent_id = excluded.agent_id, bot_id = excluded.bot_id, app_id = excluded.app_id, domain = excluded.domain, domain_proof = excluded.domain_proof, domain_live_at = excluded.domain_live_at`,
        [row.id, row.owner, row.name, row.destination, row.url, row.siteRef, row.files, row.sizeBytes, date(row.createdAt), date(row.updatedAt), row.sessionId, row.agentId, row.botId, row.appId, row.domain, row.domainProof, row.domainLiveAt === null ? null : date(row.domainLiveAt)])
    },
    async delete(owner, id) {
      const result = await pool.query('delete from published_sites where owner_id = $1 and id = $2', [owner, id])
      return (result.rowCount ?? 0) > 0
    },
  }
}

interface ReplayRecord {
  id: string; owner_id: string; bot_id: string; session_id: string; turn_id: string; environment_id: string; started_at: Date
  duration_seconds: number; size_bytes: string; title: string; steps_count: number; state: ReplayRow['state']
}

const REPLAY_COLUMNS = 'id, owner_id, bot_id, session_id, turn_id, environment_id, started_at, duration_seconds, size_bytes, title, steps_count, state'

function replayOf(row: ReplayRecord): ReplayRow {
  return {
    id: row.id, owner: row.owner_id as OwnerId, botId: row.bot_id, sessionId: row.session_id, turnId: row.turn_id, environmentId: row.environment_id,
    startedAt: seconds(row.started_at), durationSeconds: row.duration_seconds, sizeBytes: Number(row.size_bytes), title: row.title, stepsCount: row.steps_count, state: row.state,
  }
}

/** @returns the collection over `replays`. */
export function replayCollection(pool: pg.Pool): ReplayCollection {
  return {
    async put(row) {
      await pool.query(
        `insert into replays (${REPLAY_COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         on conflict (id) do update set started_at = excluded.started_at, duration_seconds = excluded.duration_seconds, size_bytes = excluded.size_bytes, title = excluded.title, steps_count = excluded.steps_count, state = excluded.state`,
        [row.id, row.owner, row.botId, row.sessionId, row.turnId, row.environmentId, date(row.startedAt), row.durationSeconds, row.sizeBytes, row.title, row.stepsCount, row.state])
    },
    async list(owner, botId) {
      const result = await pool.query<ReplayRecord>(`select ${REPLAY_COLUMNS} from replays where owner_id = $1 and bot_id = $2 and state = 'ready' order by started_at desc, id`, [owner, botId])
      return result.rows.map(replayOf)
    },
    async get(owner, botId, id) {
      const result = await pool.query<ReplayRecord>(`select ${REPLAY_COLUMNS} from replays where owner_id = $1 and bot_id = $2 and id = $3`, [owner, botId, id])
      return result.rows[0] === undefined ? undefined : replayOf(result.rows[0])
    },
    async delete(owner, botId, id) {
      const result = await pool.query('delete from replays where owner_id = $1 and bot_id = $2 and id = $3', [owner, botId, id])
      return (result.rowCount ?? 0) > 0
    },
    async olderThan(before) {
      const result = await pool.query<ReplayRecord>(`select ${REPLAY_COLUMNS} from replays where started_at < $1`, [date(before)])
      return result.rows.map(replayOf)
    },
    async bots() {
      const result = await pool.query<{ owner_id: string; bot_id: string }>('select distinct owner_id, bot_id from replays')
      return result.rows.map(row => ({ owner: row.owner_id as OwnerId, botId: row.bot_id }))
    },
  }
}
