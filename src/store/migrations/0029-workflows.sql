-- Workflows: definitions and versions are owner-scoped jsonb records; runs and
-- steps keep the whole record in body and copy the filtered fields to columns.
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

-- Unused until webhook triggers (phase 2); created now so they need no migration.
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
