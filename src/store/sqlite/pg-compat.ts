/**
 * SPIKE: a `pg.Pool` look-alike over `node:sqlite`, so the Postgres store files run unchanged on SQLite.
 *
 * It does four jobs: rewrite the Postgres dialect the store files use (placeholders, casts, `any()`, JSON
 * operators, `now()`), convert parameters (Date, boolean, array, object), convert result values back by the
 * declared column types in `schema.sql`, and serialize use of the one connection (a client from `connect()`
 * holds a lock until `release()`, so `begin ... commit` blocks never interleave with other calls).
 */

import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

/** The slice of `pg.QueryResult` the store files read. */
export interface CompatResult<R> {
  rows: R[]
  rowCount: number | null
}

/** A connection checked out with `connect()`. */
export interface CompatClient {
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<CompatResult<R>>
  release(): void
}

/** What the store files call on the pool. */
export interface CompatPool extends Omit<CompatClient, 'release'> {
  connect(): Promise<CompatClient>
}

/** Postgres-only statements the store files send, with their SQLite form. Keyed by the exact fragment. */
const FRAGMENTS: Array<[RegExp, string]> = [
  // jsonb merge of session metadata (one statement, atomic on the stored value).
  [/jsonb_set\(body, '\{metadata\}', jsonb_strip_nulls\(coalesce\(body->'metadata', '\{\}'::jsonb\) \|\| (\$\d+)::jsonb\)\)/g, 'agentry_merge_metadata(body, $1)'],
  [/coalesce\(body->'metadata' \? (\$\d+), false\)/g, 'agentry_has_key(body->\'metadata\', $1)'],
  [/body->'metadata' @> (\$\d+)::jsonb/g, 'agentry_contains(body->\'metadata\', $1)'],
  [/body \|\| (\$\d+)::jsonb/g, 'agentry_concat(body, $1)'],
  [/body \|\| jsonb_build_object\('status', 'interrupted', 'closed_at', extract\(epoch from now\(\)\)::bigint\)/g, "agentry_concat(body, json_object('status', 'interrupted', 'closed_at', cast(strftime('%s','now') as integer)))"],
  [/to_timestamp\((\$\d+)\)/g, `strftime('%Y-%m-%dT%H:%M:%fZ', $1, 'unixepoch')`],
  [/(\w+) = any\(\s*(\$\d+)(?:::\w+\[\])?\s*\)/g, '$1 in (select value from json_each($2))'],
  [/\bis not distinct from\b/g, 'is'],
  [/\bfor update\b/g, ''],
  [/\b(clock_timestamp|now)\(\)/g, 'agentry_clock()'],
  [/(name like \$\d+)/g, "$1 escape '\\'"],
  [/::[a-z]+(\[\])?/g, ''],
  [/\$(\d+)/g, '?$1'],
]

/**
 * @param sql - Postgres-dialect text from a store file.
 * @returns SQLite text.
 */
export function translate(sql: string): string {
  let out = sql
  for (const [pattern, replacement] of FRAGMENTS) out = out.replace(pattern, replacement)
  // SQLite wants a LIMIT before OFFSET.
  if (/\boffset\b/i.test(out) && !/\blimit\b/i.test(out)) out = out.replace(/\boffset\b/i, 'limit -1 offset')
  return out
}

/** @returns whether `a` contains `b` the way jsonb `@>` does. */
function contains(a: unknown, b: unknown): boolean {
  if (Array.isArray(b)) return Array.isArray(a) && b.every(item => a.some(candidate => contains(candidate, item)))
  if (b !== null && typeof b === 'object') {
    if (a === null || typeof a !== 'object' || Array.isArray(a)) return false
    return Object.entries(b).every(([key, value]) => key in a && contains((a as Record<string, unknown>)[key], value))
  }
  return a === b
}

/**
 * Register the few jsonb functions the dialect rewrite points at.
 * @param db - open database.
 */
function registerFunctions(db: DatabaseSync): void {
  // Postgres `clock_timestamp()` has microseconds, so rows inserted in one test tick still order by insertion.
  // Millisecond text cannot, so the clock never repeats: a call in the same millisecond gets the next one.
  let last = 0
  db.function('agentry_clock', () => {
    last = Math.max(Date.now(), last + 1)
    return new Date(last).toISOString()
  })
  const parse = (value: unknown): unknown => (typeof value === 'string' ? JSON.parse(value) as unknown : null)
  db.function('agentry_contains', { deterministic: true }, (a, b) => (a === null || b === null ? null : contains(parse(a), parse(b)) ? 1 : 0))
  db.function('agentry_has_key', { deterministic: true }, (a, key) => {
    const value = parse(a)
    return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof key === 'string' && key in value ? 1 : 0
  })
  db.function('agentry_concat', { deterministic: true }, (a, b) => JSON.stringify({ ...(parse(a) as object), ...(parse(b) as object) }))
  db.function('agentry_merge_metadata', { deterministic: true }, (body, patch) => {
    const stored = parse(body) as { metadata?: Record<string, unknown> }
    const merged = { ...(stored.metadata ?? {}), ...(parse(patch) as Record<string, unknown>) }
    for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key]
    return JSON.stringify({ ...stored, metadata: merged })
  })
}

