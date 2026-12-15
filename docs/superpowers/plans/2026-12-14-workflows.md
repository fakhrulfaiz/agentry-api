# Workflows API (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Owner-scoped persisted workflow definitions with durable runs/steps, executed by an in-process runner (manual + schedule triggers; agent/llm/condition/approval/prompt/output-notify nodes), exposed as `/v1/agents/workflows*` with OpenAPI kept in sync.

**Architecture:** Postgres JSON-body definitions + typed run/step rows (migration 0029); a gateway handler module (`src/gateway/workflows.ts`, kanban pattern) for CRUD/runs/decisions; a runner service (`src/workflows/runner.ts`) that walks a pinned graph snapshot, drives agent nodes through real sessions, llm nodes through `ctx.llm.stream`, conditions deterministically, approvals as durable paused steps, and schedule triggers on a tick loop. Recovery at startup marks interrupted steps failed/retryable.

**Tech Stack:** TypeScript, DSH plugin (Cordis), raw `pg`, Vitest, OpenAPI 3.1 yaml.

**Spec:** `docs/superpowers/specs/2026-12-14-workflows-design.md` (this repo). Recon evidence: `agentry-web/research_notes/Workflow API design recon/{api_conventions,execution_substrate}.md`.

## Global Constraints

- Plugin, not fork; routes under `/v1`; register before `/agents/:agent_id`.
- Owner tenancy: foreign id answers 404 before any mutation.
- Postgres, forward-only numbered migrations; next is `0029`.
- DSH Session log stays the truth for model history; store only workflow state.
- Route + `openapi/agentry.yaml` + `MemoryStore` + contract case land together (drift test enforces).
- Changelog trio in the same commit (API repo `AGENTS.md:66-74`).
- No code/CSS copied from OpenBot (PolyForm Noncommercial) — reimplement behaviour (spec §12).
- Commit identity: follow the repo's existing convention; never add AI attribution.

## Review Focus

1. Double-posted prompt on retry/recovery — a restarted runner must never re-send a step prompt blindly; the step row (session_id, started_at) is the evidence.
2. Foreign-owner ids must 404 on every family (definitions, versions, runs, steps, decisions), never 403 and never leak existence.
3. Idempotent run start: the same `requestId` twice (double-click, client retry) creates exactly one run.
4. Condition branch skipping must be transitive but must not skip a node also reachable from a taken path (diamond graphs).
5. Approval decision races: two decisions on one pending step — exactly the first wins, the second is 409.
6. Schedule tick after downtime fires at most once per workflow, and paused workflows never fire.

---

### Task 1: Migration + store types + MemoryStore

**Files:**
- Create: `src/store/migrations/0029-workflows.sql`
- Modify: `src/store/store.ts` (collections after `src/store/store.ts:560-572` peers; guard wrapping near `:817`)
- Modify: `tests/support/memory-store.ts`

**Interfaces:**
- Produces: `Store.workflows`, `Store.workflowVersions`, `Store.workflowRuns`, `Store.workflowSteps`, `Store.workflowDeliveries` as `OwnedCollection<T>`-shaped (definitions/versions) or typed-row collections (runs/steps) per spec §5; wire types `Workflow`, `WorkflowVersion`, `WorkflowRun`, `WorkflowStep` in `src/store/store.ts` types area.
- Ids minted by handlers, not the store: `wf_`, `wv_`, `wr_`, `ws_` + `randomUUID().replaceAll('-','')`.

