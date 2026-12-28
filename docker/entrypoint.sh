#!/bin/sh
# Places the `agents` profile on the data volume (image-owned files refreshed on every start,
# your cordis.patch.yml kept), then boots DeepSeek Harness with the Agentry API on the
# container's own address (DSH rejects wildcard binds).
set -eu
profile="$DSH_HOME/profiles/agents"
mkdir -p "$profile/node_modules/@agentry" "$AGENTRY_WORKSPACES" "$AGENTRY_UPLOADS_DIR"
cp /opt/agentry/profile/package.json /opt/agentry/profile/cordis.yml /opt/agentry/profile/pnpm-workspace.yaml "$profile/"
[ -f "$profile/cordis.patch.yml" ] || cp /opt/agentry/profile/cordis.patch.yml "$profile/"
ln -sfn /opt/agentry-plugin/node_modules/@agentry/api "$profile/node_modules/@agentry/api"
# The brain plugin, in an image that was built with it. Only its core, by a row of our own: as a bundle it would also bring
# its own Claude Code, with one sign-in for everybody.
brains=/opt/agentry-plugin/node_modules/dsh-cli-agents
rm -f "$profile/node_modules/dsh-cli-agents" "$profile/node_modules/dsh-brains" "$profile/node_modules/@agentry/brains" "$profile/brains.patch.yml"
if [ -d "$brains" ]; then
  ln -s "$brains" "$profile/node_modules/dsh-cli-agents"
  node -e 'const f = process.argv[1], p = JSON.parse(fs.readFileSync(f)); p.dependencies["dsh-cli-agents"] = "link:" + process.argv[2]; fs.writeFileSync(f, JSON.stringify(p, null, 2))' "$profile/package.json" "$brains"
  printf -- "- insert:\n    - id: cli-agents\n      name: 'dsh-cli-agents'\n" > "$profile/brains.patch.yml"
fi

# The bundled Postgres (docker/compose.yaml): build the URL from its parts unless one is given.
if [ -z "${AGENTRY_DATABASE_URL:-}" ] && [ -n "${POSTGRES_PASSWORD:-}" ]; then
  db_user=${POSTGRES_USER:-agentry}
  db_secret=$POSTGRES_PASSWORD
  db_where="${POSTGRES_HOST:-postgres}:${POSTGRES_PORT:-5432}/${POSTGRES_DB:-agentry}"
  AGENTRY_DATABASE_URL="postgres://$db_user:$db_secret@$db_where"
  export AGENTRY_DATABASE_URL
fi
: "${AGENTRY_DATABASE_URL:?set AGENTRY_DATABASE_URL (postgres://<user>:<password>@<host>:<port>/<database>), or POSTGRES_PASSWORD with POSTGRES_HOST}"
: "${AGENTRY_DEV_KEY:?set AGENTRY_DEV_KEY (the API key clients and Agentry Web sign in with)}"

host=${AGENTRY_BIND_HOST:-$(hostname -i | awk '{print $1}')}
set -- --profile agents
[ -f "$profile/brains.patch.yml" ] && set -- "$@" --patch "$profile/brains.patch.yml"
set -- "$@" --no-open --host "$host" --port "$PORT"
[ -n "${AGENTRY_PUBLIC_URL:-}" ] && set -- "$@" --public-url "$AGENTRY_PUBLIC_URL"

# DSH's Host fence answers 403 to any Host that is not loopback, the bind address or a --trusted-host
# (an advertised --public-url does not count). Trust: this container's hostname and address (the
# HEALTHCHECK and peers on the Docker network), the host of AGENTRY_PUBLIC_URL, and everything in
# AGENTRY_TRUSTED_HOSTS (comma-separated: reverse proxy name, host.docker.internal, Agentry Web's
# name for the API). An entry without a port matches any port.
trust_list="$(hostname),$host"
if [ -n "${AGENTRY_PUBLIC_URL:-}" ]; then
  pub=${AGENTRY_PUBLIC_URL#*://}; pub=${pub%%/*}
  trust_list="$trust_list,$pub"
fi
trust_list="$trust_list,${AGENTRY_TRUSTED_HOSTS:-}"
old_ifs=$IFS; IFS=,
for t in $trust_list; do
  t=$(printf '%s' "$t" | tr -d ' ')
  [ -n "$t" ] && set -- "$@" --trusted-host "$t"
done
IFS=$old_ifs
exec dsh "$@"
