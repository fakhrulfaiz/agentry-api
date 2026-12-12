#!/usr/bin/env bash
# Back up everything Agentry keeps on this machine into ~/agentry-backups/<time>/ (guide: docs/backup.md).
#   scripts/backup.sh                 databases, chats, skills, uploads, published sites and keys
#   scripts/backup.sh --workspaces    also the chats' working folders (large)
# AGENTRY_BACKUP_DIR (default ~/agentry-backups), AGENTRY_BACKUP_KEEP (default 7 newest kept).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEST=${AGENTRY_BACKUP_DIR:-$HOME/agentry-backups}
KEEP=${AGENTRY_BACKUP_KEEP:-7}
DSH_HOME=${DSH_HOME:-$HOME/.dsh}
WORKSPACES=${AGENTRY_WORKSPACES:-$HOME/agentry-workspaces}
WEB=${AGENTRY_WEB_ROOT:-$ROOT/../agentry-web}
PG=${AGENTRY_PG_CONTAINER:-agentry-postgres}
case "${1:-}" in
  "" | --workspaces) ;;
  -h | --help) sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
esac

umask 077 # the copy holds keys
OUT=$DEST/$(date +%Y%m%d-%H%M%S)
mkdir -p "$OUT"

for db in $(docker exec "$PG" sh -c 'psql -U "$POSTGRES_USER" -d postgres -Atc "select datname from pg_database where datname in ('\''agentry'\'', '\''agentry_sandbox'\'')"'); do
  docker exec "$PG" sh -c "pg_dump -U \"\$POSTGRES_USER\" -Fc $db" > "$OUT/$db.dump"
done

# Chats, skills, attachments, settings and model keys; not the downloaded runtime, caches or logs.
tar -czf "$OUT/dsh.tar.gz" -C "$DSH_HOME" --exclude=./office-runtime --exclude=./cache --exclude=./logs --exclude=node_modules .
# Published sites, and the copies of files agents handed over.
for name in published kept; do
  [ -d "$WORKSPACES/.$name" ] && tar -czf "$OUT/$name.tar.gz" -C "$WORKSPACES" ".$name"
done
[ "${1:-}" = --workspaces ] && tar -czf "$OUT/workspaces.tar.gz" -C "$WORKSPACES" --exclude=node_modules .

# AGENTRY_SECRETS_KEY (in .env) is what opens the saved connector and Vault keys.
cp "$ROOT/.env" "$OUT/api.env"
[ -f "$WEB/.env.local" ] && cp "$WEB/.env.local" "$OUT/web.env.local"
[ -d "$WEB/.data" ] && tar -czf "$OUT/web-data.tar.gz" -C "$WEB" .data

# Keep the newest $KEEP backups (only folders named like ours).
ls -1d "$DEST"/????????-?????? | sort | head -n "-$KEEP" | while read -r old; do rm -rf -- "$old"; done
du -sh "$OUT"
