-- Per-agent learning (opt-in on the agent): notes an agent keeps about the user and their work, and two columns on skills
-- for learned skills (the chat that taught it, and how often a session loaded it).

create table agent_notes (
  id text primary key,
  owner_id text not null references owners (id),
  agent_id text not null references agents (id) on delete cascade,
  kind text not null check (kind in ('user', 'work')),
  content text not null,
  status text not null check (status in ('pending_review', 'active')),
  source_session_id text,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index agent_notes_owner_agent_idx on agent_notes (owner_id, agent_id, created_at desc);

alter table skills add column source_session_id text;
alter table skills add column used_count integer not null default 0;
