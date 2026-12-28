# Docs

Package-local reference and change notes for `@agentry/api`.

## Reference

| Page | Summary |
| --- | --- |
| [keys.md](keys.md) | The key you sign in with, and every other key: where it is, where to click to get it |
| [configuration.md](configuration.md) | Every field of the plugin, the ways to sign in, channels |
| [add-ons.md](add-ons.md) | Programs that bring chat tools and workflow steps, and how to write one |
| [operations.md](operations.md) | Storage and auto-delete, logs, health, tracing, Prometheus metrics |
| [routes.md](routes.md) | The main routes, optional features, the OpenAPI contract |
| [development.md](development.md) | Installing into a DeepSeek Harness profile, building, testing, the code |
| [2026-12-01-bot-mascot.md](changes/2026-12-01-bot-mascot.md) | Bot profile API fields for validated Agentry mascot body and face choices; no database migration |
| [2026-12-01-chat-sdk-channels.md](changes/2026-12-01-chat-sdk-channels.md) | Chat SDK first-party adapter gateway, owner-scoped pairing, API setup and Agentry Web Channels page |
| [2026-12-01-bots-are-agents.md](changes/2026-12-01-bots-are-agents.md) | Bots read and edit as agents, set themselves up, and can be created from nothing |
| [2026-12-08-model-providers.md](changes/2026-12-08-model-providers.md) | Model providers over the API: add OpenRouter, Anthropic or a custom endpoint, server-wide, admin only |
| [2026-12-01-bots-learn.md](changes/2026-12-01-bots-learn.md) | Every bot learns and remembers; the bot social prompt is retired |
| [2026-11-30-bot-sandbox.md](changes/2026-11-30-bot-sandbox.md) | A sandbox per bot; a session that cannot start no longer leaves the chat busy |
| [2026-11-30-room-sessions-hidden.md](changes/2026-11-30-room-sessions-hidden.md) | Bot room sessions are left out of the plain session list |
| [2026-11-29-self-learning.md](changes/2026-11-29-self-learning.md) | Native self-learning plugin: install/remove, env vars, filesystem layout with hashed principals, pending drafts only, rollback and the native DSH gate |
| [2026-11-29-claude-code-helper.md](changes/2026-11-29-claude-code-helper.md) | Claude Code as a helper in sandbox chats: per-owner sign-in (sealed token), CLI install, per-run env, a synthetic subagent record, per-agent choice |
| [2026-11-26-turn-changes.md](changes/2026-11-26-turn-changes.md) | Changed files per turn with diffs (`/changes`, `/turns/{id}/changes[/{index}]`): DSH recorder for local chats, a shadow git repository inside the sandbox for sandbox chats; memory only |
| [2026-11-26-office-render.md](changes/2026-11-26-office-render.md) | `GET /agents/sessions/{id}/renders/pdf/{path}`: Office files converted to PDF by DSH's `officeKit` in the API process |
| [http-api.md](http-api.md) | Agents API routes, create/stream input, function-tool and approval wire contracts, live model and effort changes, scheduled tasks, slash commands |

## Changes

