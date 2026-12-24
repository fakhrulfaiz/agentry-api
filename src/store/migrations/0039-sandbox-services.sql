-- Sandbox services this server is connected to, for everyone on it (`sandbox/services.ts`). The key is sealed. The row
-- `settings` holds where new work runs by default.
create table sandbox_services (
  id text primary key,
  body jsonb not null,
  sealed text,
  created_at timestamptz not null default now()
);
