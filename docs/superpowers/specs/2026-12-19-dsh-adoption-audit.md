# Adopting upstream DSH packages: audit (2026-12-19)

Follows `2026-12-18-adopt-upstream-dsh-design.md`. Branches 2 and 3 of that design asked whether `mcp-manager` and the schedule and jobs packages could replace our own code. Result: they cannot, or already do. Read against DSH `dsh-v0.3.0-rc.4`.

## MCP: `dsh-mcp-manager` does not fit the owner registry (not adopted)

- The manager governs one global fleet for the whole Host (`config.servers`, plus servers installed plugins register). Its README says to keep plain `dsh-mcp-client` rows when "a server belongs to one agent preset rather than the whole Host; the manager governs the global plane only".
- `probe(name, options)` and `restart(name)` take the name of a configured server. They cannot test an arbitrary transport whose headers and env come from one owner's Vault, which is what `mcp-test.ts` does.
- Our registry (`mcp-servers.ts`) is owner-scoped, per agent, bot and chat, with `{{vault.NAME}}` references resolved at chat start. Replacing it would lose owner scoping (an anti-goal of the design).
- Revisit only for Host-global servers (none today), or when the registry needs OAuth: `mcp-manager` and `mcp-account` handle OAuth grants, our registry stores headers and env only. A direct-MCP catalog entry that needs OAuth is the trigger.

## Webhooks: `dsh-webhook` does not fit (not adopted); ours exist

- `dsh-webhook` lives under `packages/experimental`. Rules are registered by trusted plugins and held in process memory; the one built-in action creates a root Session inside a Web Workspace. No owner, no persistence.
- Our workflow webhook triggers already exist: a secret address per trigger node (`src/gateway/workflows.ts`, `workflow.hooks`), body limit and unfinished-run cap, runs with `source: 'webhook'`.
- Remaining gaps, not built: provider-signed deliveries (GitHub HMAC check on a trigger) and a webhook that starts an agent chat without a workflow.

## Schedules and jobs: already built on the DSH packages (nothing to replace)

- `src/schedules.ts` is a thin owner-scoping layer over the Host `ScheduleService` (`@deepseek-ai/dsh-schedule`); the Host service has no owner, we resolve it through the store and answer 404 for another owner's task.
- `src/jobs.ts` reads the session's jobs from DSH `ctx.jobs`.

## What was adopted

Only the pin: `dsh-v0.3.0-rc.4` (branch `chore/dsh-0.3.0-rc.4`). `rc.4`'s preset additions (`tool-cordis`, `tool-document`, `customSkillDirs`) are a product decision, not adopted.
