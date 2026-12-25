# Upstream note: let a host leave an Agent out of computer use (2026-12-21)

## Wanted

A way for a host to say that one Agent does not get DSH's computer use: no `cua_run_code` (or `cua`) tool, no computer-use guidance in its system prompt, no `computer-use` skill. For example `ctx.cuaAccess.excludeAgent(agent)`, or honouring a `tools.restrict` deny for the provider's per-agent scope.

## Why

Agentry has a per-agent and per-bot switch, "This computer's screen". DSH registers `cua_run_code` on `createScope(agent.ctx, agent)`, the Agent's own scope key, and `restrict` exempts a scope's own tools (`packages/core/tools/src/index.ts`), so `tools.restrict` cannot hide it. Every agent therefore carries the tool, its guidance and the skill (about 3 to 4k tokens a chat) even when its switch is off.

## What Agentry does now

At call time, on the agent scope: a `tools/pre-execute` listener (`src/screen/computer-use.ts`) refuses `cua_run_code` and `cua` with a model-facing reason when the switch is off or the person pressed Stop, and otherwise asks once per chat. The tool stays visible; a model that tries it is told why it cannot.

Added the same day: while no agent or bot has the switch on, Agentry turns computer use off for the whole host (`src/screen/host-switch.ts`), so the cost is only paid while at least one does.
