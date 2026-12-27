# Configuration

Every field of the plugin, and the ways to sign in. In Docker you set [environment variables](../docker/README.md) instead.

## Fields

| Field                       | Default | Meaning                                                                                                   |
| --------------------------- | ------- | --------------------------------------------------------------------------------------------------------- |
| `auth.mode`                 | none    | Required. `production` verifies Keycloak tokens and forbids `devKey` and `apiKeys`; `apiKeys` accepts named keys from `auth.apiKeys` (plus Keycloak tokens when `keycloak` is set) and forbids `devKey`; `development` allows `devKey`, `keycloak`, or both and forbids `apiKeys` (local key or API keys are tried first, then Keycloak) |
| `auth.apiKeys[]`            | none    | Mode `apiKeys`: non-empty list of `{ name, owner, roles, hash }`; `name` unique, `roles` a non-empty subset of `agentry-user`/`agentry-admin`, `hash` = `sha256:` + 64 lowercase hex of the full key |
| `auth.keycloak.issuer`      | none    | Realm issuer URL; JWKS is read from `${issuer}/protocol/openid-connect/certs`                             |
| `auth.keycloak.audience`    | none    | Required token `aud`                                                                                      |
| `auth.keycloak.jwksTtlSeconds` | `600` | JWKS cache lifetime                                                                                       |
| `auth.keycloak.jwksCooldownSeconds` | `30` | Minimum seconds between JWKS refetches caused by an unknown `kid`; `0` refetches on every unknown `kid` |
| `auth.keycloak.algorithms` | `['RS256']` | Accepted JWS algorithms                                                                          |
| `auth.keycloak.clockToleranceSeconds` | `5` | Allowed clock skew for `exp`/`nbf`                                                          |
| `auth.devKey.key`           | none    | Fixed bearer key (development only)                                                                       |
| `auth.devKey.owner`         | none    | Owner id the key acts as                                                                                  |
| `auth.devKey.admin`         | `true`  | Grant `agentry-admin` to the key                                                                          |
| `prefix`                    | `/v1`   | URL prefix for every Agents API route                                                                     |
| `database.url`              | none    | Postgres (server edition); set this or `database.file`, not both. Postgres connection URL for agents, templates, environments, and the session index. The bundled patch reads it from `AGENTRY_DATABASE_URL` |
| `database.file`             | none    | SQLite database file (local edition, no Postgres); a relative path is under `DSH_HOME`. Created mode 0600; one process at a time. The bundled patch reads it from `AGENTRY_DATABASE_FILE` |
| `workspaces`                | none    | Required. Root of `<owner>/<session>/` session workspaces and `<owner>/<environment>/` local environments. A missing or blank value fails at load. The bundled patch reads it from `AGENTRY_WORKSPACES` |
| `uploads.dir`               | absent  | Staging directory for uploaded bytes, outside `workspaces`; startup fails when it cannot be written. Without it `POST /agents/files` answers 501. The bundled patch does not set it; add `uploads: { dir: … }` |
| `uploads.maxFileBytes` / `maxFilesPerMessage` / `maxMessageBytes` / `maxStagedBytesPerOwner` | 25 MiB / 10 / 50 MiB / 500 MiB | Upload limits; each is a positive integer and `maxMessageBytes`, `maxStagedBytesPerOwner` are at least `maxFileBytes` |
| `uploads.stagedTtlMinutes` / `sweepIntervalMinutes` | `1440` / `15` | A staged file that is not sent is removed after the TTL; the sweeper runs at start and every interval |
| `uploads.allowedMediaTypes` | PNG, JPEG, GIF, WebP, PDF, plain text, Markdown, CSV, TSV, JSON, ZIP, DOCX, XLSX, PPTX | Media types accepted at upload |
| `artifacts.*`               | absent  | Optional S3 artifact backend (`endpoint`, `bucket`, `prefix`, `region`, `accessKeyId`, `secretAccessKey`); off unless endpoint and credentials are set |
| `codebox`                   | —       | Rejected at load with `CodeboxDisabledError`, as are the `CODEBOX_BASE_URL` and `CODEBOX_API_KEY` env vars: Codebox environments are parked |
| `dataDir`                   | —       | Removed; rejected at load. Records live in Postgres                                                       |

