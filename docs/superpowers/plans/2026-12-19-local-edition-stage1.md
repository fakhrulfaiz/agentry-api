# Local edition, Stage 1 (API): SQLite store, local sign-in, polling channels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The API can start with no Postgres: a SQLite file as its database, one fixed local owner, no Composio row, and Telegram long polling with channel state off Postgres; the server edition is unchanged.

**Architecture:** `database` config becomes `{ url } | { file }`. `openStore` picks the Postgres store or the SQLite store (spike commit `ca5869c` on `spike/sqlite-store`: a `pg`-compatible adapter over `node:sqlite` plus `schema.sql`). Channel runtime takes a state adapter instead of opening its own Postgres pool. A "local" profile patch sets the auth block and drops the Composio row.

**Tech Stack:** TypeScript, `node:sqlite` (Node 24, no flag), Cordis plugin on DSH, Vitest, zod config.

**Spec:** `/home/mffaiz/code/agentry-web/docs/local-desktop-agentry.md` (storage, auth and channels sections); findings `/home/mffaiz/code/agentry-web/docs/changes/2026-12-19-sqlite-store-spike.md` and `2026-12-19-local-launcher-stage0.md`; decision: bots are always part of the local edition (backlog, 2026-12-19).

## Global Constraints

- Server edition unchanged: `database.url` (Postgres) still works exactly as before; a config with neither or both of `url` and `file` fails startup with a named error.
- Migrations: Postgres keeps its 37 numbered migrations; SQLite gets `schema.sql` (first install) plus a numbered upgrade runner (`schema_version` table); a SQLite file from an older schema version is upgraded forward, never recreated.
- No native add-ons; `node:sqlite` only. File is created with mode 0600 in a directory created 0700.
- Local owner: one fixed owner id `local`; the key is generated per install and stored outside the database; never logged.
- Channels: Telegram `mode: 'polling'` needs no `secretToken` (already accepted); other channels stay webhook-only and are listed as unavailable in the local edition.
- Shared code must not import bot modules; no AI attribution; commit by explicit path as `fakhrulfaiz <fakhrulfaiz2003@gmail.com>`; work on branch `feat/local-edition-stage1` from `develop`; no push.
- Toolchain: `export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH DSH_ROOT=/home/mffaiz/code/dsh-pinned NODE_OPTIONS=--max-old-space-size=8192`; Postgres tests use Testcontainers (own temporary container only; never the owner's `agentry-postgres`, ports 3000/3080/3090 or the live Telegram bot).
- CHANGELOG dated bullets, update `AGENTS.md`, `docker/README.md` and `openapi/` only if the wire changes (it does not).

## Review Focus

- A SQLite file written by an earlier build opens in a newer build (upgrade steps run once, idempotently) and an unknown newer `schema_version` refuses to open with a named error.
- Two API processes on the same SQLite file: the second fails with a clear "database is locked/in use" error rather than corrupting or hanging.
- Crash safety: killing the process mid-write leaves the file openable (WAL mode, `synchronous=NORMAL` or stricter).
- A Telegram channel config saved with `mode: 'polling'` survives restart and polls again; with no network it retries without crashing the API.
- Local sign-in: a wrong or missing key answers 401; the generated key file is 0600 and not in config files committed anywhere.

---

### Task 1: Bring the SQLite store onto the feature branch and make it the real thing

**Files:**
- Create: `src/store/sqlite/migrate.ts`, `src/store/sqlite/open.ts`
- Modify: `src/store/sqlite-store.ts`, `src/store/sqlite/schema.sql` (stays the v1 schema), `tsdown.config.ts` (copy `schema.sql` into the build), `src/store/postgres.ts` only if the spike left a needed hook
- Test: `tests/sqlite-store-extra.spec.ts` (extend), `tests/sqlite-migrate.spec.ts`

**Interfaces:**
- Produces: `export function openSqliteStore(file: string): Promise<Store>` in `src/store/sqlite/open.ts` (creates the directory 0700 and file 0600, sets `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, runs `migrateSqlite`); `export const SQLITE_SCHEMA_VERSION: number` and `export function migrateSqlite(db: DatabaseSync): void` in `migrate.ts` (an ordered array `UPGRADES: { version: number; sql: string }[]`, empty for v1; throws `StoreVersionError` when the file's version is newer than the code).

- [ ] **Step 1:** Create the branch from `develop` and cherry-pick `ca5869c` (`git cherry-pick ca5869c`); resolve conflicts if any.
- [ ] **Step 2: Write failing tests:** `a new file gets the v1 schema and schema_version 1`, `reopening the same file keeps the data`, `a file with a newer schema_version refuses to open (StoreVersionError)`, `a second open of a locked file fails with a named error within busy_timeout`, `the file mode is 0600`, plus the existing 54 shared contract cases still pass for SQLite.
- [ ] **Step 3: Implement** `open.ts` and `migrate.ts` as above; the spike's in-memory test constructor stays for tests.
- [ ] **Step 4: Run** `pnpm exec vitest run tests/store.spec.ts tests/sqlite-store-extra.spec.ts tests/sqlite-migrate.spec.ts` → PASS; `pnpm typecheck`.
- [ ] **Step 5: Commit:** `feat: SQLite store opens and upgrades a database file`.

### Task 2: `database.file` config and store selection

**Files:**
- Modify: `src/index.ts` (the `database` zod object near line 401, `ResolvedConfig.database`, `openStore(...)` near line 682 and the channel call near line 699), the `openStore` helper it uses, `docker/README.md`, `README.md`
- Test: `tests/config-database.spec.ts`

**Interfaces:**
- Produces: `database: { url: string } | { file: string }` in `ResolvedConfig` (exactly one); env `AGENTRY_DATABASE_FILE` is the file form (`AGENTRY_DATABASE_URL` keeps working; both set is an error).

- [ ] **Step 1: Write failing tests:** `url only selects Postgres`, `file only selects SQLite`, `neither fails with a named error`, `both fail with a named error`, `AGENTRY_DATABASE_FILE resolves to the file form`, `a relative file path resolves against the DSH home`.
- [ ] **Step 2: Run → FAIL. Step 3: Implement** the config union and `openStore` dispatch. **Step 4: Run** the new spec plus `pnpm typecheck`. **Step 5: Commit:** `feat: database.file selects the SQLite store`.

### Task 3: Channel state off Postgres, Telegram polling

**Files:**
- Modify: `src/channels/runtime.ts` (about lines 309-323: take a `state` adapter from the caller instead of `createPostgresState` on its own pool), `src/index.ts` (about line 699: pass Postgres state for the Postgres edition, the SQLite state for the file edition), new `src/channels/sqlite-state.ts`
- Test: `tests/channels-state.spec.ts`, `tests/channels-telegram-polling.spec.ts`

**Interfaces:**
- Consumes: the state-adapter shape `createPostgresState` returns (read `@chat-adapter/state-pg` types); `startChannelRuntime({ ..., state })`.
- Produces: `export function createSqliteState(db: DatabaseSync): <same state adapter type>` backed by the five `chat_state_*` tables (add them to `schema.sql` as v1 if the spike's schema lacks them).

- [ ] **Step 1: Write failing tests:** `thread subscriptions survive closing and reopening the SQLite file`, `a queued message is dequeued once`, `the Postgres edition still creates its own pool state` (existing behaviour unchanged), `a channel saved with mode polling and no secretToken starts a polling Telegram adapter` (fake the network), `a polling failure is retried and does not throw out of the runtime`.
- [ ] **Step 2: Run → FAIL. Step 3: Implement** the adapter by porting the five `chat_state_*` operations of the Postgres adapter; keep unsupported channels (webhook-only) reported as unavailable when the edition has no public address (a boolean `publicWebhooks` input, default true; false in the local profile).
- [ ] **Step 4: Run** the new specs and `tests/channels*.spec.ts` → PASS. **Step 5: Commit:** `feat: channel state on SQLite and Telegram polling in the local edition`.

### Task 4: Local profile and sign-in

**Files:**
- Create: `profiles/local.patch.yml` (or the repo's existing profile-patch location; follow how `cordis.patch.yml` and the `agents` profile are built, read `scripts/dev.sh` and the Stage 0 launcher `~/code/agentry-web/scripts/local-launch.sh`), `src/local/bootstrap.ts`
- Modify: `cordis.patch.yml` only if the profile needs a new row, `docs/`
- Test: `tests/local-bootstrap.spec.ts`

**Interfaces:**
- Produces: `export function ensureLocalKey(dir: string): { key: string; hash: string; created: boolean }` (generates `agk_…` once, writes it to `<dir>/local-key` with mode 0600, returns the `sha256:` hash used in the `apiKeys` auth entry); the local profile sets auth to `apiKeys` with one key named `local` (owner `local`), `database.file` default `<DSH home>/agentry.db`, the Composio MCP row disabled, `publicWebhooks` off, sandbox off unless configured, and `AGENTRY_FEATURES_DISABLE` honored.

- [ ] **Step 1: Write failing tests:** `ensureLocalKey creates the key once and returns the same one after`, `the key file is mode 0600`, `the hash verifies with the apiKeys authenticator and owner is local`, `a wrong key gets 401`.
- [ ] **Step 2: Run → FAIL. Step 3: Implement** the bootstrap and the profile; verify the profile boots without `COMPOSIO_API_KEY` (the Stage 0 finding: the `mcp-composio` row failed validation without the key).
- [ ] **Step 4: Run** the new spec and `pnpm typecheck`. **Step 5: Commit:** `feat: local profile with generated key and no Composio row`.

### Task 5: Launcher without Postgres and a live run

**Files:**
- Modify: `/home/mffaiz/code/agentry-web/scripts/local-launch.sh` (a `--sqlite` default: no Postgres container; the key printed from `ensureLocalKey`), `/home/mffaiz/code/agentry-web/docs/backlog.md` (mark Stage 1 pieces), `/home/mffaiz/code/dsh-agents-api/CHANGELOG.md`, `AGENTS.md`
- Test: manual live run recorded in `/home/mffaiz/code/agentry-web/docs/changes/2026-12-19-local-stage1.md` (not committed by the implementer)

- [ ] **Step 1: Update the launcher** so the local edition starts the API with `database.file` (throwaway data dir) and the web server, with no Docker at all; keep a `--postgres` flag for the old behaviour.
- [ ] **Step 2: Run it** with its own ports and data dir; verify login (200 with the key, 401 with a wrong one), `GET /agents/features`, create an agent and a session through the web proxy API, restart the launcher on the same data dir and see the agent still listed; measure idle RSS of the API and web after 2 minutes. Do not start any channel with a real token.
- [ ] **Step 3: Run** `pnpm typecheck && pnpm test && pnpm test:no-bots` in the API repo. **Step 4: Commit** API CHANGELOG/AGENTS.md (`docs: local edition Stage 1`) and the web repo's launcher change (`scripts: launcher runs without Postgres`).
