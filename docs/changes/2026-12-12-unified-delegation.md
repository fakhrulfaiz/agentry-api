# One `delegate` tool, and coding tools on the owner's subscription (2026-12-12, release 0.6.0)

A chat's model hands work over with one tool, `delegate { to, task, continue?, model? }`, whoever does it: a plain helper, a fork, a saved agent, a bot, or a coding tool (Claude Code, Codex). `delegations` lists, finds and stops. Designs: `agentry-web/docs/superpowers/specs/2026-12-12-unified-delegation-design.md` and `2026-12-13-background-delegation-and-coding-cards-design.md`.

## Where things are

| Part | Code |
|---|---|
| Tool, names, old-name translation, open work | `src/delegation/` |
| Runner, adapters, steps, usage, skills, screen, settings, routes | `src/coding/` |
| Provider and the helpers' own `delegate` in a sandbox preset | `src/sandbox/coding.ts` (`@agentry/api/coding-sandbox`) |
| Bot chats that go on while work runs | `src/room-followups.ts`, `src/room-turns.ts`, `src/room-direct.ts` |
| Cards for coding tools | `src/kanban/coding.ts`, `src/gateway/kanban-coding.ts` |
| Shared bot computer | `src/bot-computer.ts` |

`src/coding/run.ts` and the adapters reach the gateway only through `CodingHost` (`src/coding/host.ts`); a new tool is one adapter plus a sign-in entry.

## Rules worth knowing

- One coding run per sandbox. Coding tools run only in sandbox chats, and cannot delegate.
- A delegation stays open until its result was delivered (`activation.result`), not until the run is stored as ended: DSH wakes the parent in between.
- The sandbox's subprocess service has no `ignore` for output, and its `spawn` throws once the sandbox is gone.
- A model may start 10 coding runs in a chat before a person writes again (`src/coding/budget.ts`).
- A coding card never moves to Done by itself.
- A bot's own, Desktop or shared computer always names the `sandbox` provider; the deployment default may be plain folders on the server.
- Commits by coding runs use the owner's Git name and email when set, and carry no AI attribution.

## Settings

`AGENTRY_CODING_TOOLS` (default `claude-code,codex` when `AGENTRY_CLAUDE_CODE=1`), `AGENTRY_CODING_TIMEOUT_MINUTES` (60), `AGENTRY_CODEX_VERSION`, `AGENTRY_CODEX_COMMAND`, `AGENTRY_CODEX_LOGIN_CLI`, and the existing `AGENTRY_CLAUDE_CODE_*`.

## Limits

- A coding tool runs as the same sandbox user as the agent: in a chat with granted Vault secrets it could read them.
- The owner's Claude sign-in is stored sealed by this server. Anthropic does not allow developers to store other people's Claude credentials, so this must be off before anyone but the owner uses a deployment.
- Claude Code reported no share used of the plan windows in live runs; only Codex shows a percentage.
