-- Sites an agent or bot put online with publish_site (Netlify or an Agentry link).
create table published_sites (
  id text primary key,
  owner_id text not null references owners (id) on delete cascade,
  name text not null,
  destination text not null check (destination in ('netlify', 'agentry')),
  url text not null,
  site_ref text not null,
  files integer not null default 0,
  size_bytes bigint not null default 0,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  session_id text,
  agent_id text,
  bot_id text,
  unique (owner_id, destination, name)
);
create unique index published_sites_ref_idx on published_sites (destination, site_ref);
