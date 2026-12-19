# Local edition Stage 3: This computer (2026-12-20)

Branch `feat/local-edition-stage3` (from `feat/local-edition-stage1`). Web side: `docs/desktop.md` (This computer) in agentry-web.

## What it adds

- `host` environment provider (`src/local/computer.ts`), registered only with SQLite. One environment is one folder of the machine the API runs on; `env_this_computer` is the default and the bots' shared computer (each bot in `bots/<handle>`). Deleting an environment never deletes the folder. Tier `t1` (the DSH local sandbox's write confinement) is the default; an unavailable tier answers 409 `tier_unavailable`.
- Refused folders (`src/local/folders.ts`, pure, tested for Windows and POSIX paths): root, home (or a parent of it), system, Agentry's data folder, missing, read-only. 422 `folder_refused` with `reason`; first use of a folder needs `approved: true` (409 `folder_needs_approval`). `GET /agents/server` reports `capabilities.hostFolders`.
- Terminals (`src/local/host-terminals.ts`): the person's own shell through `node-pty`, loaded on first use from the DSH host's modules; same routes as sandbox terminals.
- Browser (`src/browser/`): `findBrowser` (Chrome, Edge, Chromium), a stdio Playwright MCP per chat or bot with a profile in the data folder; guidance says so when none is found.
- Coding tools (`src/coding/host-target.ts`, `windows-cmd.ts`): the person's own `claude` and `codex` on their PATH and login, run in the folder in the tool's own restricted mode, with the allow-list environment of `src/local/host-env.ts`. One run per folder.

## Environment values (desktop shell to API)

`AGENTRY_HOST_HOME`, `AGENTRY_HOST_PATH`, `AGENTRY_APP_DATA_DIR`; on Windows `AGENTRY_HOST_APPDATA`, `AGENTRY_HOST_LOCALAPPDATA`, `AGENTRY_HOST_SYSTEM` (JSON of the session values a program needs to start). `AGENTRY_SANDBOX_URL` / `AGENTRY_SANDBOX_KEY` come the same way as before (the desktop sets them inside the API process).

## Checked

Linux (throwaway API): refused folders, approval, terminal with no key in its environment, Chromium through Playwright MCP, a fake `claude` in the folder. Windows (unpacked desktop, one temporary folder): refused `C:\`, home, `C:\Windows`, data folder; PowerShell terminal; Edge through Playwright MCP; a `.cmd` coding launcher with a spaced path and JSON arguments. Not checked: a real model turn per runner, tier t1 denying an outside write under the packaged app, macOS. Playwright MCP blocks `file:` pages by design.
