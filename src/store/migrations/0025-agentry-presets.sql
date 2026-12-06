create table agentry_presets (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index agentry_presets_owner_idx on agentry_presets (owner_id, created_at);
