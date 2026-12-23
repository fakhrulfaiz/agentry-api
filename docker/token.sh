#!/bin/sh
# Makes the keys that .env still needs, and prints the one you sign in with.
# Safe to run again: a key that is there is never changed. Another file: sh token.sh path/to/.env
set -eu
here=$(cd "$(dirname "$0")" && pwd)
file=${1:-$here/.env}
SIGN_IN=AGENTRY_DEV_KEY
OTHERS="POSTGRES_PASSWORD AGENTRY_SECRETS_KEY"

[ -f "$file" ] || (umask 077 && cat "$here/agentry-api.env.example" > "$file")
value() { sed -n "s/^$1=//p" "$file" | tail -n 1 | tr -d ' \r'; }
# Fills the empty line of a key, or adds one.
fill() {
  new=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  if grep -q "^$1=" "$file"; then
    text=$(awk -v k="$1" -v v="$new" 'index($0, k "=") == 1 { $0 = k "=" v } { print }' "$file")
    printf '%s\n' "$text" > "$file"
  else
    printf '\n%s=%s\n' "$1" "$new" >> "$file"
  fi
  echo "Made $1" >&2
}

made=
[ -n "$(value $SIGN_IN)" ] || { fill $SIGN_IN; made=1; }
for name in $OTHERS; do
  # Only what this file has a line for: not every setup needs all of them.
  if grep -q "^$name=" "$file" && [ -z "$(value "$name")" ]; then fill "$name"; made=1; fi
done
# The Compose file also starts Agentry Sandbox with this profile, and both sides need its keys.
case ",$(value COMPOSE_PROFILES)," in
  *,sandbox,*) for name in AGENTRY_SANDBOX_KEY AGENTRY_SANDBOX_SECRET AGENTRY_SANDBOX_ADMIN_KEY; do
    [ -n "$(value $name)" ] || { fill $name; made=1; }
  done ;;
esac
[ -z "$made" ] || echo "Written to $file. Start the service, or start it again: docker compose up -d" >&2
[ -n "$(value DEEPSEEK_API_KEY)" ] || echo "Still empty: DEEPSEEK_API_KEY. Get one at https://platform.deepseek.com/api_keys" >&2
echo "Your token to sign in:" >&2
value $SIGN_IN
