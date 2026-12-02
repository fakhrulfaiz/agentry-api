-- Channel credentials are deployment-wide and encrypted by the API before insert.
create table channel_configs (
  provider text primary key,
  sealed text not null,
  last4 text,
  updated_by text not null,
  updated_at timestamptz not null default now()
);
