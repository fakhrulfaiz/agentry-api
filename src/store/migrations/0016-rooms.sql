-- Rooms, their durable transcript, and the follow-up queue. The human owner
-- is the authenticated principal, not a member row; room membership is the
-- hard boundary for which bots may take part.

create table rooms (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index rooms_owner_idx on rooms (owner_id, created_at desc);

create table room_messages (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index room_messages_owner_room_idx on room_messages (owner_id, (body->>'room_id'), created_at);

create table room_queue (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index room_queue_owner_room_idx on room_queue (owner_id, (body->>'room_id'), created_at);
