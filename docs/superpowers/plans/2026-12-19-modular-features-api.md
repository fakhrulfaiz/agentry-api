# Modular features (API): bots optional Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The API can run with the `bots` feature off by configuration: no bot routes, tools or default bot, a capabilities endpoint, and tests that run per edition.

**Architecture:** A closed feature registry (`src/features.ts`) is resolved once at startup and injected as a `Features` object. Routes carry an optional `feature` tag and are filtered out of the route table when their feature is off; bot handler construction and the bot parts of session assembly go behind the same object. Code still ships; it is simply not mounted. Database migrations stay unconditional.

**Tech Stack:** TypeScript, Cordis plugin on DSH, Vitest, zod config, OpenAPI file `openapi/agentry.yaml`.

**Spec:** `/home/mffaiz/code/agentry-web/docs/superpowers/specs/2026-12-19-modular-features-design.md`

## Global Constraints

- Default is all features on; a deployment that sets nothing behaves exactly as before.
- Feature ids: closed list `FEATURE_IDS = ['bots']`; unknown ids in config or in `AGENTRY_FEATURES_DISABLE` fail startup with a named error.
- `AGENTRY_FEATURES_DISABLE` (comma-separated) wins over config `features.<id>`.
- Disabled-feature routes answer plain `404`.
- Shared code must not import bot modules (AGENTS.md, 2026-12-04): new seams depend on `Features`, never on `src/bots`-style modules.
- Migrations stay unconditional; no schema change.
- No code removal in this plan.
- Toolchain: `export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH DSH_ROOT=<the pinned DSH worktree> NODE_OPTIONS=--max-old-space-size=8192`; tests need Docker. Work on a branch from `develop` after the DSH pin bump is merged. Commit by explicit path as `fakhrulfaiz <fakhrulfaiz2003@gmail.com>`, no AI attribution, no push.
- CHANGELOG bullet (dated) for each behaviour change; update `AGENTS.md` and `openapi/agentry.yaml`.

## Review Focus

- A request to a bot route with `bots` off: 404, including `/agents/bots/computers`, `/agents/bots/:id/replays`, `/bot-departments`, `/rooms`.
- A chat started with `bots` off must not offer bot tools, must not create `agentry_bot`, and the `bots` tool-group setting on old saved agents must be ignored, not error.
- Saved agents, sessions and usage rows that already carry bot ids (nullable `bot_id`) must still list and load with `bots` off.
- The channel `/bots` command with `bots` off answers "not available", not a crash.
- A scheduled task whose target is a room must not crash the scheduler when rooms are off (reports the problem, skips delivery).

---

### Task 0: Release gate (before any other task; the user's condition 2026-12-19)

Nothing in this plan starts until everything already built is on `develop`, pushed, and released as a new version on GitHub. Ask the user before each push and each merge; none is pre-approved.

- [ ] **Step 1: The DSH pin bump is merged into `develop`** (branch `chore/dsh-0.3.0-rc.4`, review fixes included) and `agentry-sandbox`'s `images/dsh-runtime` has been rebuilt at `0.3.0-rc.4` (release order: the helper image first, then this API).
- [ ] **Step 2: `develop` is clean and green:** `git status --short` empty, `pnpm typecheck && pnpm test` pass (known flake: `tests/coding-git.spec.ts` under load).
- [ ] **Step 3: Version and notes:** set `package.json` `version` to `0.7.0` (minor: new feature work and a DSH pin bump since 0.6.0), turn the CHANGELOG `## Unreleased` content into `## 0.7.0 - <date>` with a new empty `## Unreleased` above it (the release workflow needs a `## <version>` section for its notes and fails the PR on an unchanged version).
- [ ] **Step 4: Push `develop`, open the `develop` → `main` pull request,** wait for CI, and hand the merge to the user. After the merge, confirm the tag `v0.7.0` and the GitHub Release exist (`gh release view v0.7.0`).
- [ ] **Step 5: Branch the feature work** from the updated `develop`.

### Task 1: Measure what removing bots breaks (throwaway)

**Files:**
- Create: `docs/changes/2026-12-19-bots-removal-measurement.md`

**Interfaces:**
- Produces: the exact list of non-bot files that fail to compile without bot files, used to scope Task 3.