| Note | Summary |
| --- | --- |
| [2026-12-15-canvas-publish.md](changes/2026-12-15-canvas-publish.md) | `POST /agents/sessions/{id}/apps/{app_id}/publish`: publish the canvas page directly |
| [2026-12-15-session-apps.md](changes/2026-12-15-session-apps.md) | `GET /agents/sessions/{id}/apps`: the latest version of each `show_app` app of a chat |
| [2026-12-15-sheets-canvas.md](changes/2026-12-15-sheets-canvas.md) | `kind: sheet` (JSON workbook), the `edit_cells` tool, sheets are not publishable |
| [2026-12-15-sheets-charts.md](changes/2026-12-15-sheets-charts.md) | `charts` per sheet in the JSON workbook; `edit_cells` takes `charts` |
| [2026-12-15-docs-canvas.md](changes/2026-12-15-docs-canvas.md) | `kind: doc`, the `edit_app` tool, `POST /agents/sessions/{id}/apps` (apps made by hand) |
| [2026-12-15-app-edits.md](changes/2026-12-15-app-edits.md) | `PUT /agents/sessions/{id}/apps/{app_id}`: hand edits of an app, `read_app`, the `show_app` guard |
| [2026-12-15-tool-call-stream.md](changes/2026-12-15-tool-call-stream.md) | `show_app` gains `kind`, and its arguments are streamed live as `agent.session.tool_call.delta` |
| [2026-11-28-ask-agentry.md](changes/2026-11-28-ask-agentry.md) | Ask Agentry: the Agentry tools (projects, Library, environments) with approvals, the built-in Library served by the API, the built-in `agentry` setup agent |
| [2026-11-28-session-start-speed.md](changes/2026-11-28-session-start-speed.md) | Parallel MCP mounts, opt-in per-server timing, measurement recipe, and deferred caching / prompt-prefix work |
| [2026-11-28-agent-library.md](changes/2026-11-28-agent-library.md) | Agent Library sources: per-owner GitHub folder or gist sources, cached listings through the import fetch, library hints in the import parser |
| [2026-11-28-agent-import.md](changes/2026-11-28-agent-import.md) | Agent import: drafts from Claude Code / ECC agent files and Agentry JSON, by GitHub or gist link or pasted text |
| [2026-11-28-owner-connectors.md](changes/2026-11-28-owner-connectors.md) | Owner connector keys: sealed per-owner Composio keys, key and connections routes, mount-time Composio tool on every session |
| [2026-11-28-port-preview.md](changes/2026-11-28-port-preview.md) | Sandbox port preview: listening ports and an owner-scoped pass-through to a port inside a sandbox |
| [2026-11-28-snapshots.md](changes/2026-11-28-snapshots.md) | Sandbox snapshots: save, list, poll, restore, delete, create from a snapshot, `snapshot_levels` on providers, `delete_snapshots` on environment delete |
| [2026-11-27-environment-create-background.md](changes/2026-11-27-environment-create-background.md) | `POST /agents/environments` on the sandbox provider answers `pending` at once and sets up in the background; timed-out creates adopt the sandbox; delete during setup; interrupted setups fail |
| [2026-11-28-project-folders.md](changes/2026-11-28-project-folders.md) | Project folders: `directory` on sandbox session environments and Project defaults, `directory_unavailable` |
| [2026-11-27-session-jobs.md](changes/2026-11-27-session-jobs.md) | Session background jobs: `/sessions/{id}/jobs`, `/jobs/{job_id}`, `/jobs/{job_id}/kill`, ephemeral `agent.session.job.*` stream events |
| [2026-11-27-projects.md](changes/2026-11-27-projects.md) | Owner-scoped Project CRUD, archive/unarchive, and the 409 `project_has_sessions` delete guard |
| [2026-11-27-browser-recording.md](changes/2026-11-27-browser-recording.md) | Browser recording tools: `browser_recording_start`/`stop`, VP8 WebM from the relay's frames through the image's ffmpeg, cursor sidecar, auto-stop at turn end and limits |
| [2026-11-27-browser-takeover.md](changes/2026-11-27-browser-takeover.md) | Browser take-over: `/sessions/{id}/browser/control` and `/browser/input`, input through the relay, agent's browser tools wait during control, 10 fps default |
| [2026-11-27-browser-live.md](changes/2026-11-27-browser-live.md) | Live browser view: `/sessions/{id}/browser/live` SSE frames from a CDP screencast relay inside the sandbox, idle reasons |
| [2026-11-26-browser.md](changes/2026-11-26-browser.md) | Web browser for agents: `browser` agent field, Playwright MCP inside the sandbox through the envd stdio bridge, no host browser |
| [2026-11-26-durable-subagents.md](changes/2026-11-26-durable-subagents.md) | Subagent list, turns, items and images rebuilt from the child Session logs after a restart; `model` on the subagent resource; subagent approvals on the parent session with `subagent_id` |
| [2026-11-26-owner-scoped-schedule-tools.md](changes/2026-11-26-owner-scoped-schedule-tools.md) | In-chat `schedule_*` tools shadowed per session with owner-scoped copies; other owners' and ownerless tasks look like unknown ids |
| [2026-11-26-tool-images.md](changes/2026-11-26-tool-images.md) | Images from tool results: `images` on `function_call_output` items, `timg_` file ids served by the files content route |
| [2026-11-26-session-metadata-merge.md](changes/2026-11-26-session-metadata-merge.md) | `metadata_merge` on session update (atomic, `null` deletes a key) and `metadata[key]=value` list filter |
| [2026-11-26-stream-items.md](changes/2026-11-26-stream-items.md) | The session stream carries the full item log (`<n>.<sub>` item frame ids), live-only `subagent.*` events, attachment file ids on streamed user messages, and assistant text without the reasoning prefix |
| [2026-11-27-composio-relay.md](changes/2026-11-27-composio-relay.md) | Local MCP relay in front of Composio: instant `initialize`, cached `tools/list`, one shared upstream session; `AGENTRY_COMPOSIO_RELAY=off` |
| [2026-11-27-fast-session-create.md](changes/2026-11-27-fast-session-create.md) | Session create answers before the agent (and its MCP connections) is set up; queued first message, waiting requests, `failed` + 409 `session_setup_failed` on a setup failure |
| [2026-11-23-agentry-general-agent.md](changes/2026-11-23-agentry-general-agent.md) | Agentry identity preset, per-agent skills and installs, command allow-list, Composio grants and connect requests |
| [2026-11-10-redact-mcp-secrets.md](changes/2026-11-10-redact-mcp-secrets.md) | MCP `headers` and `env` values returned masked as `***` by every session and saved-agent response and SSE event; storage and recovery keep real values |
| [2026-11-10-attachments.md](changes/2026-11-10-attachments.md) | Chat file attachments: `/agents/files` upload, content, and delete; `input_image` / `input_file` parts; workspace `uploads/` copy; item parts; TTL sweeper; `FileStore` seam |
| [2026-11-10-slash-commands.md](changes/2026-11-10-slash-commands.md) | `GET /agents/commands` catalog, `POST /agents/sessions/{id}/commands/{name}` with a 409 `session_busy` gate, and the `slash_command` item projected from `command/run` and `command/done` |
| [2026-11-09-scheduled-tasks.md](changes/2026-11-09-scheduled-tasks.md) | Owner-scoped `/agents/schedules` routes over the Host schedule service; ownership derived from the target session; deliveries resume Agentry sessions; scheduled prompts in the chat history; `this_session` prompt guidance |
| [2026-11-09-openapi-contract.md](changes/2026-11-09-openapi-contract.md) | OpenAPI 3.1 contract with full schemas, `routeTable()`, and the drift and schema-validation tests |
| [2026-11-09-approvals.md](changes/2026-11-09-approvals.md) | Approvals and user questions as `approval` required actions with `approval_response` input; live `model` / `reasoning.effort` updates; create passes the effort |
| [2026-11-08-durable-history.md](changes/2026-11-08-durable-history.md) | Items, turns, and SSE replay derived from the Session log; restart recovery; `sessions.body` (migration 0002); status written to the index |
| [2026-11-08-api-keys-mode.md](changes/2026-11-08-api-keys-mode.md) | `apiKeys` auth mode with hashed named keys and `pnpm keys:create`; `workspaces` required; session update writes the store first |
| [2026-11-08-postgres-store.md](changes/2026-11-08-postgres-store.md) | Agents, templates, environments, and the session index in Postgres with forward-only migrations; owner-scoped routes; local `EnvironmentProvider`; Codebox config rejected |
| [2026-12-06-tool-groups-presets.md](changes/2026-12-06-tool-groups-presets.md) | Tool groups, Agentry presets, fixed tool order, Composio trim |
| [2026-11-08-keycloak-auth.md](changes/2026-11-08-keycloak-auth.md) | `apiKey` replaced by an `auth` block: Keycloak JWT verification in production, a fixed dev key in development |
| 2026-09-23, sandbox rejected | `environment.type: "sandbox"` is an error; the default environment is a local directory |
| [2026-09-18-agents-api-parked-function-tools.md](changes/2026-09-18-agents-api-parked-function-tools.md) | Parked wire function tools (design note carried over from the DSH checkout) |
| [2026-12-22-runs-on.md](changes/2026-12-22-runs-on.md) | `runs_on`: agents, bots and chats on an agent outside Agentry, the owner's default, and two resume fixes |
| [2026-12-19-local-edition-stage1.md](changes/2026-12-19-local-edition-stage1.md) | Local edition Stage 1: `database.file` (SQLite), channel state on SQLite, Telegram polling, local profile and key |
| [2026-12-21-dsh-computer-use.md](changes/2026-12-21-dsh-computer-use.md) | This computer's screen on DSH's computer use, with Agentry's switch, approvals and Stop in front |
| [2026-12-20-local-edition-stage3.md](changes/2026-12-20-local-edition-stage3.md) | Local edition Stage 3: This computer (`host` provider, refused folders, terminals, browser, coding tools on the person's own login) |
| [2026-12-15-project-sandbox-skills.md](changes/2026-12-15-project-sandbox-skills.md) | Project skills (scope `project`) and a sandbox's own skills (`.agents/skills`) used by chats in it |
| [2026-12-14-workflows.md](changes/2026-12-14-workflows.md) | Workflows: saved graphs with revisions and versions |
| [2026-12-12-unified-delegation.md](changes/2026-12-12-unified-delegation.md) | One `delegate` tool, Claude Code and Codex as coding tools, bots that don't block, coding cards, shared bot computer |
| [2026-12-12-coding-usage-skills.md](changes/2026-12-12-coding-usage-skills.md) | Usage and plan windows of coding runs, the extra subagent fields, and the agent's skills for coding tools |
| [2026-12-28-undo-files.md](changes/2026-12-28-undo-files.md) | Putting back the files an answer changed, and bringing them again; the recorder now covers chats on this machine |
| [2026-12-28-rewind.md](changes/2026-12-28-rewind.md) | Editing or retrying a message takes back what came after it, from the agent's memory and, if wanted, the files |
| [2026-12-28-notification-buttons.md](changes/2026-12-28-notification-buttons.md) | Buttons in a browser's notification, and the route that presses them |
