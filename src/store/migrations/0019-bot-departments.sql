create table bot_departments (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index bot_departments_owner_idx on bot_departments (owner_id, created_at);
