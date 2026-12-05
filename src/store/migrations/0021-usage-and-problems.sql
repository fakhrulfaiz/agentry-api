-- Usage ledger (one row per finished turn), the owner's price overrides and spending limits, and Problems.

create table usage_events (
  owner_id text not null references owners (id),
  session_id text not null,
  turn_id text not null,
  id text not null,
  at timestamptz not null,
  agent_id text,
  bot_id text,
  model text not null,
  provider text not null default '',
  input_tokens bigint not null default 0,
  cached_tokens bigint not null default 0,
  output_tokens bigint not null default 0,
  reasoning_tokens bigint not null default 0,
  cost_usd double precision,
  source text not null check (source in ('chat', 'bot', 'schedule', 'learning', 'subagent')),
  primary key (owner_id, session_id, turn_id)
);
create index usage_events_owner_at_idx on usage_events (owner_id, at);

create table usage_prices (
  owner_id text not null references owners (id),
  model text not null,
  provider text not null default '',
  input_per_m double precision,
  output_per_m double precision,
  cached_input_per_m double precision,
  primary key (owner_id, model)
);

-- Limits and the warnings already raised, as one document per owner.
create table usage_settings (
  owner_id text primary key references owners (id),
  data jsonb not null
);

create table problems (
  id text primary key,
  owner_id text not null references owners (id),
  kind text not null check (kind in ('turn_failed', 'stalled', 'waiting_long', 'schedule_failed', 'limit_reached', 'limit_warning')),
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
-- One open problem per (kind, key).
create unique index problems_open_idx on problems (owner_id, kind, key) where dismissed_at is null and resolved_at is null;
create index problems_owner_idx on problems (owner_id, created_at desc);
