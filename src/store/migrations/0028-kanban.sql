-- Kanban cards: one owner-scoped row per card; parents, comments and runs live in the jsonb body.
create table kanban_cards (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index kanban_cards_owner_idx on kanban_cards (owner_id, created_at);
