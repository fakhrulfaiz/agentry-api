/** The `agent_notes` table behind `Store.agentNotes`. */

import type pg from 'pg'
import type { OwnerId } from '../auth/authenticator.ts'
import type { AgentNoteCollection, AgentNoteRow } from './store.ts'

const COLUMNS = 'id, owner_id, agent_id, kind, content, status, source_session_id, replaces, created_at, updated_at'

interface NoteDbRow {
  id: string
  owner_id: string
  agent_id: string
  kind: AgentNoteRow['kind']
  content: string
  status: AgentNoteRow['status']
  source_session_id: string | null
  replaces: string | null
  created_at: Date
  updated_at: Date
}

const seconds = (date: Date): number => Math.floor(date.getTime() / 1000)
const timestamp = (value: number): Date => new Date(value * 1000)

function fromDb(row: NoteDbRow): AgentNoteRow {
  return {
    id: row.id,
    owner: row.owner_id as OwnerId,
    agent_id: row.agent_id,
    kind: row.kind,
    content: row.content,
    status: row.status,
    source_session_id: row.source_session_id,
    replaces: row.replaces,
    created_at: seconds(row.created_at),
    updated_at: seconds(row.updated_at),
  }
}

const PATCHABLE = ['content', 'status', 'updated_at', 'kind', 'replaces'] as const

/**
 * @param pool - connection pool.
 * @returns the note collection over the `agent_notes` table.
 */
export function agentNoteCollection(pool: pg.Pool): AgentNoteCollection {
  return {
    async insert(row) {
      await pool.query(
        `insert into agent_notes (${COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [row.id, row.owner, row.agent_id, row.kind, row.content, row.status, row.source_session_id, row.replaces ?? null, timestamp(row.created_at), timestamp(row.updated_at)],
      )
    },
    async get(owner, agentId, id) {
      const result = await pool.query<NoteDbRow>(`select ${COLUMNS} from agent_notes where id = $1 and owner_id = $2 and agent_id = $3`, [id, owner, agentId])
      return result.rows[0] === undefined ? undefined : fromDb(result.rows[0])
    },
    async list(owner, agentId, filter = {}) {
      const values: unknown[] = [owner, agentId]
      let status = ''
      if (filter.status !== undefined) status = ` and status = $${String(values.push(filter.status))}`
      const result = await pool.query<NoteDbRow>(`select ${COLUMNS} from agent_notes where owner_id = $1 and agent_id = $2${status} order by created_at desc, id desc`, values)
      return result.rows.map(fromDb)
    },
    async update(owner, agentId, id, patch) {
      const sets: string[] = []
      const values: unknown[] = [id, owner, agentId]
      for (const key of PATCHABLE) {
        if (!(key in patch)) continue
        const value = patch[key]
        sets.push(`${key} = $${String(values.push(key === 'updated_at' ? timestamp(value as number) : value))}`)
      }
      if (sets.length === 0) return this.get(owner, agentId, id)
      const result = await pool.query<NoteDbRow>(`update agent_notes set ${sets.join(', ')} where id = $1 and owner_id = $2 and agent_id = $3 returning ${COLUMNS}`, values)
      return result.rows[0] === undefined ? undefined : fromDb(result.rows[0])
    },
    async delete(owner, agentId, id) {
      const result = await pool.query('delete from agent_notes where id = $1 and owner_id = $2 and agent_id = $3', [id, owner, agentId])
      return (result.rowCount ?? 0) > 0
    },
    async deleteAll(owner, agentId) {
      const result = await pool.query('delete from agent_notes where owner_id = $1 and agent_id = $2', [owner, agentId])
      return result.rowCount ?? 0
    },
    async pendingByAgent(owner) {
      const result = await pool.query<{ agent_id: string; total: string }>(
        `select agent_id, count(*)::text as total from agent_notes where owner_id = $1 and status = 'pending_review' group by agent_id`, [owner])
      return Object.fromEntries(result.rows.map(row => [row.agent_id, Number(row.total)]))
    },
  }
}
