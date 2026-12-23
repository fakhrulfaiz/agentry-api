# Agentry API

Run AI agents on your own server, and talk to them over HTTP. Agentry API adds an [OpenAI Agents API](https://developers.openai.com/api/docs/guides/agents-api)–compatible interface to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), so a client that already speaks `OpenAI-Beta: agents=v1` can use it.

- **Agents and chats:** save agents, open sessions, stream what happens, send follow-ups, cancel.
- **Tools with approval:** files, commands, browsers and MCP servers. A person is asked before something risky.
- **Sandboxes:** give a chat a computer of its own with [Agentry Sandbox](https://github.com/fakhrulfaiz/agentry-sandbox).
- **Your models:** DeepSeek, OpenRouter, Anthropic, or an address of your own.
- **Bots, schedules and channels:** agents that keep working, start at a set time, or answer in a chat app.

[Agentry Web](https://github.com/fakhrulfaiz/agentry-web) is the chat page for it.

## Start

You need [Docker](https://docs.docker.com/get-started/get-docker/) with Compose, and a [DeepSeek key](docs/keys.md#deepseek).

```sh
git clone https://github.com/fakhrulfaiz/agentry-api.git && cd agentry-api/docker
cp agentry-api.env.example .env
```

Fill in three lines of `.env`:

| Line | What to put there |
|---|---|
| `POSTGRES_PASSWORD` | A new password: `openssl rand -hex 24` |
| `AGENTRY_DEV_KEY` | The key you will sign in with. Make one up: `openssl rand -hex 32` |
| `DEEPSEEK_API_KEY` | Your [DeepSeek key](docs/keys.md#deepseek) |

```sh
docker compose up -d
curl http://127.0.0.1:3080/health
```

`{"ok":true,…}` means it runs. The first start takes some minutes, because it downloads the image. It only answers on this computer; [Docker](docker/README.md) tells how to put it behind a proxy, and what else can be set.

## Sign in

You sign in with your `AGENTRY_DEV_KEY`, in [Agentry Web](https://github.com/fakhrulfaiz/agentry-web) and in programs. Print it, in the folder with the `.env`, and paste it where the page asks:

```sh
sed -n 's/^AGENTRY_DEV_KEY=//p' .env
```

[Keys and tokens](docs/keys.md) tells what to do when it is empty or refused, and where to click to get the other keys.

## Use it

```sh
KEY=$(sed -n 's/^AGENTRY_DEV_KEY=//p' .env)
curl -N http://127.0.0.1:3080/v1/agents/sessions \
  -H "Authorization: Bearer $KEY" -H "OpenAI-Beta: agents=v1" -H "Content-Type: application/json" \
  -d '{"agent": {"model": "deepseek-chat"}, "input": "Say hello in three languages.", "stream": true}'
```

The answer comes as a stream of events. For an OpenAI SDK, set `baseURL` to `http://127.0.0.1:3080/v1` and use the same key. [HTTP API](docs/http-api.md) has the rest.

## Documentation

| | |
|---|---|
| [Keys and tokens](docs/keys.md) | Which keys there are, and where to click to get each |
| [Docker](docker/README.md) | Every setting, proxies, updates, building the image |
| [HTTP API](docs/http-api.md) | Sessions, approvals, files, schedules, connectors |
| [Routes](docs/routes.md) | The main routes in a table |
| [OpenAPI](openapi/agentry.yaml) | Every route, for making a client |
| [Configuration](docs/configuration.md) | Every field of the plugin, and the ways to sign in |
| [Sandboxes](docs/sandbox.md) | Giving chats a sandbox |
| [Backup](docs/backup.md) | Saving and restoring |
| [Development](docs/development.md) | Running it in a DeepSeek Harness of your own, building, testing, the code |
| [All documents](docs/README.md) and [changes](CHANGELOG.md) | Notes on each change |

## Status

It is experimental, and works with exactly one version of DeepSeek Harness, named in [`dsh.pin`](dsh.pin). The development key above is for one person or a trusted network; for more people use [named keys or Keycloak](docs/configuration.md#auth-modes).
