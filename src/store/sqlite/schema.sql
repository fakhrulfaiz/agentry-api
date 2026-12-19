-- SQLite schema equal to the end state of Postgres migrations 0001-0037.
-- Types: timestamptz -> text (ISO-8601, UTC, millisecond), jsonb -> text (JSON), boolean -> integer 0/1.
-- The adapter (`pg-compat.ts`) converts by the declared type names below, so keep the names `timestamptz`, `jsonb`, `boolean`.

create table owners (
  id text primary key,
  created_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table agents (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index agents_owner_created_idx on agents (owner_id, created_at desc);

create table environment_templates (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index environment_templates_owner_created_idx on environment_templates (owner_id, created_at desc);

create table environments (
  id text primary key,
  owner_id text not null references owners (id),
  provider text not null,
  status text not null,
  workspace_path text,
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index environments_owner_created_idx on environments (owner_id, created_at desc);

create table projects (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  name text not null,
  status text not null default 'active',
  pinned boolean not null default 0,
  archived_at timestamptz,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index projects_owner_created_idx on projects (owner_id, created_at desc);
create index projects_owner_status_pinned_created_idx on projects (owner_id, status, pinned, created_at desc);

create table sessions (
  id text primary key,
  owner_id text not null references owners (id),
  agent_id text,
  environment_id text,
  dsh_session_id text not null,
  status text not null,
  last_error text,
  model text not null,
  reasoning_effort text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  body jsonb not null default '{}',
  project_id text references projects (id)
);
create index sessions_owner_created_idx on sessions (owner_id, created_at desc);
create index sessions_status_idx on sessions (status);
create index sessions_owner_project_created_idx on sessions (owner_id, project_id, created_at desc);

create table admin_audit (
  id integer primary key autoincrement,
  actor text not null,
  action text not null,
  target text not null,
  at timestamptz not null
);

create table files (
  id text primary key,
  owner_id text not null references owners (id),
  name text not null,
  media_type text not null,
  bytes integer not null,
  sha256 text not null,
  status text not null check (status in ('staged', 'attached')),
  session_id text,
  attachment_id text,
  attachment jsonb,
  workspace_path text,
  created_at timestamptz not null,
  attached_at timestamptz
);
create index files_owner_status_created_idx on files (owner_id, status, created_at);
create index files_owner_session_attachment_idx on files (owner_id, session_id, attachment_id);

create table skills (
  id text primary key,
  owner_id text not null references owners (id),
  scope text not null constraint skills_scope_check check (scope in ('library', 'agent', 'project')),
  agent_id text,
  project_id text,
  name text not null,
  description text not null,
  source text not null check (source in ('upload', 'github', 'editor', 'chat')),
  origin jsonb,
  content_hash text not null,
  has_scripts boolean not null,
  status text not null check (status in ('pending_review', 'active')),
  source_session_id text,
  used_count integer not null default 0,
  pending_patch_body text,
  pending_patch_reason text,
  pending_patch_created_at timestamptz,
  locked boolean not null default 0,
  pinned boolean not null default 0,
  lifecycle text not null default 'active' check (lifecycle in ('active', 'stale', 'archived')),
  last_used_at timestamptz,
  merge_sources jsonb,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (owner_id, name),
  constraint skills_scope_owner_check check ((scope = 'agent') = (agent_id is not null) and (scope = 'project') = (project_id is not null)),
  constraint skills_pending_patch_complete check (
    (pending_patch_body is null and pending_patch_reason is null and pending_patch_created_at is null)
    or (pending_patch_body is not null and pending_patch_reason is not null and pending_patch_created_at is not null)
  )
);
create index skills_owner_scope_agent_idx on skills (owner_id, scope, agent_id);
create index skills_status_updated_idx on skills (status, updated_at);
create index skills_owner_project_idx on skills (owner_id, project_id);

create table skill_versions (
  id text primary key,
  owner_id text not null references owners (id),
  skill_id text not null references skills (id) on delete cascade,
  version integer not null check (version > 0),
  body text not null,
  description text not null,
  source text not null check (source in ('learned', 'edited', 'rollback')),
  created_at timestamptz not null,
  unique (skill_id, version)
);
create index skill_versions_owner_skill_idx on skill_versions (owner_id, skill_id, version);

create table owner_secrets (
  owner_id text not null references owners (id),
  name text not null,
  sealed text not null,
  last4 text not null,
  created_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  meta jsonb not null default '{}',
  primary key (owner_id, name)
);

create table library_sources (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index library_sources_owner_created_idx on library_sources (owner_id, created_at desc);

create table app_tools (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index app_tools_owner_created_idx on app_tools (owner_id, created_at desc);

create table external_runs (
  id text primary key,
  owner_id text not null references owners (id),
  session_id text not null references sessions (id) on delete cascade,
  body jsonb not null,
  created_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index external_runs_session_idx on external_runs (session_id, created_at);

create table agent_notes (
  id text primary key,
  owner_id text not null references owners (id),
  agent_id text not null references agents (id) on delete cascade,
  kind text not null check (kind in ('user', 'work')),
  content text not null,
  status text not null check (status in ('pending_review', 'active')),
  source_session_id text,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  replaces text
);
create index agent_notes_owner_agent_idx on agent_notes (owner_id, agent_id, created_at desc);

-- Recall index. Postgres uses a generated tsvector + GIN; here FTS5 over the same rows (see sqlite-learning-data.ts).
create table learning_session_docs (
  id integer primary key autoincrement,
  owner_id text not null references owners (id),
  agent_id text not null,
  session_id text not null,
  seq integer not null,
  role text not null check (role in ('user', 'assistant')),
  text text not null,
  created_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  unique (owner_id, agent_id, session_id, seq)
);
create index learning_session_docs_scope_idx on learning_session_docs (owner_id, agent_id, session_id, seq);
create virtual table learning_session_docs_fts using fts5(text, content='learning_session_docs', content_rowid='id', tokenize='porter unicode61');
create trigger learning_session_docs_ai after insert on learning_session_docs begin
  insert into learning_session_docs_fts (rowid, text) values (new.id, new.text);
end;
create trigger learning_session_docs_ad after delete on learning_session_docs begin
  insert into learning_session_docs_fts (learning_session_docs_fts, rowid, text) values ('delete', old.id, old.text);
end;

create table learning_curator (
  owner_id text not null references owners (id),
  agent_id text not null,
  last_run_at timestamptz,
  proposals integer not null default 0,
  primary key (owner_id, agent_id)
);

create table learning_state (
  owner_id text not null references owners (id),
  agent_id text not null,
  kind text not null,
  key text not null,
  data jsonb not null,
  updated_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  primary key (owner_id, agent_id, kind, key)
);

create table learning_audit (
  id integer primary key autoincrement,
  owner_id text not null references owners (id),
  agent_id text not null,
  at timestamptz not null,
  action text not null,
  actor text,
  proposal_id text,
  detail jsonb
);
create index learning_audit_scope_idx on learning_audit (owner_id, agent_id, at);

create table learning_reviews (
  id integer primary key autoincrement,
  owner_id text not null references owners (id),
  agent_id text not null,
  at timestamptz not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  outcome text not null check (outcome in ('decision', 'failed'))
);
create index learning_reviews_owner_idx on learning_reviews (owner_id, at);

create table bot_profiles (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index bot_profiles_owner_idx on bot_profiles (owner_id, created_at desc);
create unique index bot_profiles_owner_handle_idx on bot_profiles (owner_id, (body->>'handle'));

create table rooms (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index rooms_owner_idx on rooms (owner_id, created_at desc);

create table room_messages (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index room_messages_owner_room_idx on room_messages (owner_id, (body->>'room_id'), created_at);

create table room_queue (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index room_queue_owner_room_idx on room_queue (owner_id, (body->>'room_id'), created_at);

create table channel_bindings (
  id text primary key,
  owner_id text not null references owners(id) on delete cascade,
  provider text not null,
  platform_user_id text not null,
  agent_id text,
  session_id text,
  created_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  unique (provider, platform_user_id)
);
create index channel_bindings_owner_created on channel_bindings (owner_id, created_at desc);

create table channel_pairing_codes (
  id text primary key,
  owner_id text not null references owners(id) on delete cascade,
  provider text not null,
  agent_id text,
  code_hash text not null unique,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index channel_pairing_codes_owner on channel_pairing_codes (owner_id, created_at desc);

-- Chat SDK state (subscriptions, locks, cache, lists, queues), used by `createSqliteState`. Times are epoch milliseconds.
create table chat_state_subscriptions (
  key_prefix text not null,
  thread_id text not null,
  primary key (key_prefix, thread_id)
);
create table chat_state_locks (
  key_prefix text not null,
  thread_id text not null,
  token text not null,
  expires_at integer not null,
  primary key (key_prefix, thread_id)
);
create table chat_state_cache (
  key_prefix text not null,
  cache_key text not null,
  value text not null,
  expires_at integer,
  primary key (key_prefix, cache_key)
);
create table chat_state_lists (
  seq integer primary key autoincrement,
  key_prefix text not null,
  list_key text not null,
  value text not null,
  expires_at integer
);
create index chat_state_lists_key on chat_state_lists (key_prefix, list_key, seq);
create table chat_state_queues (
  seq integer primary key autoincrement,
  key_prefix text not null,
  thread_id text not null,
  value text not null,
  expires_at integer not null
);
create index chat_state_queues_key on chat_state_queues (key_prefix, thread_id, seq);

create table channel_configs (
  provider text primary key,
  sealed text not null,
  last4 text,
  updated_by text not null,
  updated_at timestamptz not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table bot_departments (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index bot_departments_owner_idx on bot_departments (owner_id, created_at);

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
  input_tokens integer not null default 0,
  cached_tokens integer not null default 0,
  output_tokens integer not null default 0,
  reasoning_tokens integer not null default 0,
  cost_usd real,
  source text not null check (source in ('chat', 'bot', 'schedule', 'learning', 'subagent', 'workflow')),
  primary key (owner_id, session_id, turn_id)
);
create index usage_events_owner_at_idx on usage_events (owner_id, at);

create table usage_prices (
  owner_id text not null references owners (id),
  model text not null,
  provider text not null default '',
  input_per_m real,
  output_per_m real,
  cached_input_per_m real,
  primary key (owner_id, model)
);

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
create unique index problems_open_idx on problems (owner_id, kind, key) where dismissed_at is null and resolved_at is null;
create index problems_owner_idx on problems (owner_id, created_at desc);

create table notification_settings (
  owner_id text primary key references owners (id) on delete cascade,
  data jsonb not null
);

create table published_sites (
  id text primary key,
  owner_id text not null references owners (id) on delete cascade,
  name text not null,
  destination text not null check (destination in ('netlify', 'vercel', 'agentry')),
  url text not null,
  site_ref text not null,
  files integer not null default 0,
  size_bytes integer not null default 0,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  session_id text,
  agent_id text,
  bot_id text,
  app_id text,
  unique (owner_id, destination, name)
);
create unique index published_sites_ref_idx on published_sites (destination, site_ref);

create table replays (
  id text primary key,
  owner_id text not null references owners (id) on delete cascade,
  bot_id text not null,
  session_id text not null,
  turn_id text not null,
  environment_id text not null,
  started_at timestamptz not null,
  duration_seconds real not null default 0,
  size_bytes integer not null default 0,
  title text not null default '',
  steps_count integer not null default 0,
  state text not null default 'recording' check (state in ('recording', 'ready', 'failed'))
);
create index replays_bot_idx on replays (owner_id, bot_id, started_at desc);

create table agentry_presets (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index agentry_presets_owner_idx on agentry_presets (owner_id, created_at);

create table mcp_servers (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index mcp_servers_owner_idx on mcp_servers (owner_id, created_at);

create table kanban_cards (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index kanban_cards_owner_idx on kanban_cards (owner_id, created_at);

create table workflows (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index workflows_owner_idx on workflows (owner_id, created_at desc);

create table workflow_versions (
  id text primary key,
  workflow_id text not null,
  owner_id text not null references owners (id),
  kind text not null,
  body jsonb not null,
  created_at timestamptz not null
);
create index workflow_versions_workflow_idx on workflow_versions (workflow_id, created_at desc);

create table workflow_runs (
  id text primary key,
  workflow_id text not null,
  owner_id text not null references owners (id),
  source text not null,
  status text not null,
  trigger_node_id text,
  idempotency_key text,
  body jsonb not null,
  created_at timestamptz not null
);
create unique index workflow_runs_key_idx on workflow_runs (owner_id, workflow_id, idempotency_key) where idempotency_key is not null;
create index workflow_runs_workflow_idx on workflow_runs (owner_id, workflow_id, created_at desc);
create index workflow_runs_status_idx on workflow_runs (status);

create table workflow_steps (
  id text primary key,
  workflow_id text not null,
  owner_id text not null references owners (id),
  run_id text,
  status text not null,
  body jsonb not null,
  created_at timestamptz not null
);
create index workflow_steps_run_idx on workflow_steps (run_id, created_at);
create index workflow_steps_workflow_idx on workflow_steps (owner_id, workflow_id);

create table workflow_deliveries (
  id text primary key,
  workflow_id text not null,
  owner_id text not null references owners (id),
  trigger_node_id text not null,
  delivery_id text not null,
  run_id text,
  created_at timestamptz not null,
  unique (trigger_node_id, delivery_id)
);

create table app_edits (
  session_id text not null references sessions (id) on delete cascade,
  app_id text not null,
  owner_id text not null references owners (id),
  title text not null,
  kind text not null check (kind in ('app', 'slides', 'page', 'doc', 'sheet', 'deck')),
  html text not null,
  created_at timestamptz not null,
  primary key (session_id, app_id)
);

create table model_kinds (
  model text primary key,
  kind text not null check (kind in ('decision', 'embedding'))
);
