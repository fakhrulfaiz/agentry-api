-- Phase 3: recall over an agent's past chats, and the curator's skill lifecycle.

-- One row per user or assistant message of a chat that belongs to an agent that learns.
-- Always read by (owner_id, agent_id); never across owners or agents.
create table learning_session_docs (
  id bigserial primary key,
  owner_id text not null references owners (id),
  agent_id text not null,
  session_id text not null,
  seq integer not null,
  role text not null check (role in ('user', 'assistant')),
  text text not null,
  tsv tsvector generated always as (to_tsvector('english', text)) stored,
  created_at timestamptz not null default now(),
  unique (owner_id, agent_id, session_id, seq)
);
create index learning_session_docs_tsv_idx on learning_session_docs using gin (tsv);
create index learning_session_docs_scope_idx on learning_session_docs (owner_id, agent_id, session_id, seq);

-- active -> stale (30 days unused) -> archived (90 days); pinned skills never move.
alter table skills add column lifecycle text not null default 'active' check (lifecycle in ('active', 'stale', 'archived'));
alter table skills add column last_used_at timestamptz;
-- A merge proposal: approving the new skill archives these learned skills of the same agent.
alter table skills add column merge_sources jsonb;

create table learning_curator (
  owner_id text not null references owners (id),
  agent_id text not null,
  last_run_at timestamptz,
  proposals integer not null default 0,
  primary key (owner_id, agent_id)
);
