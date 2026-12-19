# Local edition, Stage 1: SQLite store, local sign-in, polling channels (2026-12-19)

The API can run on one machine with no Postgres. The server edition is unchanged.

## What changed

- **Config.** `database` is `{ url } | { file }`; exactly one. `AGENTRY_DATABASE_URL` / `AGENTRY_DATABASE_FILE` feed the bundled patch; blank counts as unset. A relative `file` resolves against `DSH_HOME` (default `~/.dsh`).
- **SQLite store.** `src/store/sqlite/open.ts` opens the file (directory 0700, file 0600, WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, `locking_mode=exclusive`), `migrate.ts` applies `schema.sql` (version 1) and the numbered `UPGRADES` list, inside one transaction. `schema_version` newer than the build: `StoreVersionError`. Another process holding the file: `StoreLockedError` after the busy timeout. The Postgres store files run on SQLite through `pg-compat.ts` (a `pg.Pool` look-alike over `node:sqlite`); the shared 54-case store contract runs against SQLite. The build copies `schema.sql` to `lib/sqlite/`.
- **Channels.** `startChannelRuntime` takes a Chat SDK `state` adapter from the caller (`createSqliteState`, five `chat_state_*` tables in the v1 schema) or a Postgres URL as before. `publicWebhooks` (false for the SQLite edition unless `AGENTRY_PUBLIC_WEBHOOKS=1`) starts only adapters that work without a webhook (`worksWithoutWebhook`: Telegram with `mode: 'polling'`), registers no webhook route for them, and logs the rest as unavailable. Saving Telegram without a public address defaults `mode` to `polling`; any other adapter answers 400. The channel catalog gains the optional `available: false`.
- **Local sign-in.** `ensureLocalKey(dir)` makes `agk_...` once and keeps it in `<dir>/local-key` (0600, written then renamed); `scripts/local-key.ts <dir>` prints `KEY=` and `HASH=` for a launcher. `profiles/local.patch.yml` is the profile patch: one `apiKeys` entry (owner `local`, roles user and admin), no Composio row, no channels from config. It repeats the base patch's `agents-api` config because an id-targeted patch replaces the whole `config` (a test keeps the key lists in step).

## Limits

- Two writers to the one connection: the SQLite channel state writes on the same connection as the store, outside the store's lock, so a channel write that lands between a store transaction's `begin` and `commit` joins that transaction.
- No automated test hits Telegram; the retry after a failed start is the existing backoff in `src/index.ts`.
- `DSH_ROOT/.env` is read by DSH for every variable the environment does not define; a launcher must define those names (empty) so none of the real install's values reach a throwaway API (`scripts/local-launch.sh` does).
