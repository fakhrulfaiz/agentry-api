/**
 * The `skill_versions` table behind `Store.skillVersions`: an append-only log
 * of each body that was actually applied to a learned skill.
 */

import type pg from 'pg'
import type { OwnerId } from '../auth/authenticator.ts'
import type { SkillVersionCollection, SkillVersionRow } from './store.ts'

const COLUMNS = 'id, owner_id, skill_id, version, body, description, source, created_at'

interface VersionDbRow {
  id: string
  owner_id: string
  skill_id: string
  version: number
  body: string
  description: string
  source: SkillVersionRow['source']
  created_at: Date
}

const seconds = (date: Date): number => Math.floor(date.getTime() / 1000)
const timestamp = (value: number): Date => new Date(value * 1000)

function fromDb(row: VersionDbRow): SkillVersionRow {
  return {
    id: row.id,
    owner: row.owner_id as OwnerId,
    skill_id: row.skill_id,
    version: row.version,
    body: row.body,
    description: row.description,
    source: row.source,
    created_at: seconds(row.created_at),
  }
}

/** @returns the skill-version collection over the `skill_versions` table. */
export function skillVersionCollection(pool: pg.Pool): SkillVersionCollection {
  const one = (rows: VersionDbRow[]) => (rows[0] === undefined ? undefined : fromDb(rows[0]))
  return {
    async insert(row) {
      await pool.query(
        `insert into skill_versions (${COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [row.id, row.owner, row.skill_id, row.version, row.body, row.description, row.source, timestamp(row.created_at)],
      )
    },
    async get(owner, skillId, version) {
      return one((await pool.query<VersionDbRow>(
        `select ${COLUMNS} from skill_versions where owner_id = $1 and skill_id = $2 and version = $3`,
        [owner, skillId, version],
      )).rows)
    },
    async list(owner, skillId) {
      return (await pool.query<VersionDbRow>(
        `select ${COLUMNS} from skill_versions where owner_id = $1 and skill_id = $2 order by version`,
        [owner, skillId],
      )).rows.map(fromDb)
    },
    async deleteForSkill(owner, skillId) {
      const result = await pool.query('delete from skill_versions where owner_id = $1 and skill_id = $2', [owner, skillId])
      return result.rowCount ?? 0
    },
  }
}
