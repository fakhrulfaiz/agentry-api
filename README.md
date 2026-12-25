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
sh token.sh
```

This makes `.env` with new passwords and keys, and prints **your token to sign in**. Write your DeepSeek key into `.env`, after `DEEPSEEK_API_KEY=`. Then:

```sh
docker compose up -d
curl http://127.0.0.1:3080/health
```

`{"ok":true,…}` means it runs. The first start takes some minutes, because it downloads the image. It only answers on this computer; [Docker](docker/README.md) tells how to put it behind a proxy, and what else can be set.

## Sign in

You need your token in [Agentry Web](https://github.com/fakhrulfaiz/agentry-web) and in programs. Print it again at any time, in the folder `docker`, and paste the last line:

```sh
sh token.sh
```

In development, with `scripts/dev.sh`, it is `pnpm show-token` at the top of the repository. [Keys and tokens](docs/keys.md) tells how to get a new one, what to do when it is refused, and where to click for the other keys.

## Use it

```sh
KEY=$(sh token.sh)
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
| [Storage, logs and monitoring](docs/operations.md) | What is kept, deleting old chats, logs, tracing, Prometheus |
| [Development](docs/development.md) | Running it in a DeepSeek Harness of your own, building, testing, the code |
| [All documents](docs/README.md) and [changes](CHANGELOG.md) | Notes on each change |

## Status

It is experimental, and works with exactly one version of DeepSeek Harness, named in [`dsh.pin`](dsh.pin). The development key above is for one person or a trusted network; for more people use [named keys or Keycloak](docs/configuration.md#auth-modes).