/** @returns a bindable value for a store-file parameter. */
function toSqlParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'string') return value
  if (value instanceof Uint8Array) return value
  return JSON.stringify(value)
}

/**
 * Open a database, apply `schema` when it is empty, and wrap it as a pool.
 * @param file - path or `:memory:`.
 * @param schema - SQL text applied once, recorded in `schema_migrations`.
 * @returns the pool and a close function.
 */
export function openCompat(file: string, schema: string): { pool: CompatPool; db: DatabaseSync; close(): void } {
  const db = new DatabaseSync(file)
  db.exec('pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000; pragma synchronous = normal')
  registerFunctions(db)
  db.exec('create table if not exists schema_migrations (name text primary key, applied_at text not null)')
  if (db.prepare("select 1 from schema_migrations where name = 'sqlite-0001'").get() === undefined) {
    db.exec('begin')
    try {
      db.exec(schema)
      db.prepare('insert into schema_migrations (name, applied_at) values (?, ?)').run('sqlite-0001', new Date().toISOString())
      db.exec('commit')
    } catch (error) {
      db.exec('rollback')
      throw error
    }
  }
  // Declared types by table and column, read back from the schema so result conversion follows it.
  const types = new Map<string, Map<string, string>>()
  for (const { name } of db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as Array<{ name: string }>) {
    types.set(name, new Map((db.prepare(`pragma table_info(${name})`).all() as Array<{ name: string; type: string }>).map(column => [column.name, column.type.toLowerCase()])))
  }
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  const translated = new Map<string, { sql: string; tables: string[]; reads: boolean }>()
  const typeOf = (tables: string[], column: string): string | undefined => {
    for (const table of tables) {
      const type = types.get(table)?.get(column)
      if (type !== undefined) return type
    }
    for (const columns of types.values()) if (columns.has(column)) return columns.get(column)
    return undefined
  }
  const convert = (tables: string[], row: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(row)) {
      const type = typeOf(tables, key)
      if (value === null || value === undefined || type === undefined) out[key] = value
      else if (type === 'timestamptz') out[key] = new Date(String(value))
      else if (type === 'jsonb') out[key] = typeof value === 'string' ? JSON.parse(value) as unknown : value
      else if (type === 'boolean') out[key] = value === 1 || value === true
      else out[key] = value
    }
    return out
  }
  const run = <R>(sql: string, params: readonly unknown[] = []): CompatResult<R> => {
    let plan = translated.get(sql)
    if (plan === undefined) {
      const text = translate(sql)
      const tables = [...sql.matchAll(/\b(?:from|join|update|into)\s+([a-z_]+)/gi)].map(match => match[1]!.toLowerCase())
      plan = { sql: text, tables, reads: /^\s*(select|with)\b/i.test(text) || /\breturning\b/i.test(text) }
      translated.set(sql, plan)
    }
    let statement = statements.get(plan.sql)
    if (statement === undefined) {
      statement = db.prepare(plan.sql)
      statements.set(plan.sql, statement)
    }
    const bound = params.map(toSqlParam)
    try {
      if (plan.reads) {
        const rows = (statement.all(...bound) as Array<Record<string, unknown>>).map(row => convert(plan.tables, row))
        return { rows: rows as R[], rowCount: rows.length }
      }
      const result = statement.run(...bound)
      return { rows: [], rowCount: Number(result.changes) }
    } catch (error) {
      throw mapError(error)
    }
  }
  // One connection: a client keeps the lock from connect() to release(); plain pool.query waits its turn.
  let tail: Promise<void> = Promise.resolve()
  const lock = (): Promise<() => void> => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const turn = tail.then(() => release)
    tail = tail.then(() => held)
    return turn
  }
  const pool: CompatPool = {
    async query<R>(sql: string, params?: readonly unknown[]) {
      const release = await lock()
      try { return run<R>(sql, params) } finally { release() }
    },
    async connect() {
      const release = await lock()
      return { query: <R>(sql: string, params?: readonly unknown[]) => Promise.resolve(run<R>(sql, params)), release }
    },
  }
  return { pool, db, close: () => { db.close() } }
}

/** Give SQLite constraint errors the `code` (and `constraint`) Postgres callers test for. */
function mapError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : ''
  const mapped = error as { code?: string; constraint?: string }
  if (/UNIQUE constraint failed/.test(message)) {
    mapped.code = '23505'
    mapped.constraint = /: (\w+)\.id$/.test(message) ? `${/: (\w+)\./.exec(message)![1]!}_pkey` : `${/: (\w+)\./.exec(message)?.[1] ?? 'unknown'}_unique`
  } else if (/FOREIGN KEY constraint failed/.test(message)) mapped.code = '23503'
  else if (/CHECK constraint failed/.test(message)) mapped.code = '23514'
  return error
}
