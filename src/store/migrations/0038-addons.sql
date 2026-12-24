-- Add-ons: programs that bring chat tools and workflow nodes (address, key and what they last said about themselves).
create table addons (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index addons_owner_idx on addons (owner_id, created_at);
