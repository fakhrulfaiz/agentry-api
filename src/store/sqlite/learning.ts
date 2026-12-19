/** SPIKE: the pieces of the Postgres store that have no dialect rewrite: full-text recall (FTS5) and `distinct on`. */

import type { CompatPool } from './pg-compat.ts'
import { keywords } from '../postgres-learning-data.ts'
import type { LearningDataCollection, RecallRow, UsageCollection } from '../store.ts'

interface DocDbRow { session_id: string; seq: number; role: RecallRow['role']; text: string; created_at: Date }
const COLUMNS = 'd.session_id, d.seq, d.role, d.text, d.created_at'
const seconds = (date: Date): number => Math.floor(date.getTime() / 1000)
const fromDb = (row: DocDbRow): RecallRow => ({ session_id: row.session_id, seq: row.seq, role: row.role, text: row.text, created_at: seconds(row.created_at) })
const quote = (word: string): string => `"${word.replaceAll('"', '""')}"`

/**
 * @param base - the Postgres-dialect collection running through the adapter.
 * @param pool - the adapter pool.
 * @returns it with the three queries Postgres writes with `tsvector` and `distinct on` replaced by FTS5 and window functions.
 */
export function sqliteLearningData(base: LearningDataCollection, pool: CompatPool): LearningDataCollection {
  /** Strict (all words) first, then loose (any word), like `plainto_tsquery` then `to_tsquery(a | b)`. */
  async function ranked(sql: string, head: unknown[], words: string[], tail: unknown[]): Promise<DocDbRow[]> {
    if (words.length === 0) return []
    const strict = await pool.query<DocDbRow>(sql, [...head, words.map(quote).join(' '), ...tail])
    if (strict.rows.length > 0 || words.length === 1) return strict.rows
    return (await pool.query<DocDbRow>(sql, [...head, words.map(quote).join(' OR '), ...tail])).rows
  }
  return {
    ...base,
    async searchSessions(owner, agentId, query, limit, excludeSessionId) {
      const rows = await ranked(`
        with hits as (select rowid as id, bm25(learning_session_docs_fts) as rank from learning_session_docs_fts where learning_session_docs_fts match $3)
        select session_id, seq, role, text, created_at from (
          select ${COLUMNS}, h.rank as rank, row_number() over (partition by d.session_id order by h.rank, d.seq) as rn
          from hits h join learning_session_docs d on d.id = h.id
          where d.owner_id = $1 and d.agent_id = $2 and d.session_id <> $4
        ) where rn = 1 order by rank, created_at desc limit $5`, [owner, agentId], keywords(query), [excludeSessionId ?? '', limit])
      return rows.map(fromDb)
    },
    async searchWithin(owner, agentId, sessionId, query, limit) {
      const rows = await ranked(`
        with hits as (select rowid as id, bm25(learning_session_docs_fts) as rank from learning_session_docs_fts where learning_session_docs_fts match $3)
        select ${COLUMNS} from hits h join learning_session_docs d on d.id = h.id
        where d.owner_id = $1 and d.agent_id = $2 and d.session_id = $4
        order by h.rank, d.seq limit $5`, [owner, agentId], keywords(query), [sessionId, limit])
      return rows.map(fromDb)
    },
    async headers(owner, agentId, sessionIds) {
      const found = new Map<string, { title: string; at: number }>()
      if (sessionIds.length === 0) return found
      const result = await pool.query<DocDbRow>(
        `select session_id, seq, role, text, created_at from (
           select ${COLUMNS}, row_number() over (partition by d.session_id order by d.seq) as rn from learning_session_docs d
           where d.owner_id = $1 and d.agent_id = $2 and d.session_id = any($3::text[])) where rn = 1`,
        [owner, agentId, [...sessionIds]])
      for (const row of result.rows) found.set(row.session_id, { title: row.text.replace(/\s+/gu, ' ').trim().slice(0, 80), at: seconds(row.created_at) })
      return found
    },
  }
}

/** @returns the usage collection with `models()` (Postgres `distinct on`) rewritten with a window function. */
export function sqliteUsage(base: UsageCollection, pool: CompatPool): UsageCollection {
  return {
    ...base,
    async models(owner) {
      const result = await pool.query<{ model: string; provider: string }>(
        'select model, provider from (select model, provider, row_number() over (partition by model order by at desc) as rn from usage_events where owner_id = $1) where rn = 1 order by model', [owner])
      return result.rows
    },
  }
}
