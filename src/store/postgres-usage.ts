/** The `usage_*` and `problems` tables behind `Store.usage` and `Store.problems`. Every query filters by owner except the two sweeps. */

import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import type { ProblemCollection, UsageCollection } from './store.ts'
import type { ProblemKind, ProblemRow, UsageEventRow, UsageSettings } from '../usage/types.ts'
import type { OwnerId } from '../auth/authenticator.ts'

const date = (seconds: number): Date => new Date(seconds * 1000)
const seconds = (value: Date | null): number | null => value === null ? null : Math.floor(value.getTime() / 1000)
const NO_LIMITS: UsageSettings = { limits: { daily_usd: null, monthly_usd: null, per_bot: {}, per_agent: {}, warn_at: 0.8 }, warned: {} }

interface EventRecord {
  id: string; owner_id: string; session_id: string; turn_id: string; at: Date; agent_id: string | null; bot_id: string | null
  model: string; provider: string; input_tokens: string; cached_tokens: string; output_tokens: string; reasoning_tokens: string
  cost_usd: number | null; source: UsageEventRow['source']
}

const EVENT_COLUMNS = 'id, owner_id, session_id, turn_id, at, agent_id, bot_id, model, provider, input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, source'

function eventOf(row: EventRecord): UsageEventRow {
  return {
    id: row.id, owner: row.owner_id as OwnerId, at: seconds(row.at) ?? 0, sessionId: row.session_id, turnId: row.turn_id, agentId: row.agent_id, botId: row.bot_id,
    model: row.model, provider: row.provider, inputTokens: Number(row.input_tokens), cachedTokens: Number(row.cached_tokens),
    outputTokens: Number(row.output_tokens), reasoningTokens: Number(row.reasoning_tokens), costUsd: row.cost_usd, source: row.source,
  }
}

/** @returns the ledger, price and limit collection over the usage tables. */
export function usageCollection(pool: pg.Pool): UsageCollection {
  return {
    async record(row) {
      const result = await pool.query(
        `insert into usage_events (${EVENT_COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) on conflict (owner_id, session_id, turn_id) do nothing`,
        [row.id, row.owner, row.sessionId, row.turnId, date(row.at), row.agentId, row.botId, row.model, row.provider, row.inputTokens, row.cachedTokens, row.outputTokens, row.reasoningTokens, row.costUsd, row.source])
      return (result.rowCount ?? 0) > 0
    },
    async list(owner, from, to) {
      const result = await pool.query<EventRecord>(`select ${EVENT_COLUMNS} from usage_events where owner_id = $1 and at >= $2 and at < $3 order by at, session_id, turn_id`, [owner, date(from), date(to)])
      return result.rows.map(eventOf)
    },
    async spend(owner, from, scope) {
      const result = await pool.query<{ total: number | null }>(
        'select coalesce(sum(cost_usd), 0) as total from usage_events where owner_id = $1 and at >= $2 and ($3::text is null or bot_id = $3) and ($4::text is null or agent_id = $4)',
        [owner, date(from), scope?.botId ?? null, scope?.agentId ?? null])
      return Number(result.rows[0]?.total ?? 0)
    },
    async models(owner) {
      const result = await pool.query<{ model: string; provider: string }>('select distinct on (model) model, provider from usage_events where owner_id = $1 order by model, at desc', [owner])
      return result.rows
    },
    async prune(before) {
      const result = await pool.query('delete from usage_events where at < $1', [date(before)])
      return result.rowCount ?? 0
    },
    async getSettings(owner) {
      const result = await pool.query<{ data: UsageSettings }>('select data from usage_settings where owner_id = $1', [owner])
      const data = result.rows[0]?.data
      return data === undefined ? structuredClone(NO_LIMITS) : { limits: { ...NO_LIMITS.limits, ...data.limits }, warned: data.warned ?? {} }
    },
    async putSettings(owner, settings) {
      await pool.query('insert into usage_settings (owner_id, data) values ($1, $2::jsonb) on conflict (owner_id) do update set data = excluded.data', [owner, JSON.stringify(settings)])
    },
    async listPrices(owner) {
      const result = await pool.query<{ model: string; provider: string; input_per_m: number | null; output_per_m: number | null; cached_input_per_m: number | null }>(
        'select model, provider, input_per_m, output_per_m, cached_input_per_m from usage_prices where owner_id = $1 order by model', [owner])
      return result.rows.map(row => ({ model: row.model, provider: row.provider, input: row.input_per_m, output: row.output_per_m, cachedInput: row.cached_input_per_m }))
    },
    async putPrice(owner, price) {
      await pool.query(
        `insert into usage_prices (owner_id, model, provider, input_per_m, output_per_m, cached_input_per_m) values ($1, $2, $3, $4, $5, $6)
         on conflict (owner_id, model) do update set provider = excluded.provider, input_per_m = excluded.input_per_m, output_per_m = excluded.output_per_m, cached_input_per_m = excluded.cached_input_per_m`,
        [owner, price.model, price.provider, price.input, price.output, price.cachedInput])
    },
    async deletePrice(owner, model) {
      await pool.query('delete from usage_prices where owner_id = $1 and model = $2', [owner, model])
    },
  }
}

