#!/usr/bin/env bash
# List chat folders that nothing in the database mentions any more (left behind by deleted chats).
#   scripts/cleanup.sh            only lists them, with sizes
#   scripts/cleanup.sh --apply    moves them into ~/agentry-backups/removed-<time>/ (delete that when sure)
set -euo pipefail
DSH_HOME=${DSH_HOME:-$HOME/.dsh}
WORKSPACES=${AGENTRY_WORKSPACES:-$HOME/agentry-workspaces}
PG=${AGENTRY_PG_CONTAINER:-agentry-postgres}
apply=no
case "${1:-}" in
  "") ;;
  --apply) apply=yes ;;
  -h | --help) sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
esac

# Every session and environment id written anywhere in the database.
known=$(mktemp)
trap 'rm -f "$known"' EXIT
docker exec "$PG" sh -c 'pg_dump -U "$POSTGRES_USER" --data-only agentry' | grep -oE '(sess|env)_[0-9a-f]{32}' | sort -u > "$known"
# No ids at all means the dump failed or the database is empty: never treat everything as left over.
[ -s "$known" ] || { echo "No ids found in the database; nothing listed." >&2; exit 1; }

orphans=()
for dir in "$WORKSPACES"/*/*/ "$DSH_HOME"/sessions/*/; do
  dir=${dir%/}
  id=$(basename "$dir" | grep -oE '(sess|env)_[0-9a-f]{32}' | tail -1) || continue
  grep -qxF "$id" "$known" || orphans+=("$dir")
done

[ ${#orphans[@]} -gt 0 ] || { echo "Nothing left over."; exit 0; }
echo "${#orphans[@]} folders no longer mentioned in the database:"
du -sch "${orphans[@]}" | sort -h | tail -12
if [ "$apply" = no ]; then
  echo "Nothing was changed. Run with --apply to move them aside."
  exit 0
fi

umask 077
out=${AGENTRY_BACKUP_DIR:-$HOME/agentry-backups}/removed-$(date +%Y%m%d-%H%M%S)
for dir in "${orphans[@]}"; do
  to=$out${dir#"$HOME"}
  mkdir -p "$(dirname "$to")"
  mv -- "$dir" "$to"
done
echo "Moved to $out"