- [ ] **Step 1: Write the failing test** — store spec asserting insert/get/list round-trip + foreign-owner `undefined` for each collection against `MemoryStore`.
- [ ] **Step 2: Run test, expect FAIL** (`pnpm test -- store/workflows` or the repo's single-file pattern; check `vitest.config.ts`).
- [ ] **Step 3: Implement** migration per spec §5 (tables, indexes, unique idempotency), Store interface fields, MemoryStore implementations using the existing generic helpers other collections use.
- [ ] **Step 4: Run tests, expect PASS.** Also `pnpm typecheck`.
- [ ] **Step 5: Commit** with changelog trio (migration notice bullet).

### Task 2: Postgres store implementation

**Files:**
- Modify: `src/store/postgres.ts` (`ownedCollection` assignment in `openPostgresStore`, around `:409-447`)
- Create (only if typed columns need custom SQL): `src/store/postgres-workflows.ts` (pattern: `postgres-agent-notes.ts`)

**Interfaces:**
- Consumes: Task 1 types.
- Produces: working Postgres collections wired into `openPostgresStore` + `guardStore` (503 mapping).

- [ ] **Step 1: Write the failing test** — same round-trip/owner cases against the Postgres store if the suite has a testcontainers harness for sibling stores; otherwise a migration-apply smoke. Follow whichever pattern `postgres-agent-notes` tests use; do not invent a new harness.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** `plainTable` owned collections for definitions/versions; typed module for runs/steps only if filtering needs it (status/workflow/run predicates). `ensureOwner` behaviour inherited.
- [ ] **Step 4: Run tests + typecheck, expect PASS.**
- [ ] **Step 5: Commit** (changelog bullet merged into Task 1's if same day — keep one trio per commit touching behaviour).

### Task 3: Graph types + validation (pure functions)

**Files:**
- Create: `src/workflows/graph.ts` (types from spec §6 + `validateGraph(graph, knownAgentIds)` + port table + limits)
- Test: `tests/workflows-graph.spec.ts`

**Interfaces:**
- Produces: `WorkflowGraph`, `WorkflowNode`, `WorkflowEdge`, `WorkflowNodeKind`, `isWorkflowGraph`-style runtime guards if the codebase pattern uses them, `validateGraph(graph, agentIdKnown: (id:string)=>boolean): {ok:true}|{ok:false,message:string}`.

- [ ] **Step 1: Write failing tests** — one per spec §8.1 rule (unknown kind, duplicate node id, dangling edge, annotation edge, port mismatch, condition missing branch, branch on non-condition, duplicate edge, cycle, unknown agentId, node/edge/coordinate limit excess), asserting the message names the problem.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** validation in the spec's check order; constants `MAX_NODES=200`, `MAX_EDGES=400`, `MAX_COORD=1_000_000`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.**

### Task 4: Gateway CRUD + features + versions

**Files:**
- Create: `src/gateway/workflows.ts`
- Modify: `src/gateway.ts` (spread line before `/agents/:agent_id`, `src/gateway.ts:901-903` area; follow kanban wiring `src/gateway/kanban.ts:38-66`)
- Modify: `openapi/agentry.yaml` (paths/schemas for features, list, create, get, PUT save, DELETE, pause, versions list/restore)
- Modify: `tests/support/memory-store.ts` (already Task 1), `tests/openapi-contract.spec.ts` (cases)

**Interfaces:**
- Consumes: Tasks 1-3; `GatewayHost` `Pick<…,'store'>`.
- Produces: routes per spec §8 table (CRUD portion); revision conflict 409 envelope `{error:{code:'revision_conflict'}, current}`; versions appended on graph-changing PUT (kind `auto`, prune to 50).

- [ ] **Step 1: Write failing contract tests** — create/get/list, PUT with matching `baseRevision` bumps revision, stale `baseRevision` 409s with `current`, foreign owner 404 on get/PUT/DELETE, invalid graph 400 names problem, pause toggles, version restore creates new revision, features returns Phase-1 sets.
- [ ] **Step 2: Run, expect FAIL** (drift test will also fail until yaml lands — that is expected mid-task).
- [ ] **Step 3: Implement** handler class + routes + yaml schemas (`Workflow*` components, `ErrorResponse` reuse).
- [ ] **Step 4: Run contract + drift + typecheck, expect PASS.**
- [ ] **Step 5: Commit** with changelog trio + `docs/changes/<date>-workflows.md` and `docs/README.md` row.

### Task 5: Runner core walk with fake executors

**Files:**
- Create: `src/workflows/runner.ts`, `src/workflows/conditions.ts`
- Test: `tests/workflows-runner.spec.ts`

**Interfaces:**
- Produces: `WorkflowRunner` with injected seams so tests need no DSH host:
  `executeAgentStep(stepCtx): Promise<{output:string}>`,
  `executeLlmStep(stepCtx): Promise<{output:string}>`,
  `notify(owner, item): Promise<void>`.
  `start(runId)`, `cancel(runId)`, `retry(runId, stepId)`, `decide(stepId, approved)`, `recover()` — exact names are the implementer's, but tests must pin: level walk, diamond branch-skip (Review Focus 4), approval pause/resume, retry resets downstream skipped, cancel settles `stopped`, step cap `max_steps_per_run`.
- Condition evaluator: `evalCondition(operator, value, inputText): 'yes'|'no'` (spec §7.4).

- [ ] **Step 1: Write failing tests** for walk/branch/approval/retry/cancel/cap + each condition operator.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** runner state machine over Task 1 collections (pinned graph from run row), concurrency cap semaphore.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit.**

### Task 6: Wire agent + llm executors to real seams

**Files:**
- Modify: `src/workflows/runner.ts`
- Modify: `src/index.ts` / gateway construction (`makeHost()`, `src/gateway.ts:907-1002`) only if a new host member is genuinely needed
- Test: `tests/workflows-runner.spec.ts` (seam-level, fakes still; plus typecheck against pinned DSH)

**Interfaces:**
- Consumes: Task 5 seams.
- Agent executor: in-process idle session create for `(owner, agentId)` with metadata `{source:'workflow',…}`, post composed message, poll turns projection to terminal (spec §7.2; verify signatures in `src/gateway/session-create.ts` first — recon cites `:200-202,397,541-554`).
- LLM executor: `ctx.llm.stream` text-delta collection (precedent `src/self-learning/reviewer.ts:385,412`).

- [ ] **Step 1: Write failing seam tests** — prompt composition (upstream heading), turn polling ends on completed/failed/cancelled, timeout marks step failed, approvals-parked turn leaves step running with session link, llm delta assembly, llm error propagation.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** executors; wire runner construction in the plugin bootstrap following schedules/jobs service construction.
- [ ] **Step 4: Run tests + `pnpm typecheck`, expect PASS.**
- [ ] **Step 5: Commit** (changelog: limitations from spec §9).

### Task 7: Run lifecycle routes + output-notify

**Files:**
- Modify: `src/gateway/workflows.ts`, `openapi/agentry.yaml`, `src/notify/types.ts` (add `workflow` kind), `tests/openapi-contract.spec.ts`

**Interfaces:**
- Produces: run start (202, idempotent on `requestId`), list, get, cancel, step retry, step decision, solo step run routes (spec §8); Notifier kind `workflow` with settings default on; runner hooked so a created run actually starts.

- [ ] **Step 1: Write failing contract tests** — double start same `requestId` returns same run (Review Focus 3); decision on non-pending step 409; double decision first-wins (Focus 5); retry on `done` step 409; solo step run; paused workflow start 409 `workflow_paused`; foreign run 404.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** routes + notify kind + runner start wiring.
- [ ] **Step 4: Run contract + drift + unit, expect PASS.**
- [ ] **Step 5: Commit** with changelog trio update.

### Task 8: Schedule triggers + startup recovery

**Files:**
- Modify: `src/workflows/runner.ts` (tick loop + `recover()`), plugin bootstrap (start/dispose with the service), Task 4/7 yaml already covers `next_due_at`
- Test: `tests/workflows-schedule.spec.ts`, recovery cases in `tests/workflows-runner.spec.ts`

**Interfaces:**
- Produces: tick loop (config `workflow.schedule_tick_ms`), next-due computation exported pure: `nextDue(schedule, fromEpochSeconds, tz?): number|null` for `every|at|daily`; recovery per spec §7.7.

- [ ] **Step 1: Write failing tests** — every/at/daily next-due math (incl. tz?), paused never fires, downtime fires once (Focus 6), recovery marks running step failed + approval untouched, resumed walk continues.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** tick + recovery; dispose clears the timer.
- [ ] **Step 4: Run full suite + typecheck, expect PASS.**
- [ ] **Step 5: Commit.**

### Task 9: Config knobs + docs + final verification

**Files:**
- Modify: `cordis.patch.yml`, `src/runtime-config.ts` (workflow config block, spec §14), `docs/changes/<date>-workflows.md`, `CHANGELOG.md`, `docs/README.md`

- [ ] **Step 1:** Add `workflow` config with loud validation (bounds per spec §14); test invalid values fail config resolution.
- [ ] **Step 2:** Write the changes doc (behaviour, §9 limitations, Phase 2 pointer).
- [ ] **Step 3:** Full verification: `pnpm typecheck && pnpm test` in this repo; confirm drift+contract green.
- [ ] **Step 4:** One live smoke if a dev stack is available: create workflow via curl (trigger→prompt→condition→llm→approval→notify), run, approve via API, confirm step rows/outputs. Record result in the changes doc; if not run, say so in the doc (never claim unverified).
- [ ] **Step 5: Commit.**

## Explicitly out of scope for this plan

Webhook ingress, platform triggers/outputs, image/asset/kinds beyond §6.3,
loops, AI builder, web UI. See spec §10-11. Web work
(`agentry-web/docs/superpowers/specs/2026-12-14-workflows-ui-design.md`)
starts only after Tasks 4+7 land, and needs BFF allow-list entries
(`agentry-web/src/server/allowlist.ts`, plus `workflows` in `RESERVED_AGENT_IDS`).
