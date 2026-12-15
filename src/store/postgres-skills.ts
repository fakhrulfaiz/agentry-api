/**
 * The `skills` table behind `Store.skills`.
 */

import type pg from 'pg'
import type { OwnerId } from '../auth/authenticator.ts'
import { SkillNameTakenError, type SkillCollection, type SkillRow } from './store.ts'

const INSERT_COLUMNS = 'id, owner_id, scope, agent_id, name, description, source, origin, content_hash, has_scripts, status, source_session_id, used_count, locked, pinned, pending_patch_body, pending_patch_reason, pending_patch_created_at, created_at, updated_at, lifecycle, last_used_at, merge_sources, project_id'
const COLUMNS = INSERT_COLUMNS

interface SkillDbRow {
  id: string
  owner_id: string
  scope: SkillRow['scope']
  agent_id: string | null
  project_id: string | null
  name: string
  description: string
  source: SkillRow['source']
  origin: SkillRow['origin']
  content_hash: string
  has_scripts: boolean
  status: SkillRow['status']
  source_session_id: string | null
  used_count: number
  locked: boolean
  pinned: boolean
  pending_patch_body: string | null
  pending_patch_reason: string | null
  pending_patch_created_at: Date | null
  lifecycle: NonNullable<SkillRow['lifecycle']>
  last_used_at: Date | null
  merge_sources: string[] | null
  created_at: Date
  updated_at: Date
}

const seconds = (date: Date): number => Math.floor(date.getTime() / 1000)
const timestamp = (value: number): Date => new Date(value * 1000)

function fromDb(row: SkillDbRow): SkillRow {
  return {
    id: row.id,
    owner: row.owner_id as OwnerId,
    scope: row.scope,
    agent_id: row.agent_id,
    project_id: row.project_id,
    name: row.name,
    description: row.description,
    source: row.source,
    origin: row.origin,
    content_hash: row.content_hash,
    has_scripts: row.has_scripts,
    status: row.status,
    source_session_id: row.source_session_id,
    used_count: row.used_count,
    locked: row.locked,
    pinned: row.pinned,
    lifecycle: row.lifecycle,
    last_used_at: row.last_used_at === null ? null : seconds(row.last_used_at),
    ...(row.merge_sources === null ? {} : { merge_sources: row.merge_sources }),
    ...(row.pending_patch_body === null || row.pending_patch_created_at === null || row.pending_patch_reason === null ? {} : {
      pending_patch: {
        body: row.pending_patch_body,
        reason: row.pending_patch_reason,
        created_at: seconds(row.pending_patch_created_at),
      },
    }),
    created_at: seconds(row.created_at),
    updated_at: seconds(row.updated_at),
  }
}

/** Patchable columns, in a fixed order. */
const PATCHABLE = ['description', 'content_hash', 'has_scripts', 'status', 'origin', 'updated_at', 'scope', 'agent_id', 'locked', 'pinned', 'lifecycle', 'last_used_at'] as const

/**
 * @param pool - connection pool.
 * @returns the skill collection over the `skills` table.
 */
export function skillCollection(pool: pg.Pool): SkillCollection {
  const one = (rows: SkillDbRow[]) => (rows[0] === undefined ? undefined : fromDb(rows[0]))
  return {
    async insert(row) {
      try {
        await pool.query(
          `insert into skills (${INSERT_COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
          [row.id, row.owner, row.scope, row.agent_id, row.name, row.description, row.source, row.origin === null ? null : JSON.stringify(row.origin),
            row.content_hash, row.has_scripts, row.status, row.source_session_id ?? null, row.used_count ?? 0, row.locked ?? false, row.pinned ?? false,
            row.pending_patch?.body ?? null, row.pending_patch?.reason ?? null,
            row.pending_patch === undefined ? null : timestamp(row.pending_patch.created_at), timestamp(row.created_at), timestamp(row.updated_at),
            row.lifecycle ?? 'active', row.last_used_at == null ? null : timestamp(row.last_used_at), row.merge_sources == null ? null : JSON.stringify(row.merge_sources), row.project_id ?? null],
        )
      } catch (error: unknown) {
        const { code, constraint } = error as { code?: string; constraint?: string }
        if (code === '23505' && constraint !== 'skills_pkey') throw new SkillNameTakenError(row.name)
        throw error
      }
    },
    async get(id, owner) {
      return one((await pool.query<SkillDbRow>(`select ${COLUMNS} from skills where id = $1 and owner_id = $2`, [id, owner])).rows)
    },
    async list(owner, filter = {}) {
      const where = ['owner_id = $1']
      const values: unknown[] = [owner]
      if (filter.scope !== undefined) where.push(`scope = $${String(values.push(filter.scope))}`)
      if (filter.agentId !== undefined) where.push(`agent_id = $${String(values.push(filter.agentId))}`)
      if (filter.projectId !== undefined) where.push(`project_id = $${String(values.push(filter.projectId))}`)
      if (filter.status !== undefined) where.push(`status = $${String(values.push(filter.status))}`)
      const result = await pool.query<SkillDbRow>(`select ${COLUMNS} from skills where ${where.join(' and ')} order by created_at, id`, values)
      return result.rows.map(fromDb)
    },
    async update(id, owner, patch) {
      const sets: string[] = []
      const values: unknown[] = [id, owner]
      for (const key of PATCHABLE) {
        if (!(key in patch)) continue
        const value = patch[key]
        const param = key === 'updated_at' || key === 'last_used_at' ? timestamp(value as number) : key === 'origin' ? (value === null ? null : JSON.stringify(value)) : value
        sets.push(`${key} = $${String(values.push(param))}`)
      }
      if ('merge_sources' in patch) sets.push(`merge_sources = $${String(values.push(patch.merge_sources == null ? null : JSON.stringify(patch.merge_sources)))}`)
      if ('pending_patch' in patch) {
        const pending = patch.pending_patch
        sets.push(`pending_patch_body = $${String(values.push(pending?.body ?? null))}`)
        sets.push(`pending_patch_reason = $${String(values.push(pending?.reason ?? null))}`)
        sets.push(`pending_patch_created_at = $${String(values.push(pending === undefined || pending === null ? null : timestamp(pending.created_at)))}`)
      }
      if (sets.length === 0) return this.get(id, owner)
      return one((await pool.query<SkillDbRow>(`update skills set ${sets.join(', ')} where id = $1 and owner_id = $2 returning ${COLUMNS}`, values)).rows)
    },
    async countUse(id, owner, at) {
      const result = await pool.query(
        "update skills set used_count = used_count + 1, last_used_at = $3, lifecycle = case when lifecycle = 'stale' then 'active' else lifecycle end where id = $1 and owner_id = $2",
        [id, owner, at === undefined ? new Date() : timestamp(at)])
      return (result.rowCount ?? 0) > 0
    },
    async delete(id, owner) {
      return one((await pool.query<SkillDbRow>(`delete from skills where id = $1 and owner_id = $2 returning ${COLUMNS}`, [id, owner])).rows)
    },
    async deleteStagedBefore(cutoff, chatCutoff = cutoff) {
      const result = await pool.query<SkillDbRow>(
        `delete from skills where status = 'pending_review' and updated_at < (case when source = 'chat' then $2::timestamptz else $1::timestamptz end) returning ${COLUMNS}`,
        [timestamp(cutoff), timestamp(chatCutoff)])
      return result.rows.map(fromDb)
    },
  }
}
