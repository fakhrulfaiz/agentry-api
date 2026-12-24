/** Postgres workflow versions, runs and steps. Every call except `active` is owner scoped. */

import type pg from 'pg'
import type { OwnerId } from '../auth/authenticator.ts'
import { ACTIVE_RUN_STATUSES, type WorkflowRunRecord, type WorkflowStepRecord, type WorkflowVersionRecord } from '../workflows/types.ts'
import type { WorkflowRunCollection, WorkflowStepCollection, WorkflowVersionCollection } from './store.ts'

export function workflowVersionCollection(pool: pg.Pool): WorkflowVersionCollection {
  return {
    async insert(owner, version) {
      await pool.query(
        'insert into workflow_versions (id, workflow_id, owner_id, kind, body, created_at) values ($1, $2, $3, $4, $5, clock_timestamp())',
        [version.id, version.workflow_id, owner, version.kind, JSON.stringify(version)],
      )
    },
    async get(owner, workflowId, id) {
      const result = await pool.query<{ body: WorkflowVersionRecord }>(
        'select body from workflow_versions where id = $1 and owner_id = $2 and workflow_id = $3',
        [id, owner, workflowId],
      )
      return result.rows[0]?.body
    },
    async list(owner, workflowId) {
      const result = await pool.query<{ body: WorkflowVersionRecord }>(
        'select body from workflow_versions where owner_id = $1 and workflow_id = $2 order by created_at desc, id desc',
        [owner, workflowId],
      )
      return result.rows.map(row => row.body)
    },
    async prune(owner, workflowId, keep) {
      await pool.query(
        `delete from workflow_versions where id in (
           select id from workflow_versions where owner_id = $1 and workflow_id = $2
           order by (kind <> 'auto') desc, created_at desc, id desc offset $3)`,
        [owner, workflowId, keep],
      )
    },
  }
}

export function workflowRunCollection(pool: pg.Pool): WorkflowRunCollection {
  const one = async (sql: string, values: unknown[]) => (await pool.query<{ body: WorkflowRunRecord }>(sql, values)).rows[0]?.body
  const get = (owner: OwnerId, id: string) => one('select body from workflow_runs where id = $1 and owner_id = $2', [id, owner])
  const finished = async (owner: OwnerId, before: Date) => (await pool.query<{ id: string }>(
    `select r.id from workflow_runs r where r.owner_id = $1 and r.created_at < $2 and not (r.status = any($3::text[]))
       and not (r.source = 'schedule' and not exists (
         select 1 from workflow_runs n where n.owner_id = r.owner_id and n.workflow_id = r.workflow_id and n.source = 'schedule'
           and n.trigger_node_id = r.trigger_node_id and (n.created_at, n.id) > (r.created_at, r.id)))
     order by r.created_at`,
    [owner, before, ACTIVE_RUN_STATUSES],
  )).rows.map(row => row.id)
  return {
    get,
    async insert(owner, run) {
      const result = await pool.query(
        `insert into workflow_runs (id, workflow_id, owner_id, source, status, trigger_node_id, idempotency_key, body, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp())
         on conflict (owner_id, workflow_id, idempotency_key) where idempotency_key is not null do nothing`,
        [run.id, run.workflow_id, owner, run.source, run.status, run.trigger_node_id, run.idempotency_key, JSON.stringify(run)],
      )
      if (result.rowCount === 1) return { run, created: true }
      const existing = await one(
        'select body from workflow_runs where owner_id = $1 and workflow_id = $2 and idempotency_key = $3',
        [owner, run.workflow_id, run.idempotency_key],
      )
      return { run: existing!, created: false }
    },
    async update(owner, run) {
      return one('update workflow_runs set status = $3, body = $4 where id = $1 and owner_id = $2 returning body', [run.id, owner, run.status, JSON.stringify(run)])
    },
    async list(owner, workflowId, query) {
      const result = await pool.query<{ body: WorkflowRunRecord }>(
        `with before_row as (select created_at, id from workflow_runs where owner_id = $1 and id = $3)
         select body from workflow_runs
         where owner_id = $1 and workflow_id = $2
           and (not exists (select 1 from before_row) or (created_at, id) < (select created_at, id from before_row))
         order by created_at desc, id desc limit $4`,
        [owner, workflowId, query.before ?? null, query.limit],
      )
      return result.rows.map(row => row.body)
    },
    async active() {
      const result = await pool.query<{ owner_id: string; body: WorkflowRunRecord }>(
        'select owner_id, body from workflow_runs where status = any($1::text[]) order by created_at, id',
        [ACTIVE_RUN_STATUSES],
      )
      return result.rows.map(row => ({ owner: row.owner_id as OwnerId, run: row.body }))
    },
    async lastScheduled(owner, workflowId, triggerNodeId) {
      return one(
        `select body from workflow_runs where owner_id = $1 and workflow_id = $2 and source = 'schedule' and trigger_node_id = $3
         order by created_at desc, id desc limit 1`,
        [owner, workflowId, triggerNodeId],
      )
    },
    async countFinished(owner, before) {
      return (await finished(owner, before)).length
    },
    async deleteFinished(owner, before) {
      const ids = await finished(owner, before)
      for (let at = 0; at < ids.length; at += 500) {
        const some = ids.slice(at, at + 500)
        // Steps first: a crash part way leaves the run, so the next sweep finishes it.
        await pool.query('delete from workflow_steps where owner_id = $1 and run_id = any($2::text[])', [owner, some])
        await pool.query('delete from workflow_runs where owner_id = $1 and id = any($2::text[])', [owner, some])
      }
      return ids.length
    },
  }
}

export function workflowStepCollection(pool: pg.Pool): WorkflowStepCollection {
  const many = async (sql: string, values: unknown[]) => (await pool.query<{ body: WorkflowStepRecord }>(sql, values)).rows.map(row => row.body)
  return {
    async insert(owner, step) {
      await pool.query(
        'insert into workflow_steps (id, workflow_id, owner_id, run_id, status, body, created_at) values ($1, $2, $3, $4, $5, $6, clock_timestamp())',
        [step.id, step.workflow_id, owner, step.run_id, step.status, JSON.stringify(step)],
      )
    },
    async running() {
      const result = await pool.query<{ owner_id: string; body: WorkflowStepRecord }>("select owner_id, body from workflow_steps where status = 'running' order by created_at, id")
      return result.rows.map(row => ({ owner: row.owner_id as OwnerId, step: row.body }))
    },
    async get(owner, id) {
      return (await many('select body from workflow_steps where id = $1 and owner_id = $2', [id, owner]))[0]
    },
    async forRun(owner, runId) {
      return many('select body from workflow_steps where owner_id = $1 and run_id = $2 order by created_at, id', [owner, runId])
    },
    async transition(owner, id, from, patch) {
      // One statement: the status test and the write cannot interleave with another call.
      const rows = await many(
        `update workflow_steps set body = body || $4::jsonb, status = coalesce($4::jsonb->>'status', status)
         where id = $1 and owner_id = $2 and status = any($3::text[]) returning body`,
        [id, owner, from, JSON.stringify(patch)],
      )
      return rows[0]
    },
  }
}
