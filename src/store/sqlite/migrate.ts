/**
 * SQLite schema versions. `schema.sql` is version 1 and applies to an empty file; later versions are
 * entries of `UPGRADES`, applied in order, once each, to a file whose `schema_version` is lower. A file
 * from a newer build is refused, never downgraded or recreated.
 */

import type { DatabaseSync } from 'node:sqlite'
import { loadSqliteSchema } from '../sqlite-schema.ts'

/** A SQLite upgrade step: SQL that takes the schema from `version - 1` to `version`. */
export interface SqliteUpgrade {
  version: number
  sql: string
}

/** Upgrades after version 1, ordered by `version` starting at 2. A new table also goes into `store/migrations/` for Postgres. */
export const UPGRADES: SqliteUpgrade[] = [
  {
    version: 2,
    sql: `create table addons (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index addons_owner_idx on addons (owner_id, created_at);`,
  },
  {
    version: 3,
    sql: `create table sandbox_services (
  id text primary key,
  body jsonb not null,
  sealed text,
  created_at timestamptz not null default current_timestamp
);`,
  },
  {
    version: 4,
    sql: `create table ops_settings (
  key text primary key,
  body jsonb not null,
  sealed text,
  updated_at timestamptz not null default current_timestamp
);
create index sessions_owner_updated_idx on sessions (owner_id, updated_at);`,
  },
  {
    // SQLite cannot change a check, so the table is made again with the kind `learning_failed`.
    version: 5,
    sql: `create table problems_next (
  id text primary key,
  owner_id text not null references owners (id),
  kind text not null check (kind in ('turn_failed', 'stalled', 'waiting_long', 'schedule_failed', 'limit_reached', 'limit_warning', 'learning_failed')),
  key text not null,
  created_at timestamptz not null,
  session_id text,
  agent_id text,
  bot_id text,
  task_id text,
  title text not null,
  detail text not null default '',
  data jsonb,
  dismissed_at timestamptz,
  resolved_at timestamptz
);
insert into problems_next (id, owner_id, kind, key, created_at, session_id, agent_id, bot_id, task_id, title, detail, data, dismissed_at, resolved_at)
  select id, owner_id, kind, key, created_at, session_id, agent_id, bot_id, task_id, title, detail, data, dismissed_at, resolved_at from problems;
drop table problems;
alter table problems_next rename to problems;
create unique index problems_open_idx on problems (owner_id, kind, key) where dismissed_at is null and resolved_at is null;
create index problems_owner_idx on problems (owner_id, created_at desc);`,
  },
  {
    version: 6,
    sql: `alter table published_sites add column domain text;
alter table published_sites add column domain_proof text;
alter table published_sites add column domain_live_at timestamptz;`,
  },
]

/** The schema version this build writes and understands. */
export const SQLITE_SCHEMA_VERSION: number = UPGRADES.reduce((top, step) => Math.max(top, step.version), 1)

/** The file's schema is newer than this build. */
export class StoreVersionError extends Error {
  /**
   * @param found - version stored in the file.
   * @param supported - highest version this build knows.
   */
  constructor(readonly found: number, readonly supported: number) {
    super(`The database file has schema version ${found}, but this build only understands up to ${supported}. Update Agentry, or use a different file.`)
    this.name = 'StoreVersionError'
  }
}

/**
 * Create or upgrade the schema inside one transaction.
 * @param db - open database.
 * @param schema - the version-1 SQL; defaults to the bundled `schema.sql`.
 * @throws StoreVersionError when the file is newer than this build.
 */
export function migrateSqlite(db: DatabaseSync, schema: string = loadSqliteSchema()): void {
  db.exec('begin immediate')
  try {
    db.exec('create table if not exists schema_version (version integer not null)')
    const row = db.prepare('select max(version) as version from schema_version').get() as { version: number | null }
    let current = row.version
    if (current === null) {
      const used = db.prepare("select count(*) as n from sqlite_master where type = 'table' and name not like 'sqlite_%' and name <> 'schema_version'").get() as { n: number }
      if (used.n > 0) throw new Error('The database file has tables but no schema_version; it was not made by Agentry.')
      db.exec(schema)
      current = 1
      db.prepare('insert into schema_version (version) values (?)').run(current)
    }
    if (current > SQLITE_SCHEMA_VERSION) throw new StoreVersionError(current, SQLITE_SCHEMA_VERSION)
    for (const step of [...UPGRADES].sort((a, b) => a.version - b.version)) {
      if (step.version <= current) continue
      db.exec(step.sql)
      current = step.version
    }
    db.exec('delete from schema_version')
    db.prepare('insert into schema_version (version) values (?)').run(current)
    db.exec('commit')
  } catch (error) {
    db.exec('rollback')
    throw error
  }
}
