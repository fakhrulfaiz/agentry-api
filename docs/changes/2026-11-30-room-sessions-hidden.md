# Room sessions are left out of the session list

2026-11-30

A bot's conversation runs in ordinary sessions that carry `room_id` and `bot_id` metadata. They showed up beside the owner's own chats.

`GET /v1/agents/sessions` now passes `withoutMetadataKey: 'room_id'` to the store unless the request filters on `metadata[room_id]` or `metadata[bot_id]`. `SessionListQuery.withoutMetadataKey` is applied in the query, before the limit, in both stores. Internal callers do not set it. No migration.

Also: the Postgres contract tests truncate the bot and room tables, which they failed on since those migrations.
