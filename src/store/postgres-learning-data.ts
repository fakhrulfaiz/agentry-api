/**
 * The `learning_session_docs` and `learning_curator` tables behind `Store.learningData`.
 * Every query filters by (owner_id, agent_id): recall never crosses owners or agents.
 */

import type pg from 'pg'
import type { LearningDataCollection, RecallRow } from './store.ts'

interface DocDbRow {
  session_id: string
  seq: number
  role: RecallRow['role']
  text: string
  created_at: Date
}

const COLUMNS = 'session_id, seq, role, text, created_at'
const seconds = (date: Date): number => Math.floor(date.getTime() / 1000)
const fromDb = (row: DocDbRow): RecallRow => ({ session_id: row.session_id, seq: row.seq, role: row.role, text: row.text, created_at: seconds(row.created_at) })

/** Keywords only: the query is data, never tsquery syntax. */
export function keywords(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 12)
}

/** @returns the collection over the learning tables. */
export function learningDataCollection(pool: pg.Pool): LearningDataCollection {
  /**
   * `sql` uses $1 owner, $2 agent, $3 the tsquery text, then `rest` from $4. All words (AND) first;
   * when nothing matches, any word (OR).
   */
  async function ranked(sql: (match: string) => string, owner: string, agentId: string, rest: unknown[], words: string[]): Promise<DocDbRow[]> {
    if (words.length === 0) return []
    const strict = await pool.query<DocDbRow>(sql("plainto_tsquery('english', $3)"), [owner, agentId, words.join(' '), ...rest])
    if (strict.rows.length > 0 || words.length === 1) return strict.rows
    const loose = await pool.query<DocDbRow>(sql("to_tsquery('english', $3)"), [owner, agentId, words.join(' | '), ...rest])
    return loose.rows
  }
  return {
    async indexMessages(owner, agentId, sessionId, messages) {
      for (const message of messages) {
        if (message.text.trim() === '') continue
        await pool.query(
          `insert into learning_session_docs (owner_id, agent_id, session_id, seq, role, text)
           select $1, $2, $3, coalesce(max(seq), 0) + 1, $4, $5 from learning_session_docs where owner_id = $1 and agent_id = $2 and session_id = $3`,
          [owner, agentId, sessionId, message.role, message.text])
      }
    },
    async searchSessions(owner, agentId, query, limit, excludeSessionId) {
      const rows = await ranked(match => `
        select ${COLUMNS} from (
          select distinct on (session_id) ${COLUMNS}, ts_rank(tsv, q) as rank
          from learning_session_docs, ${match} q
          where owner_id = $1 and agent_id = $2 and tsv @@ q and session_id <> $4
          order by session_id, rank desc, seq
        ) best order by rank desc, created_at desc limit $5`, owner, agentId, [excludeSessionId ?? '', limit], keywords(query))
      return rows.map(fromDb)
    },
    async searchWithin(owner, agentId, sessionId, query, limit) {
      const rows = await ranked(match => `
        select ${COLUMNS} from learning_session_docs, ${match} q
        where owner_id = $1 and agent_id = $2 and session_id = $4 and tsv @@ q
        order by ts_rank(tsv, q) desc, seq limit $5`, owner, agentId, [sessionId, limit], keywords(query))
      return rows.map(fromDb)
    },
    async window(owner, agentId, sessionId, seq, radius) {
      const result = await pool.query<DocDbRow>(
        `select ${COLUMNS} from learning_session_docs where owner_id = $1 and agent_id = $2 and session_id = $3 and seq between $4 and $5 order by seq`,
        [owner, agentId, sessionId, seq - radius, seq + radius])
      return result.rows.map(fromDb)
    },
    async edge(owner, agentId, sessionId, which, count) {
      const order = which === 'head' ? 'asc' : 'desc'
      const result = await pool.query<DocDbRow>(
        `select ${COLUMNS} from learning_session_docs where owner_id = $1 and agent_id = $2 and session_id = $3 order by seq ${order} limit $4`,
        [owner, agentId, sessionId, count])
      const total = await pool.query<{ n: string }>('select count(*)::text as n from learning_session_docs where owner_id = $1 and agent_id = $2 and session_id = $3', [owner, agentId, sessionId])
      const rows = result.rows.map(fromDb)
      return { rows: which === 'head' ? rows : rows.reverse(), total: Number(total.rows[0]?.n ?? 0) }
    },
    async headers(owner, agentId, sessionIds) {
      const found = new Map<string, { title: string; at: number }>()
      if (sessionIds.length === 0) return found
      const result = await pool.query<DocDbRow>(
        `select distinct on (session_id) ${COLUMNS} from learning_session_docs
         where owner_id = $1 and agent_id = $2 and session_id = any($3::text[]) order by session_id, seq`,
        [owner, agentId, [...sessionIds]])
      for (const row of result.rows) found.set(row.session_id, { title: row.text.replace(/\s+/gu, ' ').trim().slice(0, 80), at: seconds(row.created_at) })
      return found
    },
    async deleteSession(owner, sessionId) {
      await pool.query('delete from learning_session_docs where owner_id = $1 and session_id = $2', [owner, sessionId])
    },
    async deleteAgent(owner, agentId) {
      await pool.query('delete from learning_session_docs where owner_id = $1 and agent_id = $2', [owner, agentId])
      await pool.query('delete from learning_curator where owner_id = $1 and agent_id = $2', [owner, agentId])
    },
    async getCurator(owner, agentId) {
      const result = await pool.query<{ last_run_at: Date | null; proposals: number }>('select last_run_at, proposals from learning_curator where owner_id = $1 and agent_id = $2', [owner, agentId])
      const row = result.rows[0]
      return { last_run_at: row?.last_run_at == null ? null : seconds(row.last_run_at), proposals: row?.proposals ?? 0 }
    },
    async putCurator(owner, agentId, state) {
      await pool.query(
        `insert into learning_curator (owner_id, agent_id, last_run_at, proposals) values ($1, $2, $3, $4)
         on conflict (owner_id, agent_id) do update set last_run_at = excluded.last_run_at, proposals = excluded.proposals`,
        [owner, agentId, new Date(state.last_run_at * 1000), state.proposals])
    },
  }
}