- [ ] **Step 1: Make a throwaway worktree** `git worktree add ../dsh-agents-api-nobots -b spike/no-bots develop`.
- [ ] **Step 2: Delete the bot slice** there: files matching `src/**/bot*`, `src/**/room*`, `src/mount-bot-*.ts`, `src/gateway/{bots,rooms,bot-departments}.ts` and the replay routes file (find them with `grep -rl "isBotAgent\|BotRoutes\|RoomRoutes" src`), then run `pnpm typecheck` and record every error grouped by file.
- [ ] **Step 3: Write the note** with: the error count, the list of files outside the bot slice that fail and the import that breaks, and the tests that reference the removed files. Remove the worktree and branch (`git worktree remove --force ../dsh-agents-api-nobots && git branch -D spike/no-bots`).
- [ ] **Step 4: Commit** the note by path: `docs: measure what removing bots breaks`.

### Task 2: Feature registry and capabilities endpoint

**Files:**
- Create: `src/features.ts`, `src/gateway/features.ts`
- Modify: `src/index.ts` (Config schema near line 319 gets `features`; resolve at startup; pass `Features` to the gateway), `src/gateway.ts` (register route, accept `Features`), the reserved agent ids list in `src/gateway.ts`/`src/types.ts` wherever `'tools'`, `'presets'` are reserved (add `'features'`), `openapi/agentry.yaml`
- Test: `tests/features.spec.ts`, `tests/gateway-features.spec.ts`

**Interfaces:**
- Produces (`src/features.ts`):
  - `export const FEATURE_IDS = ['bots'] as const; export type FeatureId = (typeof FEATURE_IDS)[number]`
  - `export interface Features { enabled(id: FeatureId): boolean; list(): Record<FeatureId, { enabled: boolean }> }`
  - `export function resolveFeatures(input: { config?: Partial<Record<FeatureId, boolean>>; env?: string }): Features` (env is the raw `AGENTRY_FEATURES_DISABLE` value)
  - `export class FeatureConfigError extends Error`
- Wire: `GET /agents/features` → `{ object: 'agentry.features', data: { bots: { enabled: boolean } } }`.

- [ ] **Step 1: Write failing tests** (`tests/features.spec.ts`): `defaults to everything on`, `config false disables bots`, `env list disables bots and wins over config true`, `unknown id in env throws FeatureConfigError`, `unknown id in config throws FeatureConfigError`, `empty and whitespace env is ignored`. (`tests/gateway-features.spec.ts`): `GET /agents/features answers the registry for an authenticated owner`, `answers 401 without a key`, `an agent id "features" is rejected as reserved`.
- [ ] **Step 2: Run** `pnpm exec vitest run tests/features.spec.ts tests/gateway-features.spec.ts` → FAIL (module not found).
- [ ] **Step 3: Implement** `resolveFeatures`, the config field `features: z.object({ bots: z.boolean().default(true) }).default({})`, startup resolution in `src/index.ts` reading `process.env.AGENTRY_FEATURES_DISABLE`, and the route in `src/gateway/features.ts` mounted in `src/gateway.ts`.
- [ ] **Step 4: Run tests → PASS**, then `pnpm typecheck`, then `pnpm exec vitest run tests/openapi-contract.spec.ts` (add the path to `openapi/agentry.yaml` until it passes).
- [ ] **Step 5: Commit:** `feat: feature registry and GET /agents/features`.

### Task 3: Gate routes and handlers by feature

**Files:**
- Modify: `src/gateway.ts` (the `Route` type gets `feature?: FeatureId`; `routeTable()` and the route builder at lines about 813-848 and the replay routes tag bot routes `feature: 'bots'` and skip them when disabled; handler classes `botRoutes`, `roomRoutes`, `botDepartmentRoutes`, `replayRoutes` are created only when enabled), `src/gateway/sessions.ts` (rooms import used for scheduled-result delivery goes behind `Features`)
- Test: `tests/gateway-features.spec.ts` (extend), `tests/gateway-bots.spec.ts` and `tests/gateway-rooms.spec.ts` (still pass unchanged)

**Interfaces:**
- Consumes: `Features` from Task 2; the file list from Task 1.
- Produces: `Gateway` constructed with `features: Features` (default all on for tests that do not pass it).

