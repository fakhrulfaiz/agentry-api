-- Stored app wrapper tools per owner: a slim tool around one Composio action, made by the Agentry assistant.

create table app_tools (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index app_tools_owner_created_idx on app_tools (owner_id, created_at desc);
