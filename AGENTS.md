# Agentry API — agent guide

Read this first in every session. It records decisions already made so they are not re-derived or re-litigated. `CLAUDE.md` is a symlink to this file; edit `AGENTS.md`.

## What this project is

**Agentry** is a self-hosted agent product built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). This repository is **Agentry API**: a DSH plugin that serves an **OpenAI Agents API–compatible** HTTP surface (`OpenAI-Beta: agents=v1`) plus an Agentry admin API. Describe it as "OpenAI Agents API–compatible"; never put "OpenAI" in a product or package name.

- The package is `@agentry/api`. The repository folder is still `dsh-agents-api`; the repository rename to `agentry-api` is pending.
- Product family: **Agentry API** (this repo), **Agentry Cowork** (separate frontend repo `agentry-web`, not created yet), **Agentry Admin** (inside the frontend).

## Workspace layout (`~/code`)

| Path | Role | Rule |
|---|---|---|
| `deepseek-harness/` | Upstream DSH checkout | Never edit on `master`. Pin to a release tag. Upstream fixes go in a separate git worktree branch and become upstream PRs. |
| `dsh-pinned/` | Git worktree of `deepseek-harness` at tag `dsh-v0.3.0-rc.4`, built with `pnpm run build:artifacts` | `DSH_ROOT` points here. Never edit. This checkout still sits at the old tag until `git -C ~/code/dsh-pinned checkout dsh-v0.3.0-rc.4` and `pnpm run build:artifacts` are run there (`scripts/dev.sh` and every build fail in `check:dsh-pin` until then). `pnpm typecheck` needs `NODE_OPTIONS=--max-old-space-size=8192`. The stale in-tree copy of this repo was deleted 2026-11-08 after its `CHANGELOG.md` and note were carried over. |
| `dsh-agents-api/` | **This repo** (future `agentry-api`) | All Agentry API work happens here. |
| `agents-api-client/` | Python smokes + Streamlit dashboard | Throwaway client; the real frontend replaces it. |

## Decisions (do not re-litigate)

