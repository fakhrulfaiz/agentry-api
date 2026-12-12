-- The owner's MCP server registry: servers added once and used by many agents, bots and chats (ids on the agent record).
create table mcp_servers (
  id text primary key,
  owner_id text not null references owners (id),
  body jsonb not null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index mcp_servers_owner_idx on mcp_servers (owner_id, created_at);