The caller's owner is the token `sub`; roles come from `realm_access.roles` (`agentry-user`, `agentry-admin`). Missing or invalid credentials return 401 `unauthenticated` with `WWW-Authenticate: Bearer`; a principal holding neither `agentry-user` nor `agentry-admin` gets 403 `forbidden`. Tokens need `exp`, `sub`, and `typ: Bearer`. `/health` is unauthenticated. The bundled `cordis.patch.yml` runs in `development` mode with the key read from `AGENTRY_DEV_KEY`.

## What agents may not read

Agents that work on the API's own machine cannot read SSH and cloud keys, browser profiles, agents' sign-ins and Agentry's own data (`src/local/private-paths.ts`). `AGENTRY_PRIVATE_PATHS` adds folders and files, as full paths separated by `:` (`;` on Windows). Put the file with your server's keys there; `scripts/dev.sh` does it for this repository's `.env`.

The fence for commands needs bubblewrap on Linux (Claude Code's also `socat`), or macOS. In a container without user namespaces and on Windows, the file tools still refuse these paths and a command can read them: give agents a sandbox there.

## Auth modes

| Mode | Credentials | Use |
|---|---|---|
| `production` | Keycloak access tokens | Teams, SSO, the full VM stack |
| `apiKeys` | Named API keys, optionally plus Keycloak tokens | Simple self-hosting without Keycloak |
| `development` | One shared `devKey`, optionally plus Keycloak tokens | Local development only; never in production |

Keys look like `agk_` followed by 43 base64url characters. Config stores only `sha256:` hashes; revoke a key by removing its entry. Create one (nothing is written to disk; the key is printed once):

```sh
pnpm keys:create --name ci --owner ali          # add --admin for agentry-admin
```

Put the printed entry in the plugin config and switch the mode (the hash below is an example, not a real key):

```yaml
auth:
  mode: apiKeys
  apiKeys:
    - name: ci
      owner: ali
      roles: [agentry-user]
      hash: sha256:0000000000000000000000000000000000000000000000000000000000000000
```

Every agent, template, environment, and session route reads and writes only the caller's records; another owner's record answers 404, never 403. At startup the plugin applies the numbered migrations in `src/store/migrations/` and opens a connection pool. Until then, and for good after a failed migration or connection (logged as `StoreStartError`), `/v1` answers 503 `store_unavailable`. A database error during a request also answers 503 `store_unavailable`. After the store opens, sessions that were `in_progress` or `requires_action` at shutdown are resumed from their Session log, or marked `interrupted` with the reason in `last_error`; if the agent factory or session persistence is not available yet, recovery is skipped with a warning, rows are left untouched, and sessions resume lazily when an event is posted to them. MCP tool `headers` and stdio `env` values from `agent.tools` are stored in `agents.body` and `sessions.body` at rest (restart recovery re-mounts the tool with them) but are never returned: every response and SSE event shows those values masked as `***`, with names, `command`, and `args` unchanged (`src/redact.ts`). `POST /agents/{id}` rejects `tools` that contain a masked `***` value with 400 `bad_request`, so a client cannot overwrite a stored secret with the mask. Items, turns, and replayed events are read from the Session log through `sessionQuery`, so the profile must provide `sessionQuery` and `sessionPersistence` (the `dsh-base` bundle does).

## Channels

The optional Chat SDK gateway runs in this API process and supports the official and vendor-official platform adapter catalog. It starts when an adapter is configured. Agentry admins can save encrypted adapter options in Settings → Channels; the page also shows setup/status, creates pair codes and manages linked accounts. See [the channel setup guide](changes/2026-12-01-chat-sdk-channels.md).
