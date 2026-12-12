# Agentry and connected apps (2026-11-29)

Plan: `agentry-web/docs/superpowers/plans/2026-11-29-agentry-apps.md`. The built-in `agentry` assistant can now set up agents that use connected apps (Composio): see what is connected, ask the user to connect an app and carry on by itself, look up an app's actions, give the new agent the app, and save slim wrapper tools.

## Agentry's app tools (`src/mount-agentry-apps.ts`, built-in agent only)

| Tool | Asks first | What it does |
|---|---|---|
| `apps_list` | no | The owner's connected apps with active accounts (id, alias, email). `apps` limits the check to some slugs; otherwise every app of Composio's public catalog (`connectors/composio-catalog.ts`, cached a day, short fallback list). No stored key: a plain answer pointing to Settings > Connectors. |
| `apps_tools_search` | no | `COMPOSIO_SEARCH_TOOLS` for `<query> (<app>)`, trimmed to that app's actions (at most 8): slug, one-sentence description, `write`, required and listed inputs, and whether the app is connected. Schemas the search did not include come from `COMPOSIO_GET_TOOL_SCHEMAS`. |
| `apps_connect` | no | Already connected: says so. Otherwise `COMPOSIO_MANAGE_CONNECTIONS` (add) and the link comes back in the output with the app name, so the item carries `connect_request` and the web shows a Connect button. It starts a watcher. |
| `app_tool_create` | yes | Saves a wrapper (below). |
| `app_tool_list` | no | The owner's wrappers. |
| `app_tool_delete` | yes | Removes one by name. |

Deviation from the plan: the assistant calls Composio's meta tools **directly from the API** with the owner's key (`src/connectors/composio-call.ts`, the same JSON-RPC calls `connectors/composio-status.ts` makes), instead of mounting the Composio MCP tool on its session and hiding its execute tools. Nothing app-executing is ever in its tool list, it starts without a Composio connection, and the nested-call masking the plan described is not needed. `apps: {}` stays on the built-in resource.

## Connection watcher (`src/app-connect-watcher.ts`)

One per (chat, app), memory only. Every 3 s it reads the owner's connection (`listInventory`); when an account is active it posts one message ("gmail is now connected (<alias>). Continue the setup.") as the next user input through the same path as `POST /sessions/{id}/events` (`ensureLive`, then `triggerTurn`: a turn starts when the chat is idle, the message steers a running one). Gives up after 10 minutes, stops when the chat is deleted (`stopLiveAgent`) or the message cannot be delivered. An API restart drops it; the user can then say they are done. No per-turn "connected apps" prompt section (it would break the prompt cache).

## Granting apps to new agents

The assistant has no apps of its own, so `agent_create`/`agent_update` and `library_add` get `callerGrants: null` for built-in agents (any app can be granted; each create asks first). Other agents keep the clamp to their own grants. The approval card for `agent_create`/`agent_update` now shows the apps (`(apps: gmail, slack)`). The assistant's instructions say to always pass `apps`.

## Stored wrapper tools (`src/app-tools.ts`)

- Table `app_tools` (`0008-app-tools.sql`, JSON body like `library_sources`), `Store.appTools`. At most 30 per owner.
- A record: `name` (`<app>_<action>`, lowercase, unique per owner, not a built-in tool name, not one of the Gmail and Calendar tools), `app`, `slug`, `description`, `write`, `spec`.
- `spec`: `inputs` (simple types `string`, `integer`, `number`, `boolean`, `string_list`, optional `enum`; at most 12), `required`, `defaults` (used when the model leaves an input out), `fixed` (Composio arguments always sent, applied last), `limits` (numeric clamp), `map` (input name to Composio argument name). The whole spec is capped at 8 KB.
- `app_tool_create` reads the real schema of the slug from Composio first: unknown slug refused, every argument the tool would send must exist in the schema, and every required argument must be covered by an input, a default or a fixed value.
- Mounting: sessions whose agent has the owner's Composio connection get the owner's wrappers for the apps the agent's grants allow (`mountComposioAppTools` `stored`), read once per session start. The built-in assistant gets none. Each run is a nested `COMPOSIO_MULTI_EXECUTE_TOOL` call (grants check, `OUT_MAX` trim, the same approval rule as the Gmail tools). A wrapper with `write: true` on a slug the configured approval rule would not ask for asks before each run itself; `write` defaults to the slug's verbs.
- No HTTP route or web UI yet.

## Tests

`tests/app-tools.spec.ts`: spec validation and argument building, mount rule (grants), write ask, the assistant's tools and `apps` kept on create, the watcher (fires once, times out, stops).
