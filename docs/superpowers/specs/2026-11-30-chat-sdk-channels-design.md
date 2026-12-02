# Chat SDK channels in Agentry API

Date: 2026-11-30  
Status: implemented; Telegram live check pending

## Intent and architecture

Agentry embeds Vercel Chat SDK in the existing `@agentry/api` process. Chat SDK supplies platform webhook verification, event normalization, message delivery, cards and transport state. Agentry remains authoritative for owners, agents, sessions, approvals and Postgres records. There is no separate gateway service or web-only plugin.

The registry follows Chat SDK's `chat/adapters` static catalog entries with `type: 'platform'`, covering official and vendor-official platform adapters. Community packages can be added when their package, factory export, auth behavior and webhook behavior are reviewed. Telegram is the first live verification target; it is not a Telegram-only implementation.

DM platforms use owner-scoped pairing to connect a platform user to an Agentry session. Mention-driven issue sources such as GitHub, GitLab and Linear use the same pairing command in a thread. The Web adapter is listed as a transport capability but is not owner-pairable. Platform feature differences remain visible in the catalog; unsupported direct-message behavior is not implied for issue sources.

## Decisions

| Area | Decision |
|---|---|
| Process | Embed in `@agentry/api`; no separate service. |
| Persistence | Use Chat SDK Postgres state and API-owned binding/pair-code tables in the existing database. |
| Dependencies | Dynamically import only configured packages; channels are off by default. |
| Platform scope | All `platform` entries in the installed Chat SDK static catalog (official and vendor-official); community adapters require review. |
| Credentials | Agentry admins configure deployment-wide adapter options in Settings. The API encrypts the complete option object with `secrets.key`; status reads expose configured state and a suffix only. |
| Ownership | A single-use, ten-minute pair code associates `(provider, platform_user_id)` with an authenticated API owner. |
| Session routing | A binding creates or resumes an owner-scoped Agentry session. |
| Approvals | Chat SDK action cards call the existing Agentry approval bridge after checking the clicking platform identity. |
| Web UI | Settings → Channels lists the catalog, configures adapters, creates pair codes and manages linked accounts. Adapter changes rebuild Chat SDK immediately. |
| Bots | Bot rooms and group routing remain a separate follow-up; no channel route is a bot-room route today. |

## Configuration and lifecycle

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

`channels.enabled` must be true and at least one registry adapter enabled before runtime packages are imported. Each adapter's options are passed to its documented factory. Missing adapter packages fail startup with the package name and install guidance. Webhook paths are exact and mounted only for configured adapters; Chat SDK retains each adapter's verification behavior.

The API migrations own `channel_bindings`, `channel_pairing_codes`, and the Chat SDK PostgreSQL state tables (`0017-channels.sql`). Raw pair codes are returned once and stored as hashes. The unique provider/user binding moves to the new owner atomically when paired again and drops its previous session association.

## Routes and message flow

Authenticated routes under `/v1/agents/channels` expose the safe adapter catalog and config status, allow admins to save/remove encrypted adapter options, list owner bindings, issue pair codes and unlink bindings. Saving or removing config rebuilds the Chat SDK instance and exact webhook routes in place. Public webhook paths are `/channels/{adapter}` by default, outside bearer authentication and subject to adapter-specific webhook verification.

Inbound messages first attempt `/pair CODE` (optionally prefixed by a platform mention). An unpaired identity receives instructions without selecting an owner. A paired identity resumes its owned live session or creates a new one, submits the message through the existing input path, and receives streamed assistant text. Approval actions route through the existing approval bridge and are ignored unless the action user matches the binding.

Chat SDK state is transport state only; it never grants Agentry ownership. Agentry access tokens and platform credentials are not put in browser data, channel messages, cards or logs.

## Verification and remaining work

Unit coverage includes configuration resolution, catalog membership, owner-safe binding lifecycle, single-use and expiry behavior, OpenAPI drift, and web proxy/client behavior. Typecheck and focused tests have passed during implementation.

Pending live check: configure Telegram credentials in Settings → Channels and the public webhook URL, pair one test account, exchange messages, verify session reuse, and exercise an approval button. No live credentials are stored in this repository. After Telegram, exercise additional adapters individually because their credentials, webhook setup and feature support differ.

## Out of scope

- Bot room/group routing, handoff and room membership.
- Editing adapter credentials without an `agentry-admin` role and configured `secrets.key`.
- Per-owner platform bot credentials or multi-instance adapters within one API process.
- Community adapter packages before review.
