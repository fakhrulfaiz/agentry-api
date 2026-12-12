/**
 * The `learning_state`, `learning_audit` and `learning_reviews` tables behind `Store.learningLedger`.
 * Every query filters by owner (and agent where one is named); nothing crosses owners.
 */

import type pg from 'pg'
import type { LearningLedgerCollection } from './store.ts'

const date = (seconds: number): Date => new Date(seconds * 1000)

/** @returns the collection over the ledger tables. */
export function learningLedgerCollection(pool: pg.Pool): LearningLedgerCollection {
  return {
    async getState(owner, agentId, kind, key) {
      const result = await pool.query<{ data: unknown }>('select data from learning_state where owner_id = $1 and agent_id = $2 and kind = $3 and key = $4', [owner, agentId, kind, key])
      const data = result.rows[0]?.data
      return data === null ? undefined : data
    },
    async mutateState(owner, agentId, kind, key, change) {
      const client = await pool.connect()
      try {
        await client.query('begin')
        // Make sure the row exists so `for update` has something to lock, then read and write under the lock.
        await client.query(
          `insert into learning_state (owner_id, agent_id, kind, key, data) values ($1, $2, $3, $4, 'null'::jsonb) on conflict do nothing`,
          [owner, agentId, kind, key])
        const current = await client.query<{ data: unknown }>('select data from learning_state where owner_id = $1 and agent_id = $2 and kind = $3 and key = $4 for update', [owner, agentId, kind, key])
        const raw = current.rows[0]?.data
        const next = change(raw === null ? undefined : raw)
        await client.query('update learning_state set data = $5::jsonb, updated_at = now() where owner_id = $1 and agent_id = $2 and kind = $3 and key = $4', [owner, agentId, kind, key, JSON.stringify(next)])
        await client.query('commit')
        return next
      } catch (error) {
        await client.query('rollback').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    },
    async listState(owner, agentId, kind) {
      const result = await pool.query<{ data: unknown }>("select data from learning_state where owner_id = $1 and agent_id = $2 and kind = $3 and data <> 'null'::jsonb order by updated_at, key", [owner, agentId, kind])
      return result.rows.map(row => row.data)
    },
    async appendAudit(owner, agentId, entry) {
      await pool.query(
        'insert into learning_audit (owner_id, agent_id, at, action, actor, proposal_id, detail) values ($1, $2, $3, $4, $5, $6, $7::jsonb)',
        [owner, agentId, date(entry.at), entry.action, entry.actor ?? null, entry.proposal_id ?? null, entry.detail === undefined ? null : JSON.stringify(entry.detail)])
    },
    async recordReview(owner, agentId, entry) {
      await pool.query('insert into learning_reviews (owner_id, agent_id, at, input_tokens, output_tokens, outcome) values ($1, $2, $3, $4, $5, $6)', [owner, agentId, date(entry.at), entry.input_tokens, entry.output_tokens, entry.outcome])
    },
    async reviewTotals(owner, dayStart, monthStart) {
      const result = await pool.query<{ day_reviews: string; month_reviews: string; month_tokens: string }>(
        `select count(*) filter (where at >= $2) as day_reviews, count(*) as month_reviews, coalesce(sum(input_tokens + output_tokens), 0) as month_tokens
           from learning_reviews where owner_id = $1 and at >= $3`,
        [owner, date(dayStart), date(monthStart)])
      const row = result.rows[0]
      return { day_reviews: Number(row?.day_reviews ?? 0), month_reviews: Number(row?.month_reviews ?? 0), month_tokens: Number(row?.month_tokens ?? 0) }
    },
    async reviewsByAgent(owner, monthStart) {
      const result = await pool.query<{ agent_id: string; reviews: string; input_tokens: string; output_tokens: string }>(
        `select agent_id, count(*) as reviews, coalesce(sum(input_tokens), 0) as input_tokens, coalesce(sum(output_tokens), 0) as output_tokens
           from learning_reviews where owner_id = $1 and at >= $2 group by agent_id order by agent_id`,
        [owner, date(monthStart)])
      return result.rows.map(row => ({ agent_id: row.agent_id, reviews: Number(row.reviews), input_tokens: Number(row.input_tokens), output_tokens: Number(row.output_tokens) }))
    },
    async listAudit(owner, agentId, action, limit) {
      const result = await pool.query<{ at: Date; detail: unknown }>('select at, detail from learning_audit where owner_id = $1 and agent_id = $2 and action = $3 order by at desc limit $4', [owner, agentId, action, limit])
      return result.rows.map(row => ({ at: Math.floor(row.at.getTime() / 1000), detail: row.detail }))
    },
    async deleteAgent(owner, agentId) {
      for (const table of ['learning_state', 'learning_audit', 'learning_reviews']) await pool.query(`delete from ${table} where owner_id = $1 and agent_id = $2`, [owner, agentId])
    },
  }
}
