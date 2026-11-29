-- Runs of external coding agents (Claude Code) that a session delegated to: no child Session exists for them, so each run is kept here.

create table external_runs (
  id text primary key,
  owner_id text not null references owners (id),
  session_id text not null references sessions (id) on delete cascade,
  body jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index external_runs_session_idx on external_runs (session_id, created_at);