interface ProblemRecord {
  id: string; owner_id: string; kind: ProblemKind; key: string; created_at: Date; session_id: string | null; agent_id: string | null; bot_id: string | null
  task_id: string | null; title: string; detail: string; data: ProblemRow['data']; dismissed_at: Date | null; resolved_at: Date | null
}

const PROBLEM_COLUMNS = 'id, owner_id, kind, key, created_at, session_id, agent_id, bot_id, task_id, title, detail, data, dismissed_at, resolved_at'

function problemOf(row: ProblemRecord): ProblemRow {
  return {
    id: row.id, owner: row.owner_id as OwnerId, kind: row.kind, key: row.key, createdAt: seconds(row.created_at) ?? 0, sessionId: row.session_id, agentId: row.agent_id,
    botId: row.bot_id, taskId: row.task_id, title: row.title, detail: row.detail, data: row.data, dismissedAt: seconds(row.dismissed_at), resolvedAt: seconds(row.resolved_at),
  }
}

/** @returns the problems collection over the `problems` table. */
export function problemCollection(pool: pg.Pool): ProblemCollection {
  return {
    async upsertOpen(owner, input, at) {
      const updated = await pool.query<ProblemRecord>(
        `update problems set title = $4, detail = $5, data = coalesce($6::jsonb, data), session_id = coalesce($7, session_id), agent_id = coalesce($8, agent_id), bot_id = coalesce($9, bot_id), task_id = coalesce($10, task_id)
          where owner_id = $1 and kind = $2 and key = $3 and dismissed_at is null and resolved_at is null returning ${PROBLEM_COLUMNS}`,
        [owner, input.kind, input.key, input.title, input.detail, input.data === undefined || input.data === null ? null : JSON.stringify(input.data), input.sessionId ?? null, input.agentId ?? null, input.botId ?? null, input.taskId ?? null])
      if (updated.rows[0] !== undefined) return problemOf(updated.rows[0])
      const created = await pool.query<ProblemRecord>(
        `insert into problems (${PROBLEM_COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, null, null) returning ${PROBLEM_COLUMNS}`,
        [`prb_${randomUUID().replaceAll('-', '')}`, owner, input.kind, input.key, date(at), input.sessionId ?? null, input.agentId ?? null, input.botId ?? null, input.taskId ?? null, input.title, input.detail, input.data === undefined || input.data === null ? null : JSON.stringify(input.data)])
      return problemOf(created.rows[0]!)
    },
    async list(owner, state) {
      const result = await pool.query<ProblemRecord>(
        `select ${PROBLEM_COLUMNS} from problems where owner_id = $1 ${state === 'open' ? 'and dismissed_at is null and resolved_at is null' : ''} order by created_at desc, id desc limit 200`, [owner])
      return result.rows.map(problemOf)
    },
    async get(owner, id) {
      const result = await pool.query<ProblemRecord>(`select ${PROBLEM_COLUMNS} from problems where owner_id = $1 and id = $2`, [owner, id])
      return result.rows[0] === undefined ? undefined : problemOf(result.rows[0])
    },
    async dismiss(owner, id, at) {
      await pool.query('update problems set dismissed_at = $3 where owner_id = $1 and id = $2 and dismissed_at is null and resolved_at is null', [owner, id, date(at)])
      const result = await pool.query<ProblemRecord>(`select ${PROBLEM_COLUMNS} from problems where owner_id = $1 and id = $2`, [owner, id])
      return result.rows[0] === undefined ? undefined : problemOf(result.rows[0])
    },
    async resolve(owner, match, at) {
      const result = await pool.query(
        `update problems set resolved_at = $2 where owner_id = $1 and dismissed_at is null and resolved_at is null
           and ($3::text[] is null or kind = any($3)) and ($4::text is null or key = $4) and ($5::text is null or session_id = $5) and ($6::text is null or task_id = $6)`,
        [owner, date(at), match.kinds === undefined ? null : [...match.kinds], match.key ?? null, match.sessionId ?? null, match.taskId ?? null])
      return result.rowCount ?? 0
    },
    async openOfKind(kinds) {
      const result = await pool.query<ProblemRecord>(`select ${PROBLEM_COLUMNS} from problems where kind = any($1) and dismissed_at is null and resolved_at is null`, [[...kinds]])
      return result.rows.map(problemOf)
    },
    async prune(before) {
      const result = await pool.query('delete from problems where coalesce(dismissed_at, resolved_at) < $1', [date(before)])
      return result.rowCount ?? 0
    },
  }
}
