# DSH pin bump to 0.3.0-rc.4 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move Agentry API from DSH `dsh-v0.2.2-rc.1` to `dsh-v0.3.0-rc.4` with typecheck, tests, build and a boot all green, changing nothing else.

**Architecture:** Agentry API is a DSH plugin typechecked and tested against a pinned DSH checkout (`DSH_ROOT`). The bump is a pin change (`dsh.pin`, `Dockerfile` default, docs) plus whatever our code needs to compile and pass against the new DSH. No feature or replacement work happens here: that is Branch 2 (MCP via `mcp-manager`) and Branch 3 (schedules and jobs audit), each its own plan after this one.

**Tech Stack:** TypeScript, pnpm 11 on Node 24 (`export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH`), Vitest with Testcontainers (needs Docker), git worktrees of `~/code/deepseek-harness`.

**Spec:** `docs/superpowers/specs/2026-12-18-adopt-upstream-dsh-design.md`

## Global Constraints

- Never edit the DSH checkout or worktrees; upstream bugs go in a note and, if blocking, a separate worktree branch and PR (`AGENTS.md`).
- `DSH_ROOT` is never defaulted; `../deepseek-harness` is the live master checkout, not the pin.
- DSH packages stay `peerDependencies` (current ranges `>=0.2.2-rc.1` already admit 0.3.0-rc.4; leave them).
- `dsh.pin` must name a version published on npm (the image installs `@deepseek-ai/dsh@<pin without "dsh-v">`); `0.3.0-rc.4` is published.
- No `Co-Authored-By` or any AI attribution in commits. Commit as `fakhrulfaiz <fakhrulfaiz2003@gmail.com>`.
- The working tree of `~/code/dsh-agents-api` on `develop` has other people's uncommitted work: do this branch in a separate git worktree and commit only by path.
- `CHANGELOG.md` gets a dated bullet for the bump.

## Review Focus

- A DSH profile row or package renamed between the tags makes the plugin fail to activate at boot, while typecheck and unit tests still pass. Expected: the boot smoke in Task 4 activates every profile entry.
- `vitest.config.ts` imports `standardDecoratorPlugin` from DSH's internal `vitest.shared.ts`; if upstream moved it, every test file fails at load. Expected: `pnpm test` runs, not just compiles.
- Tests that were already failing before the bump must not be blamed on it. Expected: Task 2's baseline list is the reference.
- Stored data (Postgres, `/data/dsh` Session logs) written under rc.1 must still load. Expected: boot against a copy of existing data lists old sessions.
- The image installs DSH from npm, not from the worktree. Expected: Task 4's image build uses the same tag as `dsh.pin`.

---

### Task 1: New pinned worktree for 0.3.0-rc.4

**Files:**
- Create (outside the repo): worktree `~/code/dsh-pinned-0.3.0-rc.4` of `~/code/deepseek-harness`

**Interfaces:**
- Produces: `DSH_ROOT=$HOME/code/dsh-pinned-0.3.0-rc.4`, built with `build:artifacts`, used by every later task. The existing `~/code/dsh-pinned` stays at rc.1 so `develop` keeps working.

- [ ] **Step 1: Create the worktree at the tag**

Run: `git -C ~/code/deepseek-harness fetch --tags -q && git -C ~/code/deepseek-harness worktree add --detach ~/code/dsh-pinned-0.3.0-rc.4 dsh-v0.3.0-rc.4`
Expected: `HEAD is now at …`; `git -C ~/code/dsh-pinned-0.3.0-rc.4 describe --tags` prints `dsh-v0.3.0-rc.4`.

- [ ] **Step 2: Install and build artifacts**

Run (background, several minutes): `cd ~/code/dsh-pinned-0.3.0-rc.4 && pnpm install && pnpm run build:artifacts`
Expected: exits 0; `packages/mcp/mcp-manager/lib/types` exists.

### Task 2: Baseline on the old pin

**Files:**
- Create: `docs/changes/2026-12-18-dsh-0.3.0-rc.4.md` (change note, filled across Tasks 2 to 4)

**Interfaces:**
- Produces: the list of tests failing before the bump, recorded in the change note under "Baseline".

- [ ] **Step 1: Make the API worktree on a branch from `develop`'s last commit**

Run: `git -C ~/code/dsh-agents-api worktree add ~/code/dsh-agents-api-pinbump -b chore/dsh-0.3.0-rc.4 develop && cd ~/code/dsh-agents-api-pinbump && pnpm install`
Expected: worktree created; install exits 0.

- [ ] **Step 2: Run typecheck and tests against rc.1**

Run: `cd ~/code/dsh-agents-api-pinbump && DSH_ROOT=$HOME/code/dsh-pinned pnpm typecheck && DSH_ROOT=$HOME/code/dsh-pinned pnpm test 2>&1 | tail -40` (Docker daemon must be running; if the run times out use `pnpm exec vitest run --no-file-parallelism`).
Expected: record every failing test file name and the typecheck result in the change note, even if empty ("all green").

