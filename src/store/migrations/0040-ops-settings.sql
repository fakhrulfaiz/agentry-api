-- Settings for running the service (`ops/store.ts`): auto-delete per owner, logs, tracing and metrics.
create table ops_settings (
  key text primary key,
  body jsonb not null,
  sealed text,
  updated_at timestamptz not null default now()
);
-- Finds the chats nobody used for a while.
create index sessions_owner_updated_idx on sessions (owner_id, updated_at);
