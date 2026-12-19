# Adopt upstream DSH packages in place of our own (design)

Date: 2026-12-18. Status: approved by the user in conversation ("yes do it").

## Intent

Agentry API is a DSH plugin. Where DeepSeek Harness (DSH) already ships a package that does what our own code does, use theirs: upstream has long-term support, we carry less code. The user's reason: "they sure have more long term support".

## Goals

- Move the pin from `dsh-v0.2.2-rc.1` to `dsh-v0.3.0-rc.4` (latest, 2026-12-17; the pin is about 7,000 commits behind upstream `master`).
- Replace our MCP probe, restart and status code with DSH's `mcp-manager`, keeping our owner and Vault layer on top.
- Audit our schedules and jobs against DSH's `schedule` and `jobs` packages and replace only what fits.

## Non-goals and anti-goals

- No replacing product layers: Postgres owners, bots, Kanban, sandboxes, approvals.
- Never edit the DSH checkout; upstream fixes go through a worktree branch and a PR (API `AGENTS.md`).
- Anti-goal: losing per-owner scoping. If DSH's version is per profile only and cannot be layered, we keep ours and say so.
- No web UI change in this work except where an API response changes (then `agentry-web` follows in its own change).

## Constraints

- DSH packages stay `peerDependencies`; typecheck and test against the pinned checkout.
- Each branch ends with the API's tests green and a `CHANGELOG.md` entry.
- Work on `develop`-based feature branches; the API repo has uncommitted work now, so nothing is committed except by path.

## Approaches considered

1. **One big move** (bump pin and replace everything together). Fastest on paper, but a failure cannot be traced to the pin or to a replacement. Rejected.
2. **Bump first, then replace one area per branch** (chosen). Each step is testable alone; the pin bump shows what upstream changed before we depend on it.
3. **Stay on the pin, copy upstream code in.** Forks the code we want to stop owning. Rejected.

## Plan shape (the user approved this order)

1. **Branch 1, pin bump only:** `dsh-pinned` worktree to `dsh-v0.3.0-rc.4`, update `dsh.pin`, rebuild artifacts, fix typecheck and test breakage, change nothing else.
2. **Branch 2, MCP:** mount `mcp-manager`; use its `probe`, `restart` and status in place of `mcp-test.ts` and the status code in `mcp-servers.ts` / `mount-mcp-tools.ts`. Keep owner scoping and `mcp-vault-refs.ts` as a layer above. Delete code the manager makes redundant.
3. **Branch 3, schedules and jobs audit:** compare `schedules.ts` and `jobs.ts` with DSH `schedule` and `jobs`; write the finding; replace only if per-owner scoping survives.
4. **Later, separate requests:** MCP import from other tools (Plugins page), plugin recommendations.

## Left to the builder

Exact upstream breaking changes between the two tags, and how `mcp-manager` config maps to our per-agent server records (a design question for Branch 2 once the bump is done).
