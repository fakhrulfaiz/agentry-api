# Keys and tokens

A key is a password. Never put one in a chat, a picture or a repository.

## The key you sign in with

One command makes it when there is none, and prints it:

| Started with | Command |
|---|---|
| Docker | `sh token.sh`, in the folder `docker` |
| `scripts/dev.sh` | `pnpm show-token`, at the top of this repository |
| The Compose file of Agentry Web | `sh docker/token.sh path/to/.env`, with the `.env` beside that file |

1. Run the command, and copy the last line it prints.
2. Did it say that it **made** the token? Then start the API, or start it again.
3. Open Agentry Web, `http://localhost:3000` unless you changed it.
4. Paste the token and sign in. A program sends it as `Authorization: Bearer <token>` instead.

It is `AGENTRY_DEV_KEY` in the `.env`. The same token opens Agentry Web and the HTTP API, as the user `dev`, who is an admin. The command also makes the other passwords of the `.env` that are still empty.

Running it again changes nothing. **To get a new token**, empty the line `AGENTRY_DEV_KEY=`, run the command, and start the API again. The old one stops working.

The development key is for you alone. For more people, use [named keys or Keycloak](configuration.md#auth-modes). A named key looks like `agk_...` and is shown once, when `pnpm keys:create` makes it.

## Keys of models

### DeepSeek

1. Open [API keys at DeepSeek](https://platform.deepseek.com/api_keys) and sign in.
2. Make a key and copy it.
3. Write it into `.env` as `DEEPSEEK_API_KEY=...`, and start the API again.

The account needs a balance, or every message fails.

### OpenRouter, Anthropic and others

Add them in Agentry Web under **Settings**, **Models**; you must be an admin. They are for everybody who uses this server.

- **OpenRouter:** make a key under [Keys](https://openrouter.ai/settings/keys). It asks for a name and a credit limit: set one. The key is shown once.
- **Anthropic:** make a key in the [Claude Console](https://platform.claude.com/settings/keys).

## Other keys in `.env`

| Name | What it is | Where it comes from |
|---|---|---|
| `POSTGRES_PASSWORD` | The database's password | `token.sh` makes it before the first start. Keep it |
| `AGENTRY_SECRETS_KEY` | Locks the keys people store | `token.sh` makes it. When you change it, stored keys are lost |
| `AGENTRY_SANDBOX_KEY` | Lets the API use Agentry Sandbox | The same one as in the settings of Agentry Sandbox. With `COMPOSE_PROFILES=sandbox`, `token.sh` makes it |
| `AGENTRY_SANDBOX_ADMIN_KEY` | Opens the page of Agentry Sandbox | `token.sh` makes it, with that profile. [How to sign in there](https://github.com/fakhrulfaiz/agentry-sandbox/blob/develop/docs/keys.md#the-admin-key) |
| `AGENTRY_SANDBOX_SECRET` | Locks what Agentry Sandbox stores | `token.sh` makes it, with that profile. Never change it |
| `COMPOSIO_API_KEY` | Connected apps such as Gmail, for everybody | Your account at Composio. Optional |

## When a key does not work

| You see | What to do |
|---|---|
| 401 `unauthenticated` | Another key than the one the API started with. Print it again; look for a space at the end; start the API again after changing `.env` |
| 403, on every address | Not the key: the API does not know the name it was called by. Add it to [`AGENTRY_TRUSTED_HOSTS`](../docker/README.md) |
| 503 `store_unavailable` | Not the key: the database does not answer |