1. **Plugin, not fork.** Agentry API loads as a DSH plugin inside a DSH install. DSH packages are `peerDependencies` provided by the host install; npm-published DSH versions lag `master`, so do not depend on them directly. Typecheck and test against the pinned `deepseek-harness` checkout through TypeScript paths.
2. **One profile, three surfaces.** Profile `agentry` = bundles `[dsh-base, dsh-web-app, this package]`. This package's `cordis.patch.yml` inserts only its own rows and reuses the web app's `id: webserver`. One server serves `/` (DSH web app), `/v1` (Agentry API), `/admin/v1` (Agentry admin API), and `/health`. Each route owns its auth; `dsh-host-webserver` has no server-wide auth.
3. **Hosting.** DSH + Agentry API run in **one Docker container on a VM**, on a private network behind a TLS reverse proxy. Volumes: `/data/dsh` (DSH home) and `/data/workspaces/<owner>/…`. DSH web rejects wildcard binds; bind a concrete address and set `publicUrl`.
4. **Sandbox.** The container is the outer boundary (gVisor `runsc` optional). Per-session confinement uses DSH's own `dsh-sandbox-local` (`workspace-write` on the session workspace; inside Docker expect Landlock, because `bwrap` usually lacks user namespaces). **Codebox is parked**: keep its client behind an `EnvironmentProvider` interface, disabled. **Per-session sandboxes = Agentry Sandbox** (`~/code/agentry-sandbox`, 2026-11-24): the `sandbox` provider plus a per-sandbox preset that runs DSH's SSH executor family (`dsh-fs-ssh`, `dsh-subprocess-ssh`, `dsh-sandbox-ssh`, `dsh-ptc-runtime-node`) **inside one isolated preset group** over `EnvdSshConnection` (envd transport, reconnects after a stop). This replaces the earlier "never the SSH family" rule: its three objections (whole-profile replacement, no reconnect, DSH web workspace views) are answered by the isolated group, the reconnect, and Agentry's own workspace routes reading through the provider. Do not mount the SSH family at the profile root.
5. **Users.** Single user now, built to grow. Every agent, session, environment, and workspace record carries `owner`. Workspaces live at `workspaces/<owner>/…`. Later multi-user isolation = one harness container per user behind a router.
6. **Auth and governance: three modes behind one `Authenticator` interface.** `production`: Keycloak (OIDC); the API validates access tokens (JWKS), `owner` = token `sub`, the admin API requires an admin realm role. `apiKeys`: simple self-hosting without Keycloak (`deploy/compose.simple.yml`, Task 8); named keys `agk_…` stored as `sha256:` hashes in config, created with `pnpm keys:create`; optionally combined with Keycloak. `development`: one shared `devKey`, never in production. A SQLite `Store` for the simple stack is a planned follow-up. The frontend talks to the API **only through its own backend (BFF)**; browsers never hold API credentials.
7. **Database: PostgreSQL.** Postgres stores Agentry-owned records: owners, saved agents, environments and templates, the session index (owner, agent, status, timestamps), and admin metadata. Keycloak uses its own Postgres database. The DSH Session log stays in DSH storage and remains the source of truth for model-visible history; never duplicate model requests into Postgres. Schema changes use numbered, forward-only migrations. The current JSON-file `durable-store.ts` is a stopgap to replace.
8. **Admin sees full model requests.** `/admin/v1` exposes all sessions, user messages, and the full per-turn model request (system prompt, context, tools, history) reconstructed from the DSH Session log through `dsh-session-query` (reuse the reconstruction in experimental `dsh-session-inspector`), plus live configuration through `dsh-config-editor` / `dsh-settings`.
9. **Parallelism in the product = DSH subagents** (already exposed at `/agents/sessions/{id}/subagents…`). Parallel children need disjoint file scopes.
10. **Frontend (later, separate repo).** Claude.ai-like information architecture (sidebar history and projects, chat-first pane, artifacts panel, settings sections) built with the astryx design system (`@astryxdesign/core`, `@stylexjs/stylex`, `@astryxdesign/theme-neutral`, `@astryxdesign/cli`). Copy layout and interaction patterns, never Anthropic branding (name, logo, mark, licensed fonts, exact colors). The frontend also ports DSH web features (trace/session-log inspector, tool and trajectory cards, subagent/team views, deliverables and per-turn diffs, plan/todo/goal panels, jobs and schedules) into the astryx design system. DSH is MIT: keep DeepSeek's copyright notice in files with substantial copied code. Every ported feature reads data only through Agentry API endpoints (via the BFF), never through DSH's internal remote layer, so each one needs a matching API endpoint.

## Status (update when it changes)

Open work and live checks: `~/code/agentry-web/docs/backlog.md` (one backlog for all three repos).

