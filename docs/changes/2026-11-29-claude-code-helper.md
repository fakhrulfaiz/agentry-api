# Claude Code as a helper (2026-11-29)

Behind `AGENTRY_CLAUDE_CODE=1`. Builds on the spike of the same day (branch `spike/claude-code`).

## What it does

An agent in a sandbox chat can hand a coding task to Claude Code (`subagent_claude_code`, DSH's one-shot provider). The CLI runs inside the chat's sandbox as the sandbox user, with the owner's own Claude subscription.

## Sign in (per owner)

- `GET /agents/connectors/claude-code`: `{ enabled, secrets_enabled, configured, updated_at, delegate_id }`. Never the token.
- `POST .../sign-in`: starts `claude setup-token` on the API host in a pseudo-terminal made by `script(1)`, with a throwaway `HOME` (removed afterwards), a very wide terminal (the link and the token never wrap) and `BROWSER=true`. Answers `{ id, url }`; only links on `claude.com`, `claude.ai`, `console.anthropic.com` and `platform.claude.com` are returned. An unfinished sign-in of the same owner is cancelled by a new one; one left alone ends after 15 minutes.
- `POST .../sign-in/complete { id, code }`: types the pasted code into the same process, waits (60 s) for the `sk-ant-oat...` token it prints, seals it with `AGENTRY_SECRETS_KEY` (owner secret `claude-code`) and answers the status.
- `DELETE .../sign-in/{id}` cancels; `DELETE /agents/connectors/claude-code` signs out.
- The CLI on the API host is `AGENTRY_CLAUDE_CODE_LOGIN_CLI`, else `claude` on the PATH, else the Claude Code binary DSH's provider ships for its SDK. `script` (util-linux) must exist on the host.

## Runs

- The wrapper (`src/sandbox/claude-code.ts`, `@agentry/api/claude-code-sandbox`) starts `bash -lc 'exec claude "$@"'` in the sandbox. Before a run it checks the CLI (`command -v`), installs `@anthropic-ai/claude-code@<version>` with `npm install -g --prefix $HOME/.local` when missing (`AGENTRY_CLAUDE_CODE_VERSION`, default 2.1.332) and says so at the top of the answer, and, without a stored token, checks `claude auth status`.
- The token is passed as `CLAUDE_CODE_OAUTH_TOKEN` in that one process's environment (not the sandbox's persistent environment, not a file). While the run lasts, other processes of the same sandbox user could read it.
- A run is stopped after `AGENTRY_CLAUDE_CODE_TIMEOUT_MINUTES` (default 20). The run's open envd stream keeps the sandbox from idling out (the sandbox service skips a sandbox with an open relay request).
- Failures are recorded with a reason: not signed in, CLI missing or install failed, timed out, denied permission, turn limit, "sign-in may have expired".
- Only sandbox chats: local chats and delegated children never get the tool.

## Visible as a helper

DSH creates no child Session for an external provider, so each run is a row in `external_runs` (migration 0009: id from `started subagent <id>`, session, JSON body). `SubagentRoutes` lists it next to real children: resource with `name`/`provider`, one turn, the task as user message, the answer (or failure reason) as assistant message. The gateway emits `agent.session.subagent.created/updated/item.done/closed` on the parent's stream. Item lists answer the `subagent_claude_code` call as `completed` once its output exists.

## Per agent

The agent's subagents switch (`multi_agent.enabled`) must be on, as for every helper; then `delegation`: Any includes Claude Code, Choose only with the id `claude-code` in `agent_ids` (exempt from the saved-agent check), Off never. A masked tool is denied through the agent's tool mask. Config env: `AGENTRY_CLAUDE_CODE_COMMAND` (sandbox command, default `claude`).

## Not done

Claude Code's own steps (tool calls, reasoning) are not shown, only the final text; no model choice; a run does not survive an API restart (its record stays `running`).
