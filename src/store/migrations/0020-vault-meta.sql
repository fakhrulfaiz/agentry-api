-- Vault secrets live in owner_secrets as `vault:<NAME>` rows; `meta` holds their note and which agents may use them
-- (`{ "note": "…", "agents": "all" | ["agent id", …] }`). Connector keys keep `{}`.
alter table owner_secrets add column meta jsonb not null default '{}'::jsonb;