- Gateway layout: `src/gateway.ts` keeps `AgentsGateway` construction, the route table, dispatch and a few shared helpers. Handlers live in `src/gateway/` as classes over a small host (`GatewayHost` in `host.ts`, built by `makeHost()`; each module takes a `Pick` of it): `agents`, `projects`, `session-create`, `sessions`, `session-events` (input events, SSE, items, turns, commands), `session-setup` (skills, browser, delegate setup; shared composition in `agent-setup.ts`), `environments`, `snapshots`, `terminals` (start/stop/reset, port preview), `browser`, `environment-files`, `artifacts`, `subagents`; types in `types.ts`, helpers in `util.ts`. A new route goes in the module for its area plus a route-table line; reach another area only through a `GatewayHost` member.
- OpenAPI: `openapi/agentry.yaml` (3.1) describes every `/v1` route, body schema, error envelope and the SSE stream; `AgentsGateway.routeTable()` plus `tests/openapi-drift.spec.ts` and `tests/openapi-contract.spec.ts` keep it in sync. Change a route or wire type and the spec in the same commit. The admin API (`/admin/v1`) joins when it exists (add `AdminGateway.routeTable()` to `routeSets()` in the drift test). No CI workflow in this repo by decision.
- Postgres store: agents, templates, environments and the session index (owner scoped). Items, turns and SSE replay come from the DSH Session log (`src/history/`); sessions running at shutdown are resumed or marked `interrupted` at startup (`src/recovery.ts`).
- Delegation and coding tools (0.6.0): one `delegate` tool (`src/delegation/`), Claude Code and Codex through our own runner (`src/coding/`), bot chats that stay free while work runs, Kanban cards for coding tools, one shared computer for new bots (`docs/changes/2026-12-12-unified-delegation.md`).
- Known gaps: `agent.session.subagent.*` stream events are live-only (the `/subagents` routes are rebuilt from child logs); replayed `session` snapshots show the current configuration; timed `ask_user_question` calls are not exposed and a subagent cannot ask (DSH `DELEGATED_CALLER`); Codebox execution needs a `dockerSandbox` service no DSH package provides; the sandbox preset's helper `delegate` has no per-step gate since DSH rc.4 (a chat hides it in `buildAgentSetup`, a helper whose chat has delegation off still sees it and gets a refusal); release order: rebuild the `agentry/dsh-runtime` image at the pinned DSH version (`~/code/agentry-sandbox` `images/dsh-runtime`) before deploying this API (every sandbox chat uses it; the API refuses a helper of another version); behind a proxy or from Agentry Web by a name, list the Host names in `AGENTRY_TRUSTED_HOSTS` (DSH's Host fence answers 403 otherwise).
- Approvals: sandbox escalations, tool approvals and user questions surface as `approval` required actions, answered with `agent.session.input.approval_response` (`src/approvals/`; subagent approvals show on the parent with `subagent_id`). `model` and `reasoning.effort` updates retarget the live agent (`docs/changes/2026-11-09-approvals.md`).
- Wire function tools work on the pinned tag (`docs/changes/2026-11-08-tool-scheduler-recheck.md`). The plugin passes model names through unchanged (the smoke script's default `deepseek/deepseek-v4.1-flash` is rejected by DeepSeek).
- Agent management tools: `agent_*` on every session plus the `create-agent` skill from `skills/` (`docs/superpowers/specs/2026-11-10-agent-management-tools-design.md`).
- Scheduled tasks: owner-scoped `/v1/agents/schedules` over the Host schedule service; deliveries resume Agentry sessions (`schedule/resolve-agent`); prompts show as `source: "schedule"` items; in-chat `schedule_*` tools are owner-scoped (`docs/changes/2026-11-09-scheduled-tasks.md`, `2026-11-26-owner-scoped-schedule-tools.md`).
- Slash commands: `GET /v1/agents/commands`, `POST /v1/agents/sessions/{id}/commands/{name}` (409 `session_busy` during a turn) (`docs/changes/2026-11-10-slash-commands.md`).
- Agentry Sandbox: `sandbox` provider (`src/sandbox/agentry-sandbox-provider.ts`), `@agentry/api/sandbox-runtime` (`src/sandbox/remote/`), per-sandbox presets `agentry-sbx-<id>` (`src/sandbox/presets.ts`), enabled by `sandbox.url`/`sandbox.key` (or `AGENTRY_SANDBOX_URL`/`AGENTRY_SANDBOX_KEY`). Live suite `tests/sandbox-remote.spec.ts` needs Docker and `pnpm images:build` in agentry-sandbox. `AGENTRY_DEBUG_ERRORS=1` (dev only) returns session-create causes and logs sandbox runtime failures. Plan: `agentry-web/docs/superpowers/plans/2026-11-25-agentry-sandbox-integration.md`.
- Snapshots: `src/gateway/snapshots.ts` calls the service client directly (`provider.api(owner)`) (`docs/changes/2026-11-28-snapshots.md`).
- Owner connector keys: Composio keys sealed per owner (`AGENTRY_SECRETS_KEY`), `/agents/connectors/composio`, mounted on every create and resume, never in the saved session config (`docs/changes/2026-11-28-owner-connectors.md`).
- Ask Agentry: `src/mount-agentry-tools.ts`, built-in Library at `/agents/library/builtin` (`src/agent-import/agent-library/`), built-in read-only agent `agentry` (`src/builtin-agents.ts`) (`docs/changes/2026-11-28-ask-agentry.md`). Connected apps: `src/mount-agentry-apps.ts`, `src/connectors/composio-call.ts`, `src/app-connect-watcher.ts`, stored wrapper tools `src/app-tools.ts` (`docs/changes/2026-11-29-agentry-apps.md`).
- General agent: identity preset, per-agent skills, command allow-list, Composio grants/approvals, connect requests (`docs/changes/2026-11-23-agentry-general-agent.md`).
- Browser: per-session Playwright MCP (`src/mount-browser.ts`, agent field `browser`) inside the sandbox through the envd stdio bridge (`src/sandbox/remote/stdio-bridge*.ts`), no host browser; take-over hooks in `src/index.ts` (`docs/changes/2026-11-26-browser.md`, `2026-11-27-browser-takeover.md`).
- Workspace and files: attachments (`docs/changes/2026-11-10-attachments.md`), tool images (`2026-11-26-tool-images.md`), Office to PDF (`2026-11-26-office-render.md`), per-turn changes (`2026-11-26-turn-changes.md`), file watch (`2026-11-28-workspace-watch.md`), session jobs (`src/jobs.ts`, `2026-11-27-session-jobs.md`), skill catalog `GET /v1/agents/skills`.
- Skills by scope: built-in, library, agent, `project` (`project_id`; archived with its project) and `sandbox` (a sandbox's `.agents/skills`, read through the file provider by `src/skills/sandbox-skills.ts`, never run on the server); `resolveAgentSkills` takes the chat's `projectId` and `sandboxSkills`, the narrowest scope wins a name (`docs/changes/2026-12-15-project-sandbox-skills.md`).

## Backlog

One backlog for all repos: `~/code/agentry-web/docs/backlog.md`.

## Optional features (2026-12-19)

- `src/features.ts` is the closed registry (`FEATURE_IDS = ['bots']`); `resolveFeatures` merges config `features.<id>` and `AGENTRY_FEATURES_DISABLE` (env wins; unknown ids throw `FeatureConfigError`). The `Features` object is injected (gateway option `features`, `GatewayHost.features`), never a global.
- Routes carry `feature?: 'bots'` in `AgentsGateway`; the table is filtered at construction, so a disabled feature's routes answer plain 404 and their handler classes are not built. A new tagged route needs its OpenAPI operation tagged `Bots`/`Rooms` (`tests/openapi-drift.spec.ts` checks each feature set).
- Shared code must not import bot modules: session assembly (`src/agent-setup.ts`) reaches bots only through `BotMounters` in `src/bots-seam.ts`, implemented by `src/bots-mounters.ts` and built in `gateway/session-setup.ts` only while bots are on (a test fails if `agent-setup.ts` imports a bot module). With bots off the `bots` and `bot_departments` tool groups are ignored, `builtinAgents(model, features)` drops the bot tools and prompt section, and the usage `bot` group is empty.
- Tests: `pnpm test:no-bots` (`AGENTRY_FEATURES_DISABLE=bots`); bot specs use `describe.skipIf(!botsEnabled)` from `tests/support/features.ts`, and `testGatewayOptions` follows the run's features. CI does not run vitest today, so nothing runs this second edition there yet.
- Migrations stay unconditional; code is not removed (`docs/changes/2026-12-19-bots-removal-measurement.md` lists what a build-time exclusion would still need).

## Working rules

- Follow DSH conventions wherever code touches DSH APIs: registrations through `ctx.effect()`, branded ids, explicit config fields instead of hardcoded tunables, loud failure on misconfiguration. Read `../deepseek-harness/AGENTS.md` and its `docs/architecture.md` before relying on a DSH seam.
- When a DSH capability is missing, propose a small upstream change; do not patch the DSH checkout in place.
- Development parallelism: one session per repository once the API contract (OpenAPI spec) is fixed; subagents within a session for research, review, and plan-task execution.

## Changelog is mandatory

Every behavior, API, docs-layout, or packaging change that lands on this repo **must** update:

1. **`CHANGELOG.md`** — dated section with short bullets.
2. **`docs/changes/YYYY-MM-DD-<slug>.md`** — durable write-up when the change needs more than a bullet (new capability, wire contract, limitation, or migration).
3. **`docs/README.md`** — add a row for each new `docs/changes/` note.

Do not ship a commit that changes product behavior or public docs without the changelog entry in the same commit (or the same PR). Pure typo/format-only fixes may skip a `docs/changes/` file but still get a one-line `CHANGELOG.md` note when the fix is user-visible.

Link the detailed note from the CHANGELOG section when one exists.
