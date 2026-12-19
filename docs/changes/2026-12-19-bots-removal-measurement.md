# What removing the bot slice breaks (measurement, 2026-12-19)

Throwaway experiment for the modular-features plan (Task 1). A worktree of `feat/modular-features` had the bot slice deleted and `tsc` run for both configs. The worktree and branch are gone.

Deleted: `src/agentry-bot.ts`, `src/bot-*.ts` (computer, contacts, departments, records), `src/room-*.ts` (direct, followups, queue, routing, turns), `src/mount-bot-*.ts` (relay, social, tools), `src/gateway/{bots,rooms,bot-departments,replays}.ts`. Migrations and `src/replay/` (recorder, types) were left.

## Result

- `tsconfig.typecheck.json` (source): 87 errors, all in 10 non-bot files.
- `tsconfig.test.json` (source + tests): 177 errors; the extra 90 are in 12 bot spec files and `tests/delegation.spec.ts`, `tests/hand-over-coding.spec.ts`, `tests/coding-card-chat.spec.ts`.
- About 60 of the source errors are cascades (`implicit any` on callbacks whose type came from a missing module). The real breaks are the missing-module imports below.

## Non-bot files that fail, and the import that breaks

| File | Missing import |
| --- | --- |
| `src/gateway.ts` (53 errors) | `./bot-computer.ts`, `./gateway/bots.ts`, `./gateway/bot-departments.ts`, `./gateway/rooms.ts`, `./gateway/replays.ts`, `./mount-bot-tools.ts` (type `RoomScheduleInput`), `./room-direct.ts`, `./room-routing.ts`, `./room-turns.ts` |
| `src/agent-setup.ts` (12) | `./bot-computer.ts`, `./bot-records.ts`, `./mount-bot-tools.ts`, `./mount-bot-social.ts`, `./bot-contacts.ts`, `./bot-departments.ts`, `./room-routing.ts` |
| `src/gateway/session-setup.ts` (8) | `../bot-computer.ts`, `../bot-records.ts`, `../bot-contacts.ts`, `../mount-bot-relay.ts` |
| `src/mount-agentry-tools.ts` (5) | `./bot-records.ts`, `./bot-departments.ts` |
| `src/channels/runtime.ts` (4) | `../bot-departments.ts`, `../bot-records.ts` |
| `src/builtin-agents.ts` (1) | `./mount-bot-tools.ts` |
| `src/gateway/host.ts` (1) | `../mount-bot-tools.ts` |
| `src/gateway/sessions.ts` (1) | `./rooms.ts` |
| `src/gateway/types.ts` (1) | `../room-turns.ts` |
| `src/index.ts` (1) | `./bot-records.ts` |

Files that import `isBotAgent` or `agent-kind` (`agent-kind.ts`, `agent-service.ts`, `gateway/agents.ts`, `gateway/approval-levels.ts`, `kanban/card-chat.ts`, `mcp-servers.ts`, `tool-plan.ts`) did not break: they only read the `bot_id` column or the agent kind and need no bot module.

## Tests that reference removed files

`tests/bot-computer.spec.ts`, `bot-records.spec.ts`, `bot-tools.spec.ts`, `gateway-bots.spec.ts`, `gateway-rooms.spec.ts`, `mount-bot-social.spec.ts`, `replay.spec.ts`, `room-followups.spec.ts`, `room-queue.spec.ts`, `room-turns.spec.ts`, plus `coding-card-chat.spec.ts`, `delegation.spec.ts` and `hand-over-coding.spec.ts` (they use bot records or room helpers as fixtures).

## What this scopes

Task 3 gates the `gateway.ts` / `gateway/sessions.ts` routes and handlers. Task 4 needs a seam for `agent-setup.ts`, `gateway/session-setup.ts`, `builtin-agents.ts`, `mount-agentry-tools.ts`, `channels/runtime.ts` and `index.ts`; `gateway/host.ts` and `gateway/types.ts` only need type imports moved.
