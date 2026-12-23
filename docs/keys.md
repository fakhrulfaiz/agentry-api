# Keys and tokens

A key is a password. Never put one in a chat, a picture or a repository.

## The key you sign in with

It is `AGENTRY_DEV_KEY`, a value you made up yourself in `.env`. The same key opens [Agentry Web](https://github.com/fakhrulfaiz/agentry-web) and the HTTP API. It acts as the user `dev`, who is an admin.

1. Print it, in the folder with the `.env`:

   ```sh
   sed -n 's/^AGENTRY_DEV_KEY=//p' .env
   ```

   | Started with | That folder |
   |---|---|
   | Docker | `docker/`, or where your `compose.yaml` is |
   | `scripts/dev.sh` | The top of this repository |
   | The Compose file of Agentry Web | Where that file is |
2. Open Agentry Web, `http://localhost:3000` unless you changed it.
3. Paste the key and sign in. A program sends it as `Authorization: Bearer <key>` instead.

**Nothing is printed?** Make a key with `openssl rand -hex 32`, write it into `.env` as `AGENTRY_DEV_KEY=...`, and start the API again. To change the key, do the same with a new one; the old one stops working.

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
| `POSTGRES_PASSWORD` | The database's password | Make it up before the first start: `openssl rand -hex 24`. Keep it |
| `AGENTRY_SECRETS_KEY` | Locks the keys people store | Make it up: `openssl rand -base64 48`. When you change it, stored keys are lost |
| `AGENTRY_SANDBOX_KEY` | Lets the API use Agentry Sandbox | Make it up, and give both services the same one |
| `AGENTRY_SANDBOX_ADMIN_KEY` | Opens the page of Agentry Sandbox | Make it up. [How to sign in there](https://github.com/fakhrulfaiz/agentry-sandbox/blob/develop/docs/keys.md#the-admin-key) |
| `AGENTRY_SANDBOX_SECRET` | Locks what Agentry Sandbox stores | Make it up, at least 32 characters, and never change it |
| `COMPOSIO_API_KEY` | Connected apps such as Gmail, for everybody | Your account at Composio. Optional |

## When a key does not work

| You see | What to do |
|---|---|
| 401 `unauthenticated` | Another key than the one the API started with. Print it again; look for a space at the end; start the API again after changing `.env` |
| 403, on every address | Not the key: the API does not know the name it was called by. Add it to [`AGENTRY_TRUSTED_HOSTS`](../docker/README.md) |
| 503 `store_unavailable` | Not the key: the database does not answer |
