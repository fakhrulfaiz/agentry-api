# Chat SDK channel gateway

Agentry now embeds Vercel Chat SDK in the existing API process. The registry follows every official and vendor-official `platform` entry in Chat SDK's static adapter catalog, including messaging platforms, issue sources and browser transports. Install only the adapters you plan to configure. Telegram is the first live integration target.

## Configure an adapter

Channels start when an adapter is configured. An Agentry admin can enter adapter options in **Settings → Channels**; the API encrypts them with `AGENTRY_SECRETS_KEY`, stores them in Postgres, and starts the adapter immediately. Reads return only configured status and a credential suffix. Deployment configuration remains available for operators who prefer it.

```yaml
channels:
  enabled: true
  adapters:
    telegram:
      botToken: "${TELEGRAM_BOT_TOKEN}"
      secretToken: "${TELEGRAM_WEBHOOK_SECRET_TOKEN}"
      userName: "agentry_bot"
      webhookPath: "/channels/telegram"
```

For Telegram, open **Settings → Channels → Telegram → Add credentials** and enter the bot token in the guided form. Choose **Polling** for localhost development, or **Webhook** when the API has a public HTTPS endpoint and enter the webhook secret. The API encrypts the values and starts the adapter after saving. The JSON example below is for deployment configuration only:

```json
{
  "botToken": "your-bot-token",
  "secretToken": "your-webhook-secret",
  "userName": "agentry_bot"
}
```

The API needs `AGENTRY_SECRETS_KEY` to encrypt credentials. Values are sent through authenticated, CSRF-protected requests and are never displayed after saving. For other official and vendor-official adapters, the dashboard builds fields from Chat SDK's required variables, credential modes and optional settings. Constructor-only options remain available in an advanced JSON field when the adapter publishes them.

Install the pinned Chat SDK core, state adapter and the adapter package:

```sh
pnpm add chat@4.45.0 @chat-adapter/state-pg@4.45.0 @chat-adapter/telegram@4.45.0
```

For another registry adapter, replace `@chat-adapter/telegram` with that adapter's package. See its linked setup guide for required options and provider-side webhook setup. Vendor-maintained adapters have independent release versions. The API applies channel storage and Chat SDK Postgres state through migrations `0017-channels.sql` and `0018-channel-configs.sql` at startup.

For Telegram, expose `POST https://<your-api-host>/channels/telegram` publicly and set the bot webhook to that URL with the same secret token configured in the API. Telegram's Bot API webhook requires HTTPS. The API route is mounted by the existing API web server; no extra service is needed.

## Pair a platform account

1. Open **Settings → Channels** in Agentry Web.
2. Select a configured direct-message adapter or mention-driven source, choose the saved agent for that platform account (Agentry is the default), and create a pairing code.
3. Send `/pair CODE` in a direct message, or mention the bot and include `/pair CODE` in an issue/event thread within ten minutes.
4. Send a message; Agentry creates and keeps an owner-scoped session for that platform account using the selected agent. Re-pairing the same account with a different agent starts a new session on its next message; the earlier chat remains in history.

Pair codes are random, single-use, expire after ten minutes and are stored only as SHA-256 hashes. The pairing table has a unique `(provider, platform_user_id)` constraint, so a platform account can be linked to one Agentry owner at a time. Re-linking to another owner clears its old session association. Unlinking leaves the Agentry chat intact.

## API

- `GET /v1/agents/channels/catalog` lists supported official and vendor-official platform adapters and safe configured/enabled flags.
- `GET /v1/agents/channels/config` returns safe config status, never adapter options.
- `POST /v1/agents/channels/adapters/{provider}` saves encrypted options and applies the adapter immediately (admin only).
- `DELETE /v1/agents/channels/adapters/{provider}` removes dashboard-managed options and refreshes the runtime (admin only).
- `POST /v1/agents/channels/pair-codes` creates a one-time pairing code (`provider`, optional `agent_id`).
- `GET /v1/agents/channels` lists the caller's paired accounts.
- `DELETE /v1/agents/channels/{channel_id}` unlinks one of the caller's accounts.
- Each enabled adapter receives an exact public webhook route, default `/channels/{adapter}`; Chat SDK performs its adapter-specific verification.

Pairing identities never grant access to another owner's sessions. Approval buttons resolve through the existing Agentry approval bridge and verify the clicking platform user against the paired account. Platform credentials and raw pair codes are excluded from browser state, sessions, cards and logs. Chat SDK platform adapters configure bot/app integrations; this does not implement platform account login by QR. The Agentry pairing code links a platform user to an Agentry owner and selected agent after the bot itself is configured.

## Channel commands

- `/help` lists the commands available in a channel.
- `/status` reports the paired agent and current channel session state.
- `/new` starts a new session with the same selected agent; earlier sessions remain in Agentry history.
- `/agents` lists Agentry and the owner's saved agents; `/agent NAME` or `/agent ID` switches the paired account. The next message starts a fresh session with the chosen agent.
- `/pair CODE` links the platform account to Agentry.

Chat SDK delivers slash commands through its slash-command event API. Other channels can send the same commands as ordinary messages when their platform does not expose slash commands.

For Telegram, the API publishes the supported command names and descriptions through Bot API `setMyCommands` whenever the adapter starts. Telegram then offers them in the slash-command suggestions and command menu; the list contains command names, while `/agents` returns the owner's live agent list.

The API owns sessions and approvals; Chat SDK handles webhook parsing, platform delivery, cards, streaming and transport state. GitHub/GitLab/Linear-style sources are mention/thread integrations, not DMs. The Web adapter is catalogued but not pairable to an owner. Bots room/group routing is not part of this slice.
