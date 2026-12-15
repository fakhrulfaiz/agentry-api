-- The newest hand edit of an app shown with show_app, one row per app of a chat; it goes with the chat.

create table app_edits (
  session_id text not null references sessions (id) on delete cascade,
  app_id text not null,
  owner_id text not null references owners (id),
  title text not null,
  kind text not null check (kind in ('app', 'slides', 'page')),
  html text not null,
  created_at timestamptz not null,
  primary key (session_id, app_id)
);