- [ ] **Step 1: Write failing tests** in `tests/gateway-features.spec.ts`: `with bots off, GET /bots, POST /bots, GET /rooms, GET /bot-departments, GET /agents/bots/computers and GET /agents/bots/x/replays answer 404`, `with bots off, GET /agents and GET /agents/sessions still answer 200`, `with bots on (default) routeTable() equals the table from before this change` (snapshot the pattern list), `routeTable() with bots off contains no pattern starting /bots, /rooms, /bot-departments`.
- [ ] **Step 2: Run → FAIL.**
- [ ] **Step 3: Implement** tagging and filtering; keep route order (the comment about `computers` before `:bot_id` stays true). A scheduled delivery to a room with rooms off reports the problem through the existing problem channel and skips, it does not throw.
- [ ] **Step 4: Run** the new tests plus `tests/gateway-bots.spec.ts tests/gateway-rooms.spec.ts tests/gateway.spec.ts` → PASS.
- [ ] **Step 5: Commit:** `feat: bot routes and handlers follow the bots feature`.

### Task 4: Session assembly without bots

**Files:**
- Modify: `src/agent-setup.ts` (the six bot-module imports at lines about 18-35 and the bot tool mount at about 330 move behind an injected `BotMounters` object, `undefined` when bots are off), `src/builtin-agents.ts` (about line 70: no `agentry_bot` and no "Bots and departments" prompt section when off), `src/tool-groups.ts` (about line 193: the `bots` group is ignored when off), `src/channels/runtime.ts` (about lines 9-10 and 197-215: `/bots` command answers "Bots are not available" when off), `src/usage/service.ts` (the `bot` report group and per-bot limits are empty when off)
- Test: `tests/features-sessions.spec.ts`

**Interfaces:**
- Consumes: `Features`.
- Produces: `export interface BotMounters { mount(ctx: Context, input: SetupInput): Promise<void> }` in a new `src/bots-seam.ts` (the only module `agent-setup.ts` imports for bots; it is implemented by the existing bot modules and built only when enabled).

- [ ] **Step 1: Write failing tests** (`tests/features-sessions.spec.ts`): `a chat set up with bots off exposes no bot tools`, `the builtin agent list has no agentry_bot and its prompt has no bots section when off`, `an old saved agent with tool group bots on starts normally when bots are off`, `the channel /bots command answers "not available" when off`, `usage report has no bot group when off`, `a session row with a bot_id still lists and loads when off`, `agent-setup.ts imports no module under the bot slice` (a test that reads the file's import lines and fails if any matches the bot module names found in Task 1).
- [ ] **Step 2: Run → FAIL.** **Step 3: Implement** the seam; follow the Task 1 list for any other non-bot file that must change. **Step 4: Run** new tests, then `pnpm typecheck && pnpm test` (known pre-existing failures: `tests/sandbox-remote.spec.ts` when the helper image is stale). **Step 5: Commit:** `feat: session assembly without bots`.

### Task 5: Tests, OpenAPI and docs per edition

**Files:**
- Modify: `tests/openapi-contract.spec.ts` (and the drift check it uses) to compare the route table against the spec for each feature set; `.github/workflows/ci.yml` (second test run with `AGENTRY_FEATURES_DISABLE=bots`); `package.json` (script `test:no-bots`); `docker/README.md`, `README.md`, `AGENTS.md`, `CHANGELOG.md`

**Interfaces:**
- Consumes: Tasks 2 to 4.
- Produces: `pnpm test:no-bots` = the full suite with `AGENTRY_FEATURES_DISABLE=bots`, where bot-specific spec files are skipped by a single `describe.skipIf(features.enabled('bots') === false)` helper in `tests/support/features.ts` (`export const botsEnabled: boolean`).

- [ ] **Step 1: Write the helper and make the openapi test parameterised** so that with bots off every path tagged `Bots` or `Rooms` in `openapi/agentry.yaml` must be absent from `routeTable()` and every other path must be present.
- [ ] **Step 2: Run** `pnpm test:no-bots` and fix the specs that assume bots (use `botsEnabled`), listing each one changed in the commit message.
- [ ] **Step 3: Add the CI step, docs and CHANGELOG.** Document `features.bots` and `AGENTRY_FEATURES_DISABLE` in `docker/README.md`.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test && pnpm test:no-bots`. **Step 5: Commit:** `test: run the suite with and without bots`.
