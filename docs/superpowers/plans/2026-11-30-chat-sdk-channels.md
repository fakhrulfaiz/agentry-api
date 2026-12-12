# Chat SDK channel gateway implementation

**Goal:** Embed Chat SDK in `@agentry/api` for every official and vendor-official platform adapter in Chat SDK's static platform catalog, and expose a Hermes-like Channels settings page in Agentry Web. Telegram is the first live test target.

**Architecture:** API process owns credentials, webhook handlers, Postgres state, platform identity bindings, Agentry sessions and approvals. Agentry admins manage encrypted adapter options in Web Settings → Channels. No extra plugin/service and no browser storage of provider credentials.

## Completed implementation

- [x] Add the adapter registry for every `chat/adapters` entry whose type is `platform`; include package/factory/import metadata, capabilities and setup links. Keep community adapters review-gated.
- [x] Add `channels` config, disabled by default, dynamic optional imports and exact public webhook routes for enabled adapters.
- [x] Add migration `0017-channels.sql` for owner bindings, hashed one-time pair codes and Chat SDK Postgres state.
- [x] Add owner-scoped binding/pair-code store methods, guarded store wiring and memory store support.
- [x] Add authenticated API routes for catalog/status, pair-code creation, linked account listing and unlink.
- [x] Bridge Chat SDK inbound messages to Agentry session create/resume, input, streamed text, and approval actions.
- [x] Add OpenAPI contract and drift coverage.
- [x] Add Agentry Web Settings → Channels with platform catalog, setup links, pairing and unlinking.
- [x] Add admin-only encrypted adapter configuration in Settings → Channels; save/remove rebuilds Chat SDK immediately.
- [x] Add setup guide, README entry and dated changelog entries in both repos.
- [x] Update the design record to match implemented scope and current credential behavior.

## Verification recorded

- [x] API `pnpm typecheck` passed.
- [x] API focused Vitest: `tests/openapi-drift.spec.ts`, `tests/channels-config.spec.ts`, `tests/channels-store.spec.ts` passed.
- [x] Web focused Vitest: `tests/unit/allowlist-channels.spec.ts`, `tests/unit/api-client.spec.ts` passed (27 tests).
- [x] Web `pnpm typecheck` passed.
- [ ] Live Telegram setup: configure bot token, webhook secret and public URL; pair a test user; verify replies/session reuse and approval actions.
- [ ] Smoke-check one non-Telegram platform after Telegram, then validate the remaining adapters individually against their provider setup and capability notes.

## Known scope boundaries

- The registry and runtime support Chat SDK official and vendor-official platform adapters. Community packages need review before being advertised.
- GitHub/GitLab/Linear-style sources are mention/thread integrations, not direct-message bots. The Web adapter is catalogued but is not owner-pairable.
- Dashboard credentials use `AGENTRY_SECRETS_KEY` AES-GCM encryption. The app displays only configured status and a short suffix; it never reads saved values back.
- Bot rooms, group routing, multiple instances per adapter and per-owner provider credentials are follow-up work.
