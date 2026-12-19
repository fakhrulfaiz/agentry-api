# Coding tools: usage, plan windows and skills (2026-12-12)

Part of unified delegation (`agentry-web/docs/superpowers/specs/2026-12-12-unified-delegation-design.md`).

## Usage and plan windows

- A run keeps `usage` (`input_tokens`, `output_tokens`, `cached_tokens`, `cost_estimate_usd`) and `plan` (windows). Claude Code
  gives them in its stream: `rate_limit_event.rate_limit_info` (`status`, `resetsAt`, `rateLimitType`, `utilization`) and the
  `result` line (`modelUsage`, `total_cost_usd`). `utilization` is read as 0-1, or as a percentage above 1 (the SDK types do not
  say); `resetsAt` is epoch seconds. `cached_tokens` is cache reads only. A field the tool did not give stays `null`.
- A run's tokens and cost are never written to the usage ledger and never count toward spending limits.
- Windows are kept per owner and tool in the meta of the `coding-settings` owner secret row, with when each was seen
  (`plan_seen_at` on `GET /agents/coding-tools`, "as of the last run"). Settings writes run one at a time, and a window only
  replaces an older sighting of the same kind. A window whose `resets_at` has passed is returned with `used: null`.
  Signing out drops the tool's windows.
- From 80% used (or a `warning`/`reached` status) the parent's result says "5-hour limit 80% used". A `rejected` window ends a
  failed run as `failure: "limit"` with the reset time in the reason.

## Subagent resource of a coding run

Added to `agent.session.subagent` (absent on DSH children): `run_status` (`running`, `completed`, `failed`, `cancelled`,
`interrupted`; `status` stays `active`/`closed`), `failure` (`limit`, `signed_out`, `lost_session`, `timeout`, `other`, or
`null`), `usage` (or `null`), `plan` (`[]` when none), `changes` (`[]` when none), `transcript_id`.

## Skills

`CodingHost.skills(owner, rootSessionId, callerSessionId?)` returns the enabled skills (`src/coding/skill-folders.ts`, over
`resolveAgentSkills`). The runner (`src/coding/skills.ts`) rebuilds `CodingAdapter.skills.dir` before each run and the adapter's
`skills.argv(dir)` adds the flag (`--plugin-dir <dir>` for Claude Code). The sandbox prepare step copies skill folders to their
host paths when a sandbox's helper starts; a folder found there is copied inside the sandbox, so a skill installed since then is
written from the host instead. Which agent's skills: the saved agent that made the call (`CodingHost.callerAgents`, filled when a
saved agent or bot child starts), else the chat's own agent.

## What the Codex adapter must provide

- `drive` calls `io.usage({input_tokens, output_tokens, cached_tokens, cost_estimate_usd})` (cost `null` when the tool gives none)
  and `io.plan({window, label, used 0-1 or null, resets_at epoch seconds or null, status})` for each window its output reports.
  Report nothing when the output has nothing.
- A plan-limit failure returns `failure: 'limit'` with `detail` carrying the reset time (use `resetWords(epoch)` from `usage.ts`).
- `skills`: `{ dir: '~/.agentry/coding/codex/...', subdir, manifest?, argv(dir) }` for wherever Codex loads skills from
  (Task 5 checks the layout with the installed CLI).
