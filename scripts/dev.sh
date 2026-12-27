#!/usr/bin/env bash
# Agentry API for development (DSH profile "agents") on http://127.0.0.1:3080.
# Every key comes from this repo's git-ignored .env (AGENTRY_DEV_KEY, AGENTRY_SANDBOX_URL/KEY, ...).
# Start Agentry Sandbox first (agentry-sandbox/scripts/dev.sh) when AGENTRY_SANDBOX_URL is set.
set -eo pipefail
export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export DSH_ROOT=${DSH_ROOT:-$HOME/code/dsh-pinned}

set -a; source "$ROOT/.env"; set +a
# Agents on this computer may not read the file with those keys.
export AGENTRY_PRIVATE_PATHS=${AGENTRY_PRIVATE_PATHS:+$AGENTRY_PRIVATE_PATHS:}$ROOT/.env
: "${AGENTRY_DEV_KEY:?set AGENTRY_DEV_KEY in $ROOT/.env}"
# Only the sandbox service needs its secret; keep it out of the API's environment. The admin key stays:
# the API's admin-only machine routes (/v1/agents/admin/...) use it.
unset AGENTRY_SANDBOX_SECRET

if [ -z "${AGENTRY_DATABASE_URL:-}" ]; then
  PGPASS=$(docker inspect agentry-postgres --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^POSTGRES_PASSWORD=//p')
  export AGENTRY_DATABASE_URL="postgres://agentry:${PGPASS}@127.0.0.1:55432/agentry"
fi
# DSH sends nothing to its makers (the Docker image has the same).
export DSH_TELEMETRY_DISABLED=${DSH_TELEMETRY_DISABLED:-1}
export AGENTRY_DEBUG_ERRORS=${AGENTRY_DEBUG_ERRORS:-1}

cd "$ROOT"
echo "Building @agentry/api ..."
pnpm build
cd "$DSH_ROOT"
# Names it answers to besides this computer's own (others get 403), as in docker/entrypoint.sh: containers call it by the default one.
TRUST=()
IFS=, read -ra NAMES <<< "${AGENTRY_TRUSTED_HOSTS:-host.docker.internal}"
for name in "${NAMES[@]}"; do TRUST+=(--trusted-host "${name// /}"); done
# --no-open: never open the DSH web page in a browser on start (user's decision 2026-12-05).
exec pnpm dsh --profile agents --no-open "${TRUST[@]}"
