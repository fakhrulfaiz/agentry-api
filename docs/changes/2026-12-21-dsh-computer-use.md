# This computer's screen on DSH's computer use (2026-12-21)

The desktop app's "This computer's screen" no longer runs through cua-driver. DSH's own computer use (`packages/computer-use`, mounted by `dsh-web-app`'s `cua.patch.yml`) is the engine on Windows and macOS; Agentry adds its rules in front of it.

- Gate: `src/screen/computer-use.ts`, installed per chat on This computer by `SessionSetup.mountHostScreen`. A `tools/pre-execute` listener refuses `cua_run_code` and `cua` when the agent's or bot's switch (`OAIAgent.screen`) is off or Stop was pressed, and otherwise returns `ask`, so the approval bridge applies the level and "Always allow" (`tool:cua_run_code`). DSH's application consent and first-use notice are unchanged.
- Routes: `GET /agents/screen` and `POST /agents/screen` (`ScreenRoutes`, `src/gateway/screen.ts`). Activity comes from `cua/operation-submit`; Stop sets a flag and calls `cuaPrograms.release(agent)` for agents with a running call.
- Removed: `src/screen/host-screen.ts`, the per-chat relay, `use_screen`, `SCREEN_NOTE` for host chats, the screen server of coding runs.
- Not done: Claude Code, Codex and ACP agents have no screen now (DSH's `cua-mcp` over stdio is the way to give it back); Linux has none (DSH has no native provider, and the experimental cua-driver adapter exposes `mcp__cua-driver-mcp__*` tools that need their own gate and a Linux check).
- Not checked here: Windows and macOS behaviour (tests cover the gate and routes' pieces only).
