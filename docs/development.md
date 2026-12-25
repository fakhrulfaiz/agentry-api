# Development

## Install into a profile

Add this package with `dsh plugin add` on the shipped `web` profile. That profile already runs `@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app`. The command writes the profile for you; do not edit `~/.dsh` by hand. The browser and the Agents API then share that webserver: the UI stays on the web origin, and clients call the same host and port with `/v1`. This patch does not insert a second `id: webserver`.

```sh
pnpm dsh plugin --profile web add @agentry/api
pnpm dsh --profile web
```

Web owns the bind (default `127.0.0.1:3080`). This plugin adds `/v1` and `/health` on that server.

From a DSH checkout, point `add` at this repository (build it first with `pnpm build`; the plugin loads `lib/index.js`):

```sh
pnpm dsh plugin --profile web add ../dsh-agents-api
pnpm dsh plugin --profile web remove @agentry/api
```

Point the OpenAI client `baseURL` at the web server plus the prefix (for example `http://127.0.0.1:3080/v1`). Session create takes the Host provider from `ctx.agentDefaultModel.currentSelection()` and the model id from the Agents API `agent.model`.

## Profile requirements for approvals and live settings

- `ctx.approval` (`dsh-user-approval`), `ctx.userQuestions` (`dsh-user-questions`), and `ctx.llm` are injected; the plugin fails to load without them. `dsh-base` mounts all three.
- Mount `tool-ask-user` (mode `legacy`, its default) so the model can ask the user questions; `dsh-base` does not mount it. Timed mode is not supported.
- Keep the approval policy `ask` (the `dsh-base` default). `DSH_PERMISSION_MODE=danger-full-access` sets `never`, which rejects approvals before they reach the API.
- Approvals and questions are answered with `agent.session.input.approval_response`; see [docs/http-api.md](http-api.md#approvals-and-user-questions). Subagent approvals fail closed.

## Develop in this repository

This repository builds and tests on its own against a pinned DSH checkout. `dsh.pin` names the DSH tag. Set up the pinned tree once (the artifact build takes several minutes), then work here:

```sh
git -C ../deepseek-harness worktree add ../dsh-pinned "$(cat dsh.pin)"
(cd ../dsh-pinned && pnpm install && pnpm run build:artifacts)
export DSH_ROOT=$PWD/../dsh-pinned   # required; no default
pnpm install
pnpm typecheck && pnpm test && pnpm build
```

- `DSH_ROOT` is required and is never defaulted: `../deepseek-harness` is the live master checkout, not the pin. `typecheck`, `test`, and `build` first run `pnpm check:dsh-pin`, which fails when the tree is not at the `dsh.pin` tag or has changes to tracked files.
- `pnpm dsh:link` writes two untracked files: `tsconfig.dsh.json` (extends `$DSH_ROOT/tsconfig.base.json`; vitest resolves DSH sources through it) and `tsconfig.dsh.types.json` (maps DSH packages to their built `lib/types`; it fails when a package this repository imports has no declarations, which means `build:artifacts` was not run). Editors need `pnpm dsh:link` once before `tsconfig.test.json` resolves DSH imports.
- `typecheck` checks `src` against DSH declarations (`tsconfig.typecheck.json`), then `src`, `tests`, `scripts`, and `vitest.config.ts` (`tsconfig.test.json`).
- `vitest.config.ts` imports `standardDecoratorPlugin` from DSH's internal `vitest.shared.ts`; check it when bumping the pin.
- After a source change, run `pnpm build` and restart the profile that links this package.
- `pnpm test` needs a running Docker daemon: the store contract tests and the Loader composition test start a `postgres:16-alpine` container through Testcontainers and remove it when the file finishes.

## What it does

REST and SSE under the configured prefix (`/v1` by default) for saved agents, sessions, events, items, and turns. Clients should send `OpenAI-Beta: agents=v1`. Follow-ups use `agent.session.input.message`; steering vs a new turn follows Host idle vs in-progress; cancel uses `agent.session.input.cancel`. Wire `type: "function"` tools park Host execution until the client posts a tool result. Non-empty `agent.instructions` and client-supplied `type: "mcp"` tools mount on that same session. Use `[dsh-acp](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md)` for Agent Client Protocol stdio, and `[dsh-sdk-jsonrpc-server](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/server/README.md)` for the first-party JSON-RPC SDK. This gateway does not implement Assistants v2 `/v1/threads`.

## Understand the implementation

[`cordis.patch.yml`](../cordis.patch.yml) inserts this plugin after `dsh-base` and `dsh-web-app`. It does not insert a webserver. The plugin is a function plugin (`name` / `inject` / `Config` / `apply`, no default export). `apply` registers `/health` and a `/v1` prefix handler on the web app's `webServer`, and fans `session/event` into Agents API SSE events plus a live item list. `/agents/sessions` is matched before `/agents/:agent_id` so the literal `sessions` segment is never captured as an agent id.

Each session calls `ctx.agents.create` with a `sess_*` id, `agentOptions.provider` from `agentDefaultModel`, and `agentOptions.model` from the wire agent, then `followup` or `steer`. Saved agents, templates, environments, and the session index live in Postgres through the `Store` interface (`src/store/`); session-local inline agents are materialized without appearing in `GET /agents`. Item listing accumulates from live `session/event` records and does not read historical Session logs. A `turn/end` with `reason.kind === 'error'` becomes `agent.session.turn.failed`; other ends become `agent.session.turn.completed`.


| File                                                             | Role                                                                                                                                                                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`cordis.patch.yml`](../cordis.patch.yml)                           | Insert this plugin onto the web app's webserver                                                                                                                                                   |
| [`src/index.ts`](../src/index.ts)                                   | Plugin entry, prefix registration, Session-event bridge                                                                                                                                           |
| [`src/gateway.ts`](../src/gateway.ts)                               | Ordered HTTP routes and Host agent lifecycle                                                                                                                                                      |
| [`src/session-registry.ts`](../src/session-registry.ts)             | Live sessions: one wire projector each, SSE subscribers, subagent state                                                                                                                           |
| [`src/history/projector.ts`](../src/history/projector.ts)           | Pure projection of Session events to wire events, items, turns, and status; live and replay share it                                                                                              |
| [`src/history/session-history.ts`](../src/history/session-history.ts) | Items, turns, and wire events folded from the Session log                                                                                                                                       |
| [`src/recovery.ts`](../src/recovery.ts)                             | Startup recovery: resume running sessions or mark them `interrupted`                                                                                                                              |
| [`src/agent-records.ts`](../src/agent-records.ts)                   | Saved-agent record construction and update merge                                                                                                                                                  |
| [`src/store/store.ts`](../src/store/store.ts)                       | `Store` interface, session cursor, outage errors                                                                                                                                                  |
| [`src/store/postgres.ts`](../src/store/postgres.ts)                 | `Store` over a `pg` pool                                                                                                                                                                          |
| [`src/store/migrate.ts`](../src/store/migrate.ts)                   | Forward-only, advisory-locked migrations from `src/store/migrations/`                                                                                                                             |
| [`src/environment/provider.ts`](../src/environment/provider.ts)     | `EnvironmentProvider` interface                                                                                                                                                                   |
| [`src/environment/local.ts`](../src/environment/local.ts)           | Local provider: `<workspaces>/<owner>/<environment_id>/` directories                                                                                                                              |
| [`src/items.ts`](../src/items.ts)                                   | One Session event to saved items                                                                                                                                                                  |
| [`src/bridge.ts`](../src/bridge.ts)                                 | Session events to Agents API output events                                                                                                                                                        |
| [`src/pending-function-calls.ts`](../src/pending-function-calls.ts) | Parked client function-tool waiters and `requires_action`                                                                                                                                         |
| [`src/mount-function-tools.ts`](../src/mount-function-tools.ts)     | Wire `type: "function"` → scoped Host tool registration                                                                                                                                           |
| [`src/mount-instructions.ts`](../src/mount-instructions.ts)         | Non-empty `agent.instructions` → agent-scoped system-prompt section                                                                                                                               |
| [`src/mount-mcp-tools.ts`](../src/mount-mcp-tools.ts)               | Wire `type: "mcp"` → per-session MCP client, loaded only when declared                                                                                                                           |
| —                                                                | No runtime invariant companion is published. Route dispatch, saved-agent CRUD, and live item lists are covered by HTTP and Loader tests; they do not compare independently produced observations. |
