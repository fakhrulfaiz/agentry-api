-- Screen recordings of a bot's turns on its desktop computer (the video and steps stay on the computer).
create table replays (
  id text primary key,
  owner_id text not null references owners (id) on delete cascade,
  bot_id text not null,
  session_id text not null,
  turn_id text not null,
  environment_id text not null,
  started_at timestamptz not null,
  duration_seconds double precision not null default 0,
  size_bytes bigint not null default 0,
  title text not null default '',
  steps_count integer not null default 0,
  state text not null default 'recording' check (state in ('recording', 'ready', 'failed'))
);
create index replays_bot_idx on replays (owner_id, bot_id, started_at desc);
