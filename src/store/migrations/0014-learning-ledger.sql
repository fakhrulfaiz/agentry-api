-- Phase 3 Task 7: the self-learning plugin's counters, proposals (refusals included), audit and review
-- log move from files to Postgres, so several API servers share them. Everything is keyed by owner + agent.

-- A small keyed document per (owner, agent): review counters ('counters'), stored proposals ('proposal').
create table learning_state (
  owner_id text not null references owners (id),
  agent_id text not null,
  kind text not null,
  key text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (owner_id, agent_id, kind, key)
);

create table learning_audit (
  id bigserial primary key,
  owner_id text not null references owners (id),
  agent_id text not null,
  at timestamptz not null,
  action text not null,
  actor text,
  proposal_id text,
  detail jsonb
);
create index learning_audit_scope_idx on learning_audit (owner_id, agent_id, at);

-- One row per review attempt; the per-owner daily and monthly limits and the usage route read it.
create table learning_reviews (
  id bigserial primary key,
  owner_id text not null references owners (id),
  agent_id text not null,
  at timestamptz not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  outcome text not null check (outcome in ('decision', 'failed'))
);
create index learning_reviews_owner_idx on learning_reviews (owner_id, at);
