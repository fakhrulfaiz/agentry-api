# Routes

Paths other than `/health` sit under the configured `prefix` (default `/v1`). Send `OpenAI-Beta: agents=v1`.

## Optional features

`GET /v1/agents/features` answers which optional areas this server runs (`{ "object": "agentry.features", "data": { "bots": { "enabled": true } } }`). Everything is on unless config `features: { bots: false }` or the environment variable `AGENTRY_FEATURES_DISABLE=bots` (comma-separated, wins over config) switches it off. With `bots` off the bot, room, department and replay routes answer 404 and chats get no bot tools or prompt; saved agents, chats and usage rows that already carry a bot id still list and load. An unknown feature id fails startup. `pnpm test:no-bots` runs the suite that way.

## OpenAPI contract

[`openapi/agentry.yaml`](../openapi/agentry.yaml) is the machine-readable contract (OpenAPI 3.1): every route, request and response body, the error envelope, the bearer security scheme, and the SSE event stream with its `id:` and `Last-Event-ID` rules. `pnpm test` fails when a route and the spec disagree (with each feature set: operations tagged `Bots` or `Rooms` must be absent from the route table when `bots` is off) (`tests/openapi-drift.spec.ts`) or when a gateway response does not match its schema (`tests/openapi-contract.spec.ts`). Its paths carry the default `/v1` prefix.

Clients generate types from the file, for example:

```sh
npx openapi-typescript openapi/agentry.yaml -o src/api/agentry.d.ts
```

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/health` | Liveness check outside `/v1`. Returns `{ ok: true, service: "agents-api" }`. |
| `POST` | `/agents` | Save a new agent (`model` required). |
| `GET` | `/agents` | List saved agents. |
| `GET` | `/agents/{agent_id}` | Read one saved agent. |
| `POST` | `/agents/{agent_id}` | Update one saved agent. |
| `DELETE` | `/agents/{agent_id}` | Delete one saved agent. |
| `GET` | `/agents/tools` | List Host profile tools. `?session_id=` keeps only that session's `host_tools` mask; omit it for the full catalog. |
| `POST` | `/agents/environments/templates` | Save an environment template (`name` required). |
| `GET` | `/agents/environments/templates` | List environment templates. |
| `GET` | `/agents/environments/templates/{id}` | Read one template. |
| `POST` | `/agents/environments/templates/{id}` | Update one template's name or config. |
| `DELETE` | `/agents/environments/templates/{id}` | Delete one template. |
| `GET` | `/agents/environments/providers` | List sandbox providers, their capabilities, the default, and `available` / `reason` / `version` ([docs/sandbox.md](sandbox.md)). |
| `POST` | `/audio/transcriptions` | Speech to text in OpenAI's shape: a WAV (16 kHz, one channel, 16 bit) of at most 120 seconds. The recording is not stored. |
| `GET` `POST` | `/agents/voice` · `POST` `DELETE` `/agents/voice/setup` | Voice: its state, where speech becomes text (this machine or DeepSeek's paid cloud), and the download of the speech model (admins). |
| `GET` `POST` | `/agents/sandbox-services` · `/{id}` · `/{id}/check` · `/test` · `/agents/sandbox-default` | Sandbox services: list with state, add, change, remove, ask again, try before adding, and where new work runs. Changes are for admins ([docs/sandbox.md](sandbox.md)). |
| `GET` `POST` `PUT` | `/agents/storage` · `/clear` · `/auto-delete` | What the owner's chats use, clearing leftovers, deleting old chats ([Storage, logs and monitoring](operations.md)) |
| `GET` `PUT` `POST` `DELETE` | `/agents/monitoring/health` · `/logs` · `/tracing` · `/metrics` | For admins: health, log, traces, Prometheus |
| `POST` | `/agents/environments/{id}/start` · `/stop` · `/reset` | Agentry Sandbox lifecycle (`reset` takes `keep_workspace`); `local` answers 409 `environment_not_startable` ([docs/sandbox.md](sandbox.md#agentry-sandbox-sandbox-provider)). |
| `POST` | `/agents/environments` | Create an environment. The `local` provider makes the directory `<workspaces>/<owner>/<environment_id>/`; `template_id` and `provider` select a template and provider. `template_id` and `session_id` must name the caller's records. |
| `GET` | `/agents/environments` | List the caller's environments. |
| `GET` | `/agents/environments/{id}` | Read one environment; its status becomes `failed` when the directory is gone. |
| `DELETE` | `/agents/environments/{id}` | Remove the directory and delete the record. |
| `POST` | `/agents/environments/{id}/files` | Write one file (`path` plus `content` or `content_base64`). Paths that escape the workspace are rejected. |
| `GET` | `/agents/environments/{id}/files` | List regular files in the workspace. |
| `GET` | `/agents/environments/{id}/files/{path}` | Read one file. |
| `POST` | `/agents/sessions` | Create a session from an inline `agent` and/or a saved `agent_id`. `stream: true` returns SSE. |
| `GET` | `/agents/sessions` | List the caller's sessions, newest first (`limit`, `after`; `order` is ignored). |
| `GET` | `/agents/sessions/{session_id}` | Read one session. |
| `POST` | `/agents/sessions/{session_id}` | Update `model`, `reasoning.effort`, `service_tier`, or `metadata`. `model` and `reasoning.effort` retarget the running agent from its next model step; 409 `session_setting_not_live` when it cannot. |
| `DELETE` | `/agents/sessions/{session_id}` | Delete the session and any environments whose `session_id` is that session. |
| `POST` | `/agents/sessions/{session_id}/events` | Submit follow-up (optionally with `model` / `reasoning.effort`), cancel, tool-result, or approval-response input. |
| `GET` | `/agents/sessions/{session_id}/events` | SSE stream. `Last-Event-ID` replays newer events from the Session log, then continues live. |
| `GET` | `/agents/sessions/{session_id}/items` | List the parent session's saved items. Items that belong to a subagent are omitted. |
| `GET` | `/agents/sessions/{session_id}/turns` | List the parent session's turns. |
| `GET` | `/agents/sessions/{session_id}/turns/{turn_id}` | Read one parent turn. |
| `GET` | `/agents/sessions/{session_id}/artifacts` | List session artifacts from the workspace, or from S3 when that endpoint is configured. |
| `GET` | `/agents/sessions/{session_id}/artifacts/{path}` | Download one artifact. A path that escapes the workspace is rejected. |
| `GET` | `/agents/sessions/{session_id}/subagents` | List Host children whose session header `origin` is `subagent`. |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}` | Read one child. |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}/turns` | List that child's turns. |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}/turns/{turn_id}` | Read one child turn. |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}/items` | List that child's items. Each item is stamped with `subagent_id`. |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}/turns/{turn_id}/items` | List items for one child turn. |
