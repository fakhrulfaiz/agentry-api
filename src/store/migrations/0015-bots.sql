-- Bot social layers. The bot's setup is a normal agent row marked metadata.kind = 'bot';
-- only the room-facing details live here. Body layout matches app_tools so the
-- generic owned-collection adapter can serve it.

create table bot_profiles (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index bot_profiles_owner_idx on bot_profiles (owner_id, created_at desc);
create unique index bot_profiles_owner_handle_idx on bot_profiles (owner_id, (body->>'handle'));