- [ ] **Step 3: Commit the note**

`git add docs/changes/2026-12-18-dsh-0.3.0-rc.4.md && git commit -m "docs: baseline before the DSH 0.3.0-rc.4 bump"`

### Task 3: Bump the pin and make it compile and pass

**Files:**
- Modify: `dsh.pin` (content `dsh-v0.3.0-rc.4`), `Dockerfile` (`ARG DSH_TAG=dsh-v0.3.0-rc.4`), `AGENTS.md` (the `dsh-pinned/` row names the tag; mention the worktree path `dsh-pinned/` after the old one is removed), `README.md` and `docker/README.md` if they name the old tag, `CHANGELOG.md`
- Modify as needed: files under `src/`, `tests/`, `scripts/`, `vitest.config.ts`, `cordis.patch.yml` that no longer compile or pass

**Interfaces:**
- Consumes: Task 1's `DSH_ROOT`, Task 2's baseline.
- Produces: branch `chore/dsh-0.3.0-rc.4` where `pnpm typecheck`, `pnpm test`, `pnpm build` pass with `DSH_ROOT=$HOME/code/dsh-pinned-0.3.0-rc.4`.

- [ ] **Step 1: Change the pin files**

Write `dsh-v0.3.0-rc.4` to `dsh.pin`; update the `Dockerfile` default and the doc mentions (`grep -rn "0.2.2-rc.1" . --exclude-dir=node_modules --exclude-dir=.git --exclude=pnpm-lock.yaml --exclude=CHANGELOG.md`, change only current-pin mentions, never history).

- [ ] **Step 2: Run the pin check and typecheck; read the errors**

Run: `export DSH_ROOT=$HOME/code/dsh-pinned-0.3.0-rc.4; pnpm check:dsh-pin && pnpm typecheck 2>&1 | head -80`
Expected first: `check:dsh-pin` passes. Typecheck may fail; list each error with its file in the change note under "Upstream changes that touched us".

- [ ] **Step 3: Fix each error in our code only**

For every error, read the upstream change (`git -C ~/code/deepseek-harness log dsh-v0.2.2-rc.1..dsh-v0.3.0-rc.4 -- <package path>`) and adapt our call site. Do not add shims that keep the old API alive. If the cause is an upstream bug, write it in the change note and stop for the user.
Expected: `pnpm typecheck` exits 0.

- [ ] **Step 4: Run the tests; compare with the baseline**

Run: `pnpm test 2>&1 | tail -60`
Expected: failures are a subset of Task 2's baseline. Any new failure is fixed in our code the same way as Step 3, with the cause noted.

- [ ] **Step 5: Build**

Run: `pnpm build`
Expected: exits 0.

- [ ] **Step 6: Add the CHANGELOG bullet and commit**

Add a dated bullet (2026-12-18) under the current top section: pin moved to `dsh-v0.3.0-rc.4`, plus one line per upstream change that forced a code edit. Then `git add -A -- dsh.pin Dockerfile AGENTS.md README.md docker/README.md CHANGELOG.md src tests scripts vitest.config.ts cordis.patch.yml docs/changes && git commit -m "chore: move the DSH pin to 0.3.0-rc.4"`.

### Task 4: Boot check and image

**Files:**
- Modify: `docs/changes/2026-12-18-dsh-0.3.0-rc.4.md` (results)

**Interfaces:**
- Consumes: Task 3's branch.
- Produces: evidence the plugin boots on the new DSH, recorded in the change note.

- [ ] **Step 1: Build the image at the new tag**

Run: `docker build --build-arg DSH_TAG=$(cat dsh.pin) -t agentry-api:pinbump .` (8 to 12 minutes first time).
Expected: exits 0. If `npm install -g @deepseek-ai/dsh@0.3.0-rc.4` fails, that is a blocker to report.

- [ ] **Step 2: Boot it against a copy of existing data**

Start the image per `docker/README.md` using a copy of the current data volume and a throwaway Postgres (never the live one). Expected: logs show every profile entry activating, `GET /health` answers 200, `GET /v1/…` with the dev key answers, and an existing session from the copied data opens.

- [ ] **Step 3: Run one turn**

Create a session with an existing saved agent and send "say hi". Expected: a reply streams and the turn completes. A tool call turn (a file write in the session workspace) also completes.

- [ ] **Step 4: Record results and commit**

Write what ran and what you saw in the change note. `git add docs/changes/2026-12-18-dsh-0.3.0-rc.4.md && git commit -m "docs: record the DSH 0.3.0-rc.4 boot check"`.

- [ ] **Step 5: Hand back**

Tell the user: branch name, baseline vs result, upstream changes that touched us, and that `~/code/dsh-pinned` still serves `develop` until this branch merges. Do not merge or delete the old worktree.
