# Agents API HTTP routes

Route and wire detail for `@agentry/api`. Install and profile composition live in the [package README](../README.md).

## Official routes

Requests should send `OpenAI-Beta: agents=v1`. Paths below are relative to the configured `prefix` (default `/v1`).

| Method | Path | Role |
|---|---|---|
| `POST` `GET` | `/agents` | Create or list saved agents |
| `GET` | `/agents/tools` | List Host profile tools. `?session_id=` keeps only that session's `host_tools` mask; omit it for the full catalog |
| `GET` | `/agents/skills` | List skills (`name`, `description`, `source`), sorted by name; optional `session_id` query. See [Skill catalog](#skill-catalog) |
| `GET` | `/agents/commands` | List Host slash commands (`name`, `description`, `input_hint`, `accepts_attachments`), sorted by name; optional `session_id` query. See [Slash commands](#slash-commands) |
| `POST` | `/agents/projects/{id}` | Change a project. `instructions` (at most 20,000 characters, null clears) is told to every chat in it and counts from the next message; it comes after the agent's own instructions and wins where they differ |
| `GET` | `/agents/projects/{id}/files` | The project's files: `name`, `bytes`, `modified_at` |
| `POST` | `/agents/projects/{id}/files` | Add one: `file_id` (an upload, used up by it) or `session_id` and `path` (a file of a chat); `name` renames it. A taken name answers 409 `file_exists` unless `replace` is true. At most 25 MB each, 200 files, 500 MB together (409 `project_full`) |
| `GET` `DELETE` | `/agents/projects/{id}/files/{name}` | Read or delete one |
| `GET` | `/agents/search?q=&limit=&steps=` | Your chats with these words or parts of words: titles first, then messages; `"several words"` must stand together. `steps=true` also looks in what the agent did (its tool calls: commands, files, addresses). Each `search.result` has `session_id`, `title`, `in` (`title`, `user`, `assistant` or `step`), `snippet`, `at`, `bot_id`, `room_id`, `project_id`. At most 50; the first search after an update can take some seconds, the index is made then |
| `GET` `PUT` | `/agents/notifications` | What Agentry tells you about (`kinds`), `quiet_hours`, the paired chats (`destinations`), the browsers (`devices`) and `push_key`. `POST …/test` sends a test |
| `POST` | `/agents/notifications/devices` | Show notifications in this browser: `{ endpoint, keys: { p256dh, auth }, name }` of a Web Push subscription made with `push_key`. `DELETE …/devices/{id}` takes it away; `id` is the first 24 hex digits of the endpoint's SHA-256 |
| `POST` | `/agents/sessions/{id}/commands/{name}` | Run one Host slash command in a session and answer its outcome. See [Slash commands](#slash-commands) |
| `POST` `GET` | `/agents/environments/templates` | Create or list environment templates |
| `GET` `POST` `DELETE` | `/agents/environments/templates/{id}` | Retrieve, update, or delete one template |
| `GET` | `/agents/environments/runtimes` | Extension. The bundled Node, Python and pnpm versions and Python packages shared by every agent, or `available: false` |
| `GET` | `/agents/environments/providers` | Extension. List sandbox providers with their capabilities and the default; the sandbox row has `snapshot_levels` (also per place) |
| `POST` `GET` | `/agents/environments` | Create or list environments (`agent.environment`). The default `local` provider makes a directory `<workspaces>/<owner>/<environment_id>/`; `template_id` or `provider` selects another; `snapshot_id` (sandbox) starts from a snapshot. On the `sandbox` provider the create answers 201 at once with `status: pending` (`sandbox.state: provisioning`) and finishes in the background; poll the environment until `connected` or `failed`. While `sandbox.state` is `provisioning`, `sandbox.progress` (`stage`, `updated_at`; for `running_setup` also `step`, `steps`, `detail`) says where the setup is; a record whose sandbox does not exist yet reports `starting`. See [sandbox.md](sandbox.md) |
| `GET` `POST` `DELETE` | `/agents/environments/{id}` | Retrieve (status `failed` when the directory is gone), rename (`POST {"name"}`, extension; empty clears it), or delete one environment and its directory (snapshots are kept; `?delete_snapshots=true` deletes them too) |
| `POST` `GET` | `/agents/environments/{id}/snapshots` | Extension. Save a snapshot of a sandbox environment (`{name?, level?: workspace\|disk\|memory, stop_first?}`, 202 `saving`) or list the environment's snapshots, newest first. Poll `GET /agents/environments/snapshots/{id}` until `ready` or `failed`. See [changes/2026-11-28-snapshots.md](changes/2026-11-28-snapshots.md) |
| `GET` | `/agents/environments/snapshots` | Extension. Every snapshot of the owner, including those whose environment was deleted (`environment_id: null`) |
| `GET` `DELETE` | `/agents/environments/snapshots/{id}` | Extension. Retrieve (poll) or delete one snapshot |
| `GET` | `/agents/environments/snapshots/{id}/content` | Extension. Download a files-only (workspace) snapshot as `.tar.gz`, streamed (400 for disk or memory snapshots, 409 while saving) |
| `POST` | `/agents/environments/snapshots/import?name=` | Extension. Upload a `.tar.gz` (or `.tar`) as a new files-only snapshot, streamed; 201 with `environment_id: null`; 400 unsafe or invalid archive, 413 too large |
| `POST` | `/agents/environments/{id}/restore` | Extension. `{snapshot_id}`: put a snapshot back (workspace files in place; disk and memory rebuild the sandbox). Answers the environment |
| `POST` `GET` | `/agents/environments/{id}/files` | Write or list files in the environment workspace |
| `GET` | `/agents/environments/{id}/files/{path}` | Read one environment file |
| `GET` | `/agents/environments/{id}/folders` | Sub-folders of one workspace folder (`path`, relative; empty = root) for a folder picker; 404 when the folder is missing |
| `POST` | `/agents/files` | Upload one file (`multipart/form-data`, part `file`). See [File attachments](#file-attachments) |
| `GET` | `/agents/files` | List the caller's uploaded files, newest first (`limit`, `after`, `status`) |
| `GET` | `/agents/files/{file_id}/content` | Download a staged or attached file of the caller |
| `DELETE` | `/agents/files/{file_id}` | Remove a staged file that was never sent |
| `POST` `GET` | `/agents/schedules` | Create or list scheduled tasks. See [Scheduled tasks](#scheduled-tasks) |
| `GET` `POST` `DELETE` | `/agents/schedules/{schedule_id}` | Retrieve, update, or delete a scheduled task |
| `POST` | `/agents/schedules/{schedule_id}/pause` `/resume` `/run` | Pause, resume, or run a task now |
| `GET` | `/agents/schedules/{schedule_id}/runs` | List a task's deliveries, newest first |
| `GET` `POST` `DELETE` | `/agents/{agent_id}` | Retrieve, update, or delete a saved agent |
| `POST` `GET` | `/agents/sessions` | Create or list sessions (`agent` object and/or `agent_id`). The list is newest first; `order` is ignored |
| `GET` `POST` `DELETE` | `/agents/sessions/{session_id}` | Retrieve, update (`model` / `reasoning.effort` / `service_tier` / `metadata`), or delete |
| `POST` `GET` | `/agents/sessions/{session_id}/events` | Submit input events; `GET` is the SSE stream (`?stream=true`) |
| `GET` | `/agents/sessions/{session_id}/items` | List saved items (`order=asc` by default) |
| `GET` | `/agents/sessions/{session_id}/turns` | List turns |
| `GET` | `/agents/sessions/{session_id}/turns/{turn_id}` | Retrieve one turn |
| `GET` | `/agents/sessions/{session_id}/artifacts` | List session artifacts from the workspace, or from S3 when that endpoint is configured |
| `GET` | `/agents/sessions/{session_id}/artifacts/{path}` | Download one artifact. Paths that escape the workspace are rejected |
| `GET` | `/agents/sessions/{session_id}/subagents` | List Host children whose header `origin` is `subagent` (rebuilt from their Session logs, so they survive a restart; `model` is the model of the child's latest request) |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}` | Retrieve one child |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}/turns` | List that child's turns |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}/turns/{turn_id}` | Retrieve one child turn |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}/items` | List that child's items |
| `GET` | `/agents/sessions/{session_id}/subagents/{subagent_id}/turns/{turn_id}/items` | List items for one child turn |
| `GET` | `/agents/sessions/{session_id}/jobs` | List the session's own background jobs (DSH `ctx.jobs`: `run_in_background` shell commands, running foreground commands, workflows), oldest first, each with the newest 16 KiB of output. Reading never moves the agent's `job_output` cursor. Memory only: empty after a restart |
| `GET` | `/agents/sessions/{session_id}/jobs/{job_id}` | One job with the newest 64 KiB of output |
| `POST` | `/agents/sessions/{session_id}/jobs/{job_id}/kill` | Stop a job (optional `{"reason"}`, default "stopped by the user"); answers `{outcome: "cancellation_requested" | "already_finished", job}`. The agent is told the job ended |

## Authentication errors

Every route under the prefix needs `Authorization: Bearer <token>`. The token is a Keycloak access token (`production`), an Agentry API key `agk_…` (`apiKeys`; hashes in config, see [Keys and tokens](keys.md)), or the development key (`development`). A missing or invalid credential returns 401 with error code `unauthenticated` and `WWW-Authenticate: Bearer`. A principal holding neither `agentry-user` nor `agentry-admin` returns 403 with error code `forbidden`. `/health` is unauthenticated.

## Owner scoping and store errors

Agents, templates, environments, and sessions belong to the authenticated owner. Every read, update, delete, and list sees only the caller's records; another owner's id answers 404 `resource_not_found`, as an unknown id does. A `template_id` or `session_id` of another owner on `POST /agents/environments` answers 400.

While the Postgres store is opening, after it failed to start, or when a database call fails, routes answer 503:

```json
{ "error": { "type": "server_error", "message": "agents store unavailable: …", "code": "store_unavailable" } }
```

## Session create and follow-up

`POST /agents/sessions` accepts `input` as a string or `input_text` messages and `stream: true` for SSE on the create response. Follow-ups use `agent.session.input.message`. Steering vs a new turn follows Host idle vs in-progress. Cancel uses `agent.session.input.cancel`.

### Changing model and reasoning effort

`POST /agents/sessions/{id}` and `agent.session.input.message` change the live agent. The change applies from the next model step; a step already streaming finishes with the old route. These wire fields work live:

| Where | Fields |
| --- | --- |
| `POST /agents/sessions/{id}` | `agent.model`, `agent.reasoning.effort` |
| `agent.session.input.message` | optional `model`, optional `reasoning.effort`, applied before the message is queued |

`agent.session.input.message` accepts the same two fields as top-level keys next to `input`:

```json
{ "type": "agent.session.input.message", "input": "…", "model": "deepseek-reasoner", "reasoning": { "effort": "high" } }
```

The agent always receives a complete selection built from the stored session settings plus the change: an effort alone keeps the session's model, a model alone keeps the session's stored effort. `service_tier` and `metadata` are stored without touching the agent. A model that no configured provider offers is refused the same way (409 `session_setting_not_live`). `reasoning: { effort: null }` clears the stored effort back to the agent's default. `metadata` replaces the whole map; `metadata_merge` (Agentry) sets or deletes single keys (`null` deletes) atomically. `GET /agents/sessions?metadata[key]=value` filters the list before paging. A change is validated against the provider before anything is stored. If the model or effort is unsupported, the session is not running and cannot be resumed, or the agent rejects the selection, the answer is 409 `session_setting_not_live` and nothing changes (for a message, nothing is queued). `reasoning.effort` on session create is passed to the agent as well; an unsupported effort answers 400.

## Models of an agent (`POST /agents/coding-tools/{tool}/models`)

`{tool}` is `claude-code`, `codex`, `opencode` or `gemini`; the body is `{}`, and `?refresh=1` asks again. Agentry starts the agent once without a prompt and reads its list:

```json
{ "ok": true, "models_state": "confirmed", "default_model": "Opus", "models": [{ "id": "opus", "label": "Opus" }] }
```

It uses the program and sign-in a run would use: this computer's, or on a server the CLI there with the owner's stored sign-in in a folder that is removed after. `default_model` is what runs when no model is chosen, in words. A failed look answers `ok: false` with `error` and `models_state` (`signedOut`, `timedOut`, `failed`) and is not kept; Codex still returns its built-in list when it is signed out. A list that was read also appears on the agent's entry in `GET /agents/harnesses` (`models`, `models_state`, `default_model`).

## Commands of an agent (`GET /agents/coding-tools/{tool}/commands`)

`data` is a list of `{ name, description, input_hint?, source }`. `source` is `builtin` for the program's own commands and `user` for the person's own skills and commands, which only an agent on their computer has. Send one as a message that begins with `/name`. The list is empty for an agent that names none.

## Claude Code as the brain of a chat (`agent.brain`)

`{ "agent": { "brain": { "tool": "claude-code", "model": null } } }` on `POST /agents/sessions`. With the plugin `dsh-cli-agents` in the profile, and a sandbox or a server that can lock the agent in (below), the session reads back `brain.in_chat: true`: send messages as `input` events, like in any chat. Its tool calls are normal items; an item of a helper that it started has `parent_call_id`. Without `in_chat`, its runs go through `POST /agents/sessions/{id}/delegations` with `brain: true`.

Bots work the same way: set `brain` on the bot, and its chats take it with the next message. The tool says `in_chat: true` in `GET /agents/coding-tools` when it can do this. The instructions of the agent or bot go along with every message, so a change counts at once.

Change it midway with `POST /agents/sessions/{id}` and `{ "agent": { "brain": ... } }`; null is Agentry's own loop. What was said stays known to the next brain. 400 `model_switch_unsupported`: that agent cannot answer in this chat.

Where it works:

- **The chat has a sandbox:** in it. Claude Code is downloaded once for the machine and shared by its sandboxes (sandbox service of 2026-12-27 or newer), else installed in the sandbox at the first message.
- **No sandbox:** in a locked room on the server, one for each chat. It keeps all its own tools and is not asked about each step, but it sees only system programs (read-only), the chat's folder, its own home and its own `/tmp` (all three stay until the chat is deleted); not the server's files, environment or processes, nor other chats. Its network is the server's, as for a chat's own shell: services on the server that need no password are in its reach. `GET /agents/coding-tools` says `without_sandbox: true` when this server can do it.

The room needs Linux with bubblewrap (`bwrap`) that may make user namespaces; `docker/README.md` says what that takes in Docker. Elsewhere such a chat needs a sandbox. The desktop app does not use rooms: there Claude Code works in the folder the person chose, and asks.

Claude Code (about 400 MB) is on the server only after an admin installed it: `POST /agents/coding-tools/claude-code/install` answers at once, `server_program.state` of the tool goes from `installing` to `installed` (or back to `absent`, with `error`), and `DELETE` removes it. The newest version is taken. `server_program.version` is the installed one and `latest` a newer one when there is one (the npm registry is asked once an hour): the same `POST` updates it (`updating: true` meanwhile; runs go on with the installed one). `AGENTRY_CLAUDE_CODE_VERSION` fixes the version, and then no update is offered. It is kept in `.brains` under the workspaces folder; a new release of the API that needs a newer one brings it there by itself. A chat's room is removed with the chat.

A person signs in with their Claude plan, or gives an Anthropic API key: `POST /agents/coding-tools/claude-code/key` with `{ "name": "ANTHROPIC_API_KEY", "key": "..." }`; the tool then has `has_key: true`. The last one given counts. At most `AGENTRY_BRAINS_AT_ONCE` (default 4) answer on the server at the same time; the next one waits its turn.

## Agents that run outside Agentry (`runs_on`)

A DSH plugin can offer whole agents as the models of a provider (`selfContainedProviders` in the plugin config names those providers; the shipped profiles name `dock`). With such a plugin loaded, `GET /agents/harnesses` lists them after the others:

```json
{ "id": "dock/chat", "name": "Chat", "kind": "agent", "self_contained": true, "description": "Talks", "available": true,
  "where": ["desktop", "sandbox"], "models": [{ "id": "fast", "label": "fast" }], "models_state": "confirmed" }
```

`framework` (`langgraph`, `crewai`) and `default_model` are there when the plugin says so. `available: false` comes with `reason`. `runs_on` takes the `id`, on a saved agent (`POST /agents`, `POST /agents/{id}`), a bot (`POST /bots`, `POST /bots/{id}/update`) and a chat's `agent`:

```json
{ "agent": { "runs_on": "dock/chat", "model": "fast" }, "input": "Hello" }
```

`model` is then that agent's own model; leave it out or send null for its default, which reads back as null. `runs_on: null` is Agentry's own loop on purpose; absent is "not chosen". On an update, `"default"` removes the choice. The owner's default (`default_brain` of `POST /agents/coding-tools`) takes `{ "runs_on": "dock/chat", "model": null }` too: chats and bots that chose nothing follow it; saved agents, Kanban cards and workflow steps do not, and existing chats stay where they are.

Agentry's instructions, tools, apps, skills, memory and reasoning effort do not reach these agents, and no other model ever answers for them.

| Answer | When |
| --- | --- |
| 400 `runs_on_not_found` | no such agent, or its provider is not there (also a message to a chat that runs on it) |
| 400 `runs_on_model_not_found` | the agent does not offer the model |
| 400 `runs_on_conflict` | `runs_on` beside `brain` |
| 400 `model_switch_unsupported` | moving an existing chat to or from an outside agent |
| 400 `model_takes_no_files` | files or images in a message |
| 400 `runs_on_unsupported` | a Kanban card or workflow step for one |

An agent that is listed but not `available` can be chosen; its turn fails with the reason.

### What such an agent is made of

`GET /agents/external/{provider}/{agent_id}/inside` (`dock/chat` is `/agents/external/dock/chat/inside`) returns its graph or crew for a client that draws it:

```json
{ "object": "agent.external.inside", "id": "dock/chat", "ok": true, "entry": "graph:builder", "packages": ["langgraph==1.2.0"],
  "env": [{ "name": "CHAT_KEY", "set": true }], "warnings": [],
  "graph": { "nodes": [{ "id": "__start__", "kind": "start" }, { "id": "answer", "kind": "function", "file": "graph.py", "line": 12, "source": "def answer(state): …" }],
             "edges": [{ "from": "__start__", "to": "answer", "conditional": false, "label": "" }] },
  "page": { "url": "http://127.0.0.1:8790/#/a/chat", "local": true } }
```

- A node of kind `graph` holds its own `graph`. A crew has `crew` instead: `process`, `members` (role, goal, backstory, model, tools) and `tasks` (their `agent` is an index in `members`).
- `ok: false` is an agent that does not load: `problem` says why, `where` in which file.
- `page` is where a person changes the agent. With `local: true` only a browser on the agents' own computer can open it.
- `env` has names, never values. Texts are the author's own: treat them as untrusted. Long texts and very large graphs are cut, with `truncated: true`.
- `?refresh=1` looks again. 503 `outside_unavailable` has the reason there is no answer now (the service is down, the first look is still installing packages); 404 `inside_unsupported` means the provider's plugin cannot show agents.

For plugin authors: provide a DSH service named `outside-agents:<provider id>` with `describe(id, { signal, refresh })` and optionally `list()`; the types are in `src/outside-inside.ts`.

## Approvals and user questions

A sandbox escalation, a tool that needs approval, or an `ask_user_question` call parks the turn. The session status becomes `requires_action` and `required_actions` gains an `approval` entry next to any parked function calls:

```json
{
  "type": "approval",
  "id": "5b1f…",
  "kind": "tool_approval",
  "prompt": "Approve bash",
  "options": ["approve", "deny"],
  "tool_name": "bash",
  "call_id": "call_1"
}
```

- `kind` is `sandbox_escalation` (the request widens the sandbox mode), `tool_approval` (any other approval), or `user_question`.
- `tool_name` and `call_id` are present for approvals when the Host knows them. For `user_question`, `options` holds the option labels when exactly one question was asked; `questions` carries the full question items (`id`, `question`, `options`, `multiSelect`, `intent`, …) for several questions.
- For approvals `id` is the id the Host logs in `approval/asked`, so it is stable across SSE replay. For questions it is the tool `call_id` or a generated `appr_…` id.
- `agent.session.requires_action` is sent as an ephemeral event (no `id:`, not replayed) when an approval appears. Pending approvals are not in the Session log, so a connection with `Last-Event-ID` receives, after the replayed and buffered frames, one ephemeral `agent.session.requires_action` snapshot carrying `required_actions` when the session is `requires_action` or has a pending approval; it goes to that connection only, and nothing extra is sent otherwise. A connection without `Last-Event-ID` gets the usual status snapshot. When the last pending action clears, an ephemeral `agent.session.in_progress` follows.

Answer with `POST /agents/sessions/{id}/events`:

```json
{ "type": "agent.session.input.approval_response", "id": "5b1f…", "decision": "approve" }
```

| Request | `decision` | Result |
| --- | --- | --- |
| approval | `approve` | allowed once |
| approval | `deny` | rejected |
| question | `answer` with `payload` | the answer; `{ "selected": ["A"], "custom": "…" }` for one question, `{ "answers": [{ "id", "selected", "custom"? }] }` covering every question |
| question | `deny` | skipped (empty `selected` for every question) |

Errors: 400 `invalid_approval_response` (bad `id` or `decision`, or an incomplete or malformed `answer` payload); 400 `decision_not_applicable` (`answer` on an approval, `approve` on a question); 404 `approval_not_found` (the session is not running in this process, unknown id, already answered, or cancelled by `agent.session.input.cancel`, a session delete, the end of the turn, or a server restart). Another owner's session answers 404 `resource_not_found`.

Limits:

- Approvals requested by a subagent (child agent) of a live session appear on the parent session as `approval` actions with `subagent_id` (the child's id in `/subagents`), and the parent's `approval_response` answers them. They stay pending when the parent's turn ends (a child can outlive it), so the parent shows `requires_action` with no open turn until they are answered; the child's own turn end, `agent.session.input.cancel` on the parent, or deleting the parent cancels them.
- Questions (`ask_user_question`) from a subagent are not exposed: DSH refuses them before any answerer runs (`DELEGATED_CALLER`; only a live root agent may ask a human, timed or not) and tells the child to put the question in its final result.
- Timed questions (`tool-ask-user` in `mode: "timed"`) are not supported; the Host continues without an answer.
- The profile must mount `tool-ask-user` for questions and keep the approval policy `ask`: under `never` (`DSH_PERMISSION_MODE=danger-full-access`) the Host rejects every approval before this API sees it.

## Scheduled tasks

Scheduled tasks use the Host schedule service (`ctx.schedule`). A profile without it answers every schedule route with 501 `schedules_unavailable`; the rest of the API is unaffected.

**Ownership.** The Host service stores tasks without an owner. A task belongs to the owner of its target session, or else of the first session it involves that has a row in the session index. A task created over REST targets its own session; a task the agent creates in a chat targets that chat (`target: this_session`), so both belong to the chat's owner. Another owner's task answers 404 `schedule_not_found`, as an unknown id does, and no mutating call reaches the Host service first. Tasks that no indexed session establishes an owner for are invisible. The agent tools `schedule_list`, `schedule_view`, and `schedule_edit` still see every Host task; owner filtering of those tools is open (see the backlog in `AGENTS.md`).

**Targets.** `POST /agents/schedules` creates an idle session for the task (metadata `source: "schedule"`, `title`) from `agent` / `agent_id` / `environment`, as session create does, and stores the task with a `session` target. Every run lands in that session, which is listed like any chat. With `session_id` in the body the task targets that session instead; it must belong to the caller (else 404 `resource_not_found`), and `agent`, `agent_id`, and `environment` are ignored. If the Host rejects the task, the session created for it is deleted. Deleting a task keeps its session; deleting a session deletes the tasks that deliver to it. The model is told to create chat tasks with `this_session` only, because `new` and `new_once` sessions have no index row.

**Timing.** `timing` is the Host's tagged union, identical on input and output: `{kind:'after', after_seconds}`, `{kind:'at', at}` (RFC 3339 instant or `{date, time, time_zone}` on input; the instant on output), `{kind:'every', every_seconds}` (at least 60), `{kind:'daily', daily:{time, time_zone}}`, `{kind:'weekly', weekly:{time, time_zone, weekdays}}` (ISO weekdays, Monday 1), `{kind:'cron', cron:{expression, time_zone}}` (five fields), and `{kind:'rrule', rrule}` (`DTSTART` and `RRULE` lines). The server never guesses a time zone: send an explicit IANA name. Reads return `time` as `HH:mm:ss.SSS`.

**Resource.** `AgentSchedule` has `id`, `object: "agent.schedule"`, `title`, `prompt`, `timing`, `status` (`active`, `paused`, `ended`), `next_run_at` (`null` unless active), `created_at`, `updated_at`, `revision` (equal to `updated_at`), `session_id`, `running` (a run is queued or executing), and `last_run`. A run (`AgentScheduleRun`: `scheduled_at`, `delivered_at`, `message_id`, `session_id`) records that the session accepted the message, not that the model finished.

**Lists.** `GET /agents/schedules?status=&limit=&after=` returns the caller's tasks, active first by next run and then paused and ended newest first, in the usual list envelope (`limit` 1-100, default 20). `GET .../runs?limit=&before=` returns `{object:'list', data, has_more, next_before}`; pass `next_before` as `before` for the next page.

**Update and concurrency.** `POST /agents/schedules/{id}` takes any of `title` (1-120 characters), `prompt`, `timing`, and `revision`. Send the `revision` you read; a task changed since then answers 409 `schedule_conflict` and stays unchanged. Resume recomputes the next occurrence and answers 400 `not_future` when there is none. `run` delivers now without moving the next occurrence and answers once the session accepted the prompt. A run that was delivered shows in the session items as a user message with `source: "schedule"` and the task prompt as its text.

**Errors.** Host input errors answer 400 with the Host code as `error.code` (`invalid_rule`, `invalid_selector`, `invalid_time_zone`, `not_future`, `time_out_of_range`, `frequency_too_high`, `invalid_prompt`, `subagent_session`). Body fields are checked first and answer 400 `bad_request`. 404 `schedule_not_found`; 409 `schedule_conflict`, `schedule_execution_pending` (a run is active), `schedule_target_archived`, `session_not_resumable` (the session has no stored setup); 501 `schedules_unavailable`. Deleting a session whose tasks cannot be removed answers 500 `schedule_cleanup_failed` and keeps the session.

```sh
curl -X POST "$AGENTRY/v1/agents/schedules" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"Morning brief","prompt":"Summarize overnight news","agent":{"model":"deepseek-chat"},
       "timing":{"kind":"weekly","weekly":{"time":"08:00","time_zone":"Asia/Kuala_Lumpur","weekdays":[1,2,3,4,5]}}}'
```

## File attachments

Upload first, attach on send. `POST /agents/files` stages one file for the caller; the file id goes into the next message as an `input_image` or `input_file` part. This works before a session exists: `POST /agents/sessions` and `POST /agents/sessions/{id}/events` take the same parts.

```
POST /agents/files            multipart/form-data: file=<bytes>, purpose=user_data (optional)
201  { "id": "file_…", "object": "file", "bytes": 33, "created_at": 1794260132, "filename": "notes.txt",
       "purpose": "user_data", "media_type": "text/plain", "status": "staged" }

POST /agents/sessions/{id}/events   (or `input` of POST /agents/sessions)
{ "type": "agent.session.input.message",
  "input": [{ "role": "user", "content": [
    { "type": "input_text",  "text": "What is in these?" },
    { "type": "input_image", "file_id": "file_…" },
    { "type": "input_file",  "file_id": "file_…" } ] }] }
```

- Only `file_id` is accepted. `image_url`, `file_data`, and `file_url` answer `400` `unsupported_content_part`; the server never fetches a URL. A message with files and no text is valid. A file can be sent once; an id in two parts or two events of one request is `400` `duplicate_file_id`.
- Errors (no side effect: no session is created, nothing is claimed): `404` `file_not_found` (unknown id or another owner's), `409` `file_already_attached`, `400` `too_many_files`, `413` `message_too_large`, `501` `uploads_disabled`, `503` `attachments_unavailable`, `409` `uploads_unsafe` (the session workspace's `uploads` is a symlink or not a directory).
- Upload errors: `400` `invalid_file` (not multipart, no or several `file` parts, unusable name, empty file, bad `purpose`), `413` `file_too_large`, `415` `unsupported_media_type`, `429` `staging_quota_exceeded`.
- The server decides the media type: magic bytes for PNG, JPEG, GIF, and WebP; the extension allow-list (`uploads.allowedMediaTypes`) for everything else, with a content check for PDF, ZIP-based Office files, and text. The part's `Content-Type` is advisory; a contradicting raster type or extension is `415`. Names are reduced to a safe leaf.
- On send, each file is stored in the DSH attachment store and copied to `<workspace>/uploads/<name>` (never overwriting: `name-1.ext`). Rasters are sent to the model as images only when the session's route lists `image` in its input modalities (or lists none); otherwise they are sent as files. The model also receives one text note, `Attached files copied to the workspace: uploads/a.png (image/png, 12 KB); …`, which is in the Session log and hidden from item parts.
- `GET /agents/files/{file_id}/content` streams the bytes. Another owner's id is `404`. Rasters are `Content-Disposition: inline`; everything else is an `attachment`, and SVG, HTML, and unknown types are `application/octet-stream`. Responses carry `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, and `Cache-Control: private, max-age=3600`.
- `DELETE /agents/files/{file_id}` removes a staged file (`200` `{ id, object: "file.deleted", deleted: true }`); an attached file is `409` `file_attached`. Staged files that are never sent are removed after `uploads.stagedTtlMinutes` (default 1440).
- Item parts: a user message item lists `input_text` (omitted when the message had no text) and then one part per file: `{ "type": "input_image" | "input_file", "file_id", "filename", "bytes", "media_type", "width"?, "height"? }`. `file_id` is absent for a file that was not uploaded through this API. The same parts appear after a restart, because they are derived from the Session log and the `files` table.
- Limits and the staging directory come from the `uploads` config ([Configuration](configuration.md)). Without `uploads.dir` the upload route answers `501`.

## Agent import

`POST /agents/import` with `{ "url" }` or `{ "text" }` (exactly one) reads an agent definition into a draft for the agent form; nothing is saved. Write-up: [changes/2026-11-28-agent-import.md](changes/2026-11-28-agent-import.md).

- Formats: a Claude Code / ECC agent file (YAML front matter `name`, `description`, `tools`, `model`, then the prompt) or an Agentry agent JSON (the `GET /agents/{id}` shape).
- Answer: `{ "object": "agent.import.draft", "draft", "source": { "url"?, "format": "ecc" | "agentry" }, "notes": [] }`, or for a GitHub folder link `{ "object": "agent.import.candidates", "data": [{ "name", "description", "url" }] }` (up to 200 `.md` files with a `name`).
- Links: `https` on `agents.importHosts` only (default `github.com`, `raw.githubusercontent.com`, `gist.github.com`, `gist.githubusercontent.com`); `…/blob/…` reads the raw file, `…/tree/…` lists the folder through the GitHub contents API; redirects are followed only onto allowed hosts; 256 KB; 10 s.
- Errors: 400 `bad_request`, `import_unrecognized`, `import_too_large`, `import_host_not_allowed`; 404 `import_not_found`; 502 `import_fetch_failed`.

## Connector keys (Composio)

Each owner's Composio consumer key lives in the API, sealed (AES-256-GCM under a key derived with HKDF from `secrets.key` / `AGENTRY_SECRETS_KEY`, with the owner id and name as authenticated data). Write-up: [changes/2026-11-28-owner-connectors.md](changes/2026-11-28-owner-connectors.md).

- `GET /agents/connectors/composio` → `{ "object": "connector.key", "configured", "last4", "updated_at" }`. Never the key.
- `POST /agents/connectors/composio` `{ "key": "ck_..." }` → the same shape. `400 invalid_key` unless it starts with `ck_`.
- `DELETE /agents/connectors/composio` → `{ "configured": false, ... }`.
- `GET /agents/connectors/composio/connections?toolkits=gmail,github` → `{ "object": "connector.connections", "data": { "<slug>": { "connected", "accounts": [{ "id", "alias", "status" }] } } }` from one `COMPOSIO_MANAGE_CONNECTIONS` list call; `POST` with `{ "toolkits": [...] }` (at most 2000) for the whole catalog. `409 connector_key_missing` without a key; `502 connector_unavailable` with `error.reason` `rejected` (Composio refused the key) or `unavailable`.
- Without `secrets.key` the three key routes answer `501 secrets_disabled`.
- Whenever one of the owner's sessions is created or resumed (new chats, API clients, scheduled runs, restarts), the agent gets a `composio` MCP tool (`composio.mcpUrl`, header `x-consumer-api-key`, `required: false`) built from the stored key. It is never written to the session's saved configuration. A session whose own tools already have the `composio` label keeps its own; an agent whose `apps` allow no app gets none (it starts without contacting Composio). A changed or removed key applies from the next create or resume; a live chat keeps the key it started with.

## Skill catalog

`GET /agents/skills` returns `{ "object": "list", "data": [{ "name", "description", "source" }] }` sorted by `name`. It needs the same bearer authentication as the other `/agents/*` routes.

- Skills are layered by agent scope and workspace. With `?session_id=<id>` (a session of the caller; another owner's or an unknown id answers `404`) the catalog uses that session's live agent scope and workspace, which adds the preset's skills and `<workspace>/.agents/skills`. A session that is not live uses the default preset scope with its workspace. Without `session_id` it uses the default preset scope (the one new sessions get) and the owner's default workspace root when that directory exists.

- The list comes from the Host `skills` service (`ctx.skills.list({ scope, cwd })`) at request time. A profile without that service answers `200` with an empty list, not `501`.
- The result is cached in memory for `skills.cacheTtlSeconds` (default 60; `0` disables the cache). The cache, the shared in-flight call, and the `ETag` are per (scope, cwd). Concurrent requests for one key after expiry share one `list()` call.
- Responses carry a strong `ETag` (SHA-256 of the body) and `Cache-Control: private, max-age=0, must-revalidate`. A matching `If-None-Match` answers `304` with no body.
- A failed `list()` answers `503` with `error.code: "skills_unavailable"`; the failure is not cached, so the next request retries.

## Slash commands

Host commands (`/compact`, `/goal`, `/feedback`, ...) run on the backend, outside any turn, and never reach the model. The set depends on the session's preset.

### Catalog

`GET /agents/commands?session_id=<id>` returns `{ "object": "list", "data": [{ "name", "description", "input_hint?", "accepts_attachments" }] }` sorted by `name`.

- A live session lists its agent's commands. A session that is not live lists the default preset's catalog and is not resumed. Another owner's or an unknown id answers `404`.
- Without `session_id` the list is empty, because preset-scoped commands need an agent. A profile without the `commands` service also answers `200` with an empty list.
- Cached in memory per scope for `commands.cacheTtlSeconds` (default 60; `0` disables). The cache is dropped when a command registers or unregisters (`commands/change`) and when a session logs `agent-preset/selected`. Strong `ETag` and `Cache-Control: private, max-age=0, must-revalidate`; a matching `If-None-Match` answers `304`. A failed read answers `503` `commands_unavailable` and is not cached.

### Run

`POST /agents/sessions/{id}/commands/{name}` with body `{ "input"?: string }`. The server runs `/{name} {input}` after resuming a stopped session, passing no attachments. Answers `200`:

```json
{ "command_id": "...", "name": "compact", "status": "success", "text": "...", "item": { "type": "slash_command", "...": "..." } }
```

- `status` is `error` for an expected failure such as bad usage; the HTTP status stays `200` and `text` carries the reason.
- `404 command_not_found` for an unknown or malformed name, `404 resource_not_found` for a session the caller does not own, `400` for a non-string `input`.
- `409 session_busy` while a turn is running (`in_progress` or `requires_action`) or another command is executing in the session. Nothing is logged. `409 session_not_resumable` for a stopped session without stored setup.
- `500 command_failed` when the handler throws (generic message; the cause is logged). Closing the request aborts the command's signal.

### Result item

DSH logs `command/run` and `command/done` as log-only events. The projector pairs them by `commandId` into one `slash_command` item (`id` `item_cmd_<seq of the run event>`, `command_id`, `name`, `args?`, `status` `completed` or `failed`, `text?`, `turn_id`). `turn_id` is `null` when the command ran between turns. Items and the SSE replay rebuild it from the Session log, and a live stream carries it as `agent.session.item.done` (`turn_id` nullable). Sessions whose log already holds commands get one extra frame per command, so their frame ids differ from before this change.

## Function tools

1. Create a session with `agent.tools: [{ type: "function", name, description?, parameters? }]`.
2. Stream until `agent.session.requires_action` (or read `session.required_actions`).
3. Post `agent.session.input.tool_result` with `turn_id`, `call_id`, and either `success: true` + `output` or `success: false` + `error`.
4. Legacy alias: `agent.session.input.function_call_output` maps to a successful completion.

Harness profile tools remain available and stack with wire functions. A same-name scoped wire tool shadows the profile global for that session. `web_search`, `programmatic_tool_calling`, `tool_search`, and `defer_loading` are rejected at create time.

Non-empty `agent.instructions` is mounted as Host system-prompt section `agents-api:instructions`. Blank instructions are ignored. The profile must already provide `systemPrompt` (`dsh-base` does).

`type: "mcp"` tools mount on that session only. HTTP needs an absolute `server_url` and may set `headers`. Stdio needs `command` and may set `args` and `env`; in a chat with a sandbox it runs inside the sandbox, elsewhere on the API's machine and only for an admin (`auth.admins`, `AGENTRY_ADMIN_OWNERS`) or where the API offers This computer. `credential_id` and `connection_origin: "service"` are rejected. The MCP client package loads only when the session declares MCP tools.

### Host tool catalog and masks

`GET /health` is registered on the webserver outside `/v1` and returns `{ ok: true, service: "agents-api" }`.

Session create accepts `environment.type` `local` with an absolute `workspace_directory` (same cwd as `self_hosted`). `environment.type` `openai_hosted` with `environment_template_id` or inline template fields provisions an environment through a sandbox provider, and `sandbox` with `environment_id` attaches an existing one (errors: 400 `sandbox_exec_unavailable`, `sandbox_template_unsupported`); a bare `openai_hosted` uses the default workspace. `sandbox` also takes an optional `directory` (extension): a folder inside the environment's workspace the session starts in, created when missing and kept on the stored environment; invalid folders answer 400 `bad_request` and a failed `mkdir` 409 `directory_unavailable`. A Project's `environment.directory` is validated the same way and flows into its chats. See [sandbox.md](sandbox.md). Omitting the environment, or sending `none`, stores a local workspace. `self_hosted` and `openai_hosted` stay as before. The configured `workspaces` root supplies the cwd when the request does not pass an absolute directory. Deleting a session deletes environments whose `session_id` is that session.

### Event ids and replay

Every event derived from the session's DSH Session log carries an `id:`. Session status, turn, assistant message and slash-command events carry `id: <n>`, their 1-based position among those events; `agent.session.created` is always `id: 1`. Since 2026-11-26 the stream also carries the rest of the item log (user messages, reasoning, tool calls and outputs) as item frames: `agent.session.turn.item.added` for a tool call or command execution (it waits for its output), `agent.session.turn.item.done` for everything else, with a reasoning item before the assistant message it belongs to. An item frame is numbered after the frame before it, `id: <n>.<sub>` (`12.1`, `12.2`, ...), so existing ids did not move and an integer `Last-Event-ID` saved earlier still resumes at the same place. Compare ids as (`n`, `sub`) pairs (`12.10` follows `12.9`). A user message's attachments carry their file ids, as in `GET .../items`. An assistant message's text no longer repeats its step's reasoning. The sequence is a pure function of the Session log, so a client's `Last-Event-ID` stays valid across server restarts. Event ids in the payload are deterministic too (`evt_<session_id>_<n>`), as are turn ids (`turn_<log position of turn/start>`) and item ids.

`GET .../events` with `Last-Event-ID: <n>` or `<n>.<sub>` writes every event after it, derived from the Session log, then continues live without gaps or duplicates. Without the header the stream starts live with one status snapshot event whose type matches the session status: `agent.session.idle`, `in_progress`, `requires_action`, or `failed` (also for an `interrupted` session). A `Last-Event-ID` that is not an id replays the whole history.

Three kinds of event are ephemeral: they have no `id:` line, are never replayed, and do not move later ids. They are the status snapshot written when a stream connects, the `idle` event a streamed create without input gets once its agent is ready, the `agent.session.failed` of a session whose setup failed, `error` events for a failed input dispatch, and the subagent events: `agent.session.subagent.created` and `.closed` (carry the `subagent` resource), `.updated` (a child turn opened or ended; carries `subagent` and `turn`), and `.item.added`/`.item.done` (a child item was saved; carry `subagent_id`, `turn_id` and the `item`, which has `subagent_id`). The job events are ephemeral too: `agent.session.job.updated` (a background job started, changed progress, is stopping or settled; carries `job` without `output`) and `agent.session.job.removed` (`job_id`; a foreground command that finished in time left the list). Output appends are not announced; re-read the job. Re-read `/jobs` on open and on reconnect. Child activity is in the child's own Session log, not the parent's, so these events are live only: they have no position in the parent's frame sequence, and numbering them would mean merging separate logs by timestamp under a new id scheme. A client re-reads `/subagents` (rebuilt from the child logs, so it survives a restart) on open and on reconnect. A reconnecting client derives the current status from the snapshot.

A turn that was open when the server stopped is closed after the restart: its `function_call` tool calls get a failed `function_call_output`, and the turn becomes `cancelled` with `error.code: "interrupted"`. A `tool_result` for a call parked before the restart answers 400 `unknown_call_id`. Cancel now reports `agent.session.turn.cancelled` when the Host ends the turn, a few milliseconds after the request, rather than inside the request.

Known gap: the `session` objects inside replayed events show the session's current configuration, not the configuration at the time of the event, because configuration changes are not in the Session log. Subagent events are not replayed (see above); `/subagents` and its turns and items are rebuilt from the child logs after a restart.

MCP tool `headers` and stdio `env` values supplied in `agent.tools` (which may carry credentials) are returned masked as `***` by all session and saved-agent responses and SSE events, and are stored as part of the agent and session configuration in Postgres (`agents.body`, `sessions.body`) at rest.

Session create answers once the session is validated and stored; its agent (and the MCP connections it mounts) is set up in the background (since 2026-11-27). While that runs, a create with input reports `in_progress` and the message waits for the agent; without input the session is `idle`. Requests that need the agent (input events, settings changes that reach it, commands, delete) wait for the setup. A cancel or delete during setup drops the queued first message and the session stays `idle`. A streamed create writes `agent.session.created` first, then the turn's events, or `agent.session.idle` once the agent is ready when there was no input. A failure during setup marks the session `failed` with `error` "The session could not be set up" (or the reason for an invalid MCP config or a sandbox that cannot start), emits ephemeral `error` and `agent.session.failed`, and later input events answer 409 `session_setup_failed`; the create itself answered 200. Validation, environment and file errors, a sandbox that cannot start (503 `sandbox_unavailable`) and a failed index write still answer the create synchronously.

A session that is not live after a restart is resumed from its Session log when an input event is posted to it. A session created before migration 0002 has no stored setup and answers 409 `session_not_resumable`; a resume failure answers 500 `session_resume_failed`.

`GET /agents/tools` returns the live Host profile catalog from `ctx.tools.getAll()` (not wire function tools). The DSH extension field `host_tools: { allow?: string[], deny?: string[] }` on create/update agent or session `agent` overlays maps to `agentCtx.tools.restrict()` at session create: omit or `null` keeps every Host tool; `deny` hides named Host tools; `allow` keeps only those names; both may combine under Host intersect rules. Empty `host_tools: {}` is rejected. Unknown names fail when restrict runs. Wire `agent.tools` stay additive and are not removed by `host_tools`.

Every session also mounts five owner-scoped agent management tools. They are agent-scoped, so like wire function tools they do not appear in `GET /agents/tools`, but an agent's `host_tools` mask can hide them: `agent_tools` (tools visible to the session plus the MCP servers behind them), `agent_list`, `agent_get`, `agent_create` and `agent_update`. The two write tools ask the user for approval (a normal `approval` required action). A model cannot pass wire tools, credentials or URLs to them; `tools_allow` must name Host tools the session can see and never an `agent_*` tool; created or updated agents always get `host_tools.deny` containing `agent_create` and `agent_update` unless the owner's agent already allowed them; an owner may have at most 100 saved agents. The `create-agent` skill (`skills/create-agent/SKILL.md`, mounted through a second filesystem skill provider named `agentry`) guides a model through them. Design: `docs/superpowers/specs/2026-11-10-agent-management-tools-design.md`.

### Host scheduler key (`prepare` failures)

Wire function calls run through the Host tool pipeline. That pipeline looks up `@deepseek-ai/dsh-tools`'s internal scheduler with `TOOL_RUNTIME_SCHEDULER`. The key is `Symbol.for('@deepseek-ai/dsh-tools.scheduler')` so a `pnpm dsh` source-launch `src` copy and a profile-resolved `lib` copy share one identity. A per-module `Symbol(...)` key makes `ctx.tools[TOOL_RUNTIME_SCHEDULER]` undefined when both copies load; the session then fails with `Cannot read properties of undefined (reading 'prepare')` after the function-call item is logged. That failure is a Host tools identity bug, not a missing `tool_result`. Restart the Host after rebuilding or updating `@deepseek-ai/dsh-tools` so both planes pick up `Symbol.for`.

