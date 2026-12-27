# Agentry API in Docker

One image holds DeepSeek Harness at the pinned version (`dsh.pin`), this plugin (the `agents`
profile: `dsh-base`, `dsh-web-app`, `@agentry/api`, the plugin-market bundle) and the Office
runtime. No configuration is baked in.

**How it stays small (about 1.5 GB).** The build stage clones DeepSeek Harness at the tag and
builds it, because the plugin compiles against it and the Office runtime is prepared from its
scripts; that stage is thrown away. The image that ships installs DSH as published on npm
(`@deepseek-ai/dsh@<version>`, built packages only, the same release as the tag), the plugin from
its `npm pack` tarball with only its runtime dependencies, and the Office runtime. A copy of the
built source tree instead made it 3.2 GB.

## Run the published image

```bash
sh token.sh                          # makes .env with new keys, prints your token to sign in; then add DEEPSEEK_API_KEY
docker compose up -d                 # API on http://127.0.0.1:3080 (/v1, /health)
```

`compose.yaml`, `seccomp.json` and `agentry-api.env.example` are attached to every GitHub Release with `token.sh` (the
compose file pinned to that version) and live in this folder; keep them together. Compose reads `.env` for both services.

| Setting | |
|---|---|
| `POSTGRES_PASSWORD` | the bundled Postgres; letters and digits only. Or set `AGENTRY_DATABASE_URL` for another database (the image runs the server edition on Postgres; `AGENTRY_DATABASE_FILE` is the local edition's SQLite file, set instead of the URL, never both). |
| `AGENTRY_DEV_KEY` | the API key clients and Agentry Web users sign in with (owner `dev`) |
| `DEEPSEEK_API_KEY` | the model provider key (DSH reads provider keys from the environment) |
| `COMPOSIO_API_KEY` | optional; without it the Composio entry does not start (a startup warning) |
| `AGENTRY_SANDBOX_URL` / `AGENTRY_SANDBOX_KEY` | optional, both or neither: Agentry Sandbox |
| `AGENTRY_PUBLIC_URL` | optional: the public address behind a proxy |
| `AGENTRY_LINK_URL` | optional: the https address Agentry Link connects to, when it is not `AGENTRY_PUBLIC_URL`. With it the web app and people's computers can share one address: the proxy leads `/v1/computers` to this API and the rest to the web app. The name must be in `AGENTRY_TRUSTED_HOSTS`. Do not lead all of `/v1` there: published sites would share the web app's origin |
| `AGENTRY_TRUSTED_HOSTS` | optional, comma-separated names the API is reached by: the reverse proxy's name, `host.docker.internal`, Agentry Web's service name for the API. DSH answers 403 to any other `Host` (the entrypoint already trusts the container's hostname and address and the host of `AGENTRY_PUBLIC_URL`; an entry without a port matches any port) |
| `AGENTRY_FEATURES_DISABLE` | optional, comma-separated feature ids to switch off; today only `bots` (no bot, room, department or replay routes: they answer 404; no bot tools in chats; `GET /v1/agents/features` tells clients). The same switch in the plugin config is `features: { bots: false }`; the variable wins. An unknown id stops the server at start. Unset keeps everything on. |
| `AGENTRY_CODING_TOOLS` | optional: which agents people can connect (`claude-code,codex`); unset is every one, `off` is none |
| `AGENTRY_API_TAG`, `AGENTRY_API_PORT` | image tag (default `latest`), host port (default 3080) |

### Claude Code

Claude Code is not in the image. An admin opens Agentry, then Plugins, Connect agents, and presses **Install** (about
400 MB from Anthropic's npm package, kept in `/data`). Then each person signs in with their own Claude plan or gives an
Anthropic API key. Anthropic's rules for a plan sign-in are for the person's own use: when other people use your server,
let them use API keys.

In a chat with a sandbox it works in the sandbox. Without one it works in a locked room on the server (bubblewrap), and
`compose.yaml` allows that: `seccomp.json` is Docker's default list plus `clone`, `unshare`, `mount`, `umount2` and
`pivot_root`, AppArmor's Docker profile is off for this container, and all privileges are dropped. Ubuntu 23.10 and newer
also forbid it for the whole machine until `sysctl kernel.apparmor_restrict_unprivileged_userns=0`. Where the room cannot
be made, such a chat gets a sandbox. Claude Code answering as the chat itself needs the plugin `@agentry/brains`; see the
`Dockerfile` for building the image with it.

The data volume (`/data`) holds the DSH home (`/data/dsh`: profile, settings, Session logs),
workspaces (`/data/workspaces`) and uploads (`/data/uploads`). Keep it, and the Postgres volume,
across updates. Your own profile overrides go in `/data/dsh/profiles/agents/cordis.patch.yml`; the
image refreshes the other profile files on every start and never touches that one.

The server binds the container's own address (DSH rejects wildcard binds); the port is published on
`127.0.0.1` only because it serves plain HTTP. For other machines, put a TLS reverse proxy in front
and set `AGENTRY_PUBLIC_URL`; the proxy must send the public name as `Host`, which the entrypoint trusts for you (list any other name in `AGENTRY_TRUSTED_HOSTS`).

**Agentry Web** on the same machine reaches it at `http://host.docker.internal:3080`; add `host.docker.internal` to `AGENTRY_TRUSTED_HOSTS`, or every call answers 403.

**Agentry Sandbox** works from the container too: set `AGENTRY_SANDBOX_URL` (e.g.
`http://host.docker.internal:3090` for the service on this machine) and `AGENTRY_SANDBOX_KEY`.
To run the service from this compose file as well (Linux Docker host), set `COMPOSE_PROFILES=sandbox`
in `.env` plus `AGENTRY_SANDBOX_SECRET` (at least 32 bytes, keep it stable) and optionally
`AGENTRY_SANDBOX_ADMIN_KEY`: it starts `ghcr.io/fakhrulfaiz/agentry-sandbox-service` and its own Postgres
database (`sandbox-postgres`, volume `sandbox-postgres-data`, same `POSTGRES_PASSWORD`). The service
container mounts `/var/run/docker.sock` (it creates the sandbox containers; the sandboxes never get the
socket) and uses the host network, so it listens on port 3090 of the host (`AGENTRY_SANDBOX_HOST=127.0.0.1`
keeps it off other interfaces, but then the API container cannot reach it; keys are required either way).
Why the socket is acceptable: the agentry-sandbox `docker/README.md`.
Nothing is shared on disk: each sandbox keeps its workspace in its own Docker volume, mounted
inside the sandbox at the API's path name, and every file goes through envd.

The sandbox runtime needs DSH's SSH-family packages (`dsh-ssh`, `dsh-fs-ssh`, `dsh-subprocess-ssh`, `dsh-sandbox-ssh`), which `@deepseek-ai/dsh` does not ship; the Dockerfile unpacks them at the pinned version into DSH's `node_modules` and links the plugin's `@deepseek-ai` to DSH's, so there is one copy of each. A new import of such a package in `src/sandbox` needs the Dockerfile's list extended (`tests/dockerfile-sandbox-packages.spec.ts` checks it).

## Build it yourself

```bash
docker build --build-arg DSH_TAG=$(cat dsh.pin) -t agentry-api .
```

The build clones DeepSeek Harness (public) at the tag and Agentry Sandbox (public, `SANDBOX_REF`,
default `main`) for its client, and takes about 8–12 minutes the first time (the DSH layers are
cached after, locally and in CI through the GitHub Actions cache). `dsh.pin` must name a version
that is also published on npm (`dsh-v0.3.0-rc.4` → `@deepseek-ai/dsh@0.3.0-rc.4`).

## CI

`.github/workflows/ci.yml` builds the image on pushes to `develop` and on pull requests to `main`
(plus the "version not yet released" check). `publish.yml` releases on merge to `main`: the image to
`ghcr.io/fakhrulfaiz/agentry-api` (`<version>-<sha>`, `<version>`, `latest`), the tag `v<version>`
and a GitHub Release with this folder's compose file and settings template.

The API is built against agentry-sandbox `develop` on develop and `main` for PRs and releases, CI resolves that branch to its commit (`git ls-remote`) and passes it as `SANDBOX_SHA`, so the cached clone layer can't serve a stale sandbox client. Release agentry-sandbox to main before the API when the API needs new sandbox client features.
