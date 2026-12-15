# Workflows API design (Agentry API)

Date: 2026-12-14. Status: design for review; implementation plan:
`docs/superpowers/plans/2026-12-14-workflows.md` (same repo). Web UI spec:
`agentry-web/docs/superpowers/specs/2026-12-14-workflows-ui-design.md`.
Master handoff for the implementing session:
`agentry-web/docs/workflows-handoff.md`. Readiness evidence:
`agentry-web/reports/Workflow API readiness check.md` and
`agentry-web/research_notes/Workflow API readiness check/` +
`agentry-web/research_notes/Workflow API design recon/`.

## 1. Why

OpenBot (`~/code/openbot`, nightly-labs/openbot 0.89.0) has a Workflows page:
a persisted, visual node graph (trigger / prompt / agent / llm / image /
condition / approval / output, plus text/note/shape annotations) with typed
wires, manual/schedule/webhook/message/platform triggers, durable runs ->
steps -> versions, retry, pause-for-approval, pause/resume, and an AI builder
that edits the graph from chat.

Agentry has none of that as a product resource today. Verified 2026-12-14
(see readiness report): DSH has only an opt-in experimental GitHub webhook
stack (not enabled in this API), a durable scheduler that fires session
prompts (`/v1/agents/schedules`), in-memory background jobs, session input
events, and session-scoped approvals brought in as required actions. DSH's
`workflow` tool is a model-authored inline-JS script runner: no saved graph,
no journal/resume, no step retry, no per-step approval, no HTTP start.

Product rule (`agentry-web/PRODUCT.md`): **the API leads, the UI follows —
no capability exists only in the web app.** So this spec first adds the
missing API resources; the Agentry Web canvas comes after.

## 2. Goals / non-goals

Goals (Phase 1, the MVP covered by the plan):

- Owner-scoped workflow definitions: CRUD of a graph (nodes/edges/annotations),
  optimistic-concurrency saves, versions with restore, pause.
- Durable runs and steps: start (manual), cancel, step retry, approval
  decision, run history. State lives in Postgres and survives restarts;
  an in-flight agent/LLM step interrupted by a restart is marked failed and
  retryable, never silently resumed mid-turn.
- A runner inside this API process that walks the graph and executes:
  `trigger` (manual, schedule), `prompt`, `agent`, `llm`, `condition`,
  `approval`, `output` (notify), with `text`/`note`/`shape` as annotations.
- Graph validation at save time (ports, branches, duplicates, cycles,
  known agents, limits) with the first problem reported, like OpenBot.
- A `features` read model so the web UI gates node kinds it cannot run yet.

Non-goals for Phase 1 (explicitly deferred, §11): webhook/message/platform
triggers, image/asset/file nodes and media, loops in the graph, the AI
builder chat, collaborator presence/minimap/drawing, non-notify outputs.

## 3. Approaches considered

### A. API-native runner (chosen)

Postgres persistence + an in-process runner service in this repo. The runner
executes `agent` nodes through real sessions (create idle session, post a
message event, follow turns/items to the final text), `llm` nodes through
`ctx.llm.stream` in-process (precedent: self-learning review, which collects
`text-delta` chunks with tools), `condition` by runner-side evaluation, and
`approval` as a durable paused step answered over the API.

Trade-offs: most new code, but every promised property (durable runs, retry,
resume-after-restart bookkeeping, external triggers later) is actually true,
and no model cooperation is needed to run a saved graph.

### B. Compile the graph to a DSH workflow script

Generate JS that an in-process bridge runs via `ctx.workflowEngine.start()`
(needs a live parent `Agent`; the tool itself errors without one).
Rejected as the primary design: the engine has no condition node, no-step
approval, no journal/resume (`workflow/README.md` limitations), and its only
durable trace is lifecycle log lines in the parent session. Generated-script
debugging would be opaque. It remains possible later for fan-out *inside*
one agent node, which is already covered by subagents/delegation.

### C. Web-only / BFF-only workflows

Rejected: violates API-first, cannot persist owner-scoped state correctly,
cannot fire triggers (no server process), and would need credentials in the
browser. A throwaway UI spike is allowed only as a spike (see web spec §6).

## 4. Conventions this design must follow (verified in this repo)

From `AGENTS.md` and `research_notes/Workflow API design recon/api_conventions.md`:

- Plugin, not fork; one profile serving `/`, `/v1`, `/admin/v1`, `/health`.
  Workflow routes live under `/v1` (prefix-relative patterns).
- Owner is the tenancy unit: every record carries `owner_id`; another
  owner's id answers **404**, checked before any mutation (schedules pattern,
  `src/schedules.ts:307-319`).
- Postgres only, numbered forward-only migrations (highest on disk:
  `0028-kanban.sql`; workflows start at `0029`). The DSH Session log stays
  the truth for model-visible history — store workflow state/index here,
  never duplicated prompts.
- Handlers are classes over `GatewayHost` (`src/gateway/host.ts:60-162`),
  taking a `Pick`; new module exports `routes(): Route[]`; wire with one
  spread line in `src/gateway.ts` **before** `/agents/:agent_id`
  (`src/gateway.ts:901-903`). Kanban (`src/gateway/kanban.ts`) is the template:
  owner-load-then-404, per-owner serialisation (`kanbanLock`), revision check,
  app-minted prefixed ids (`kb_<uuid>`), epoch-second timestamps.
- Errors use the OpenAI-shaped envelope (`src/http.ts`): `notFound` 404,
  `badRequest` 400, `AgentsApiRequestError` with stable `code` strings.
- Lists use OpenAI list shape `{object:'list', data, first_id, last_id, has_more}`
  and `listQuery` (limit 1-100 default 20, `after`, `order`).
- OpenAPI (`openapi/agentry.yaml`, 3.1) is enforced: drift test
  `tests/openapi-drift.spec.ts` (yaml paths == `routeTable()` exactly) and
  contract test `tests/openapi-contract.spec.ts` (request+response validated).
  Route + yaml + `MemoryStore` double + contract case land together.
- Changelog trio in the same commit: `CHANGELOG.md`, `docs/changes/YYYY-MM-DD-<slug>.md`,
  row in `docs/README.md` (`AGENTS.md:66-74`).
- Config is validated cordis plugin config failing loudly at startup
  (`cordis.patch.yml`, `src/runtime-config.ts`); there is no `getConfig()`
  in this repo. New knobs follow that pattern. Dev commands:
  `pnpm typecheck`, `pnpm test`, `pnpm build` (each runs the DSH pin check first).
- Webhooks are the one exception to gateway routing: channel adapters mount
  exact-path handlers on the DSH webserver with a 1 MiB cap
  (`src/channels/runtime.ts:258-291,353-358`). The Phase-2 workflow webhook
  (§10) follows that pattern and therefore does **not** appear in the drift
  test; say so in its changelog note.

## 5. Data model (Postgres)

Migration `0029-workflows.sql` (single migration; `0030` only if Phase 2
needs a later change). Follow `0028-kanban.sql` shape: `id text primary key`,
`owner_id text not null references owners (id)`, `body jsonb not null`,
`timestamptz` columns, `(owner_id, created_at desc)` indexes. Hybrid style:
definitions/versions are JSON-body tables via `ownedCollection` +
`plainTable` (`src/store/postgres.ts:275-323`); runs/steps get typed columns
for `status`/`workflow_id`/`run_id` filtering plus a `body jsonb` for the
rest (precedent: `postgres-agent-notes.ts`).

### 5.1 `workflows` (definitions)

Columns: `id` (`wf_<uuid-no-dashes>`), `owner_id`, `body jsonb`, `created_at`, `updated_at`.
`body` = the wire record (§6.1) minus derived fields. `plainTable` suffices;
listing is by `(created_at, id)`.

### 5.2 `workflow_versions`

Columns: `id` (`wv_<…>`), `workflow_id`, `owner_id`, `revision int`,
`kind text` (`auto|manual|restore|run`), `graph jsonb`, `created_at`.
Index `(workflow_id, created_at desc)`. Retention: keep newest 50 per
workflow (auto versions pruned first); prune on save.

### 5.3 `workflow_runs`

Columns: `id` (`wr_<…>`), `workflow_id`, `owner_id`, `number int` (per-workflow
sequence, 1-based), `trigger_node_id text null`, `source text`
(`manual|schedule|webhook`), `status text`
(`running|approval|stopping|done|failed|stopped`), `error text null`,
`graph jsonb` (pinned snapshot at run start — a run never follows later edits),
`revision int`, `idempotency_key text null`, `started_at`, `ended_at null`.
Unique index `(owner_id, workflow_id, idempotency_key) where idempotency_key is not null`.
Index `(owner_id, workflow_id, started_at desc)`.

### 5.4 `workflow_steps`

Columns: `id` (`ws_<…>`), `workflow_id`, `owner_id`, `run_id text null`
(null = solo step run, §7.6), `node_id`, `attempt int` (1-based per node per run),
`agent_id text null`, `session_id text null`, `status text`
(`running|approval|done|failed|stopped|skipped`), `output text null`,
`branch text null` (`yes|no`, condition steps), `error text null`,
`input jsonb` (composed upstream inputs actually sent — audit, small),
`started_at null`, `ended_at null`.
Indexes: `(run_id, node_id, attempt)`, `(owner_id, workflow_id, started_at desc)`.

### 5.5 `workflow_deliveries` (Phase 2 table, create now)

Columns: `id`, `workflow_id`, `owner_id`, `trigger_node_id`, `delivery_id text`,
`run_id text null`, `created_at`. Unique `(trigger_node_id, delivery_id)`.
Created in 0029 so Phase 2 needs no migration; unused in Phase 1.

All timestamps on the wire are epoch seconds (repo convention), converted at
the store boundary like `postgres-skill-versions.ts:23-37`.

## 6. Wire types

Names mirror OpenBot's contracts where the shape is the same idea; all code
is ours (see §12 license). `format` starts at 1.

### 6.1 Workflow (definition record)

```ts
interface Workflow {
  id: string;            // wf_…
  title: string;
  graph: WorkflowGraph;
  revision: number;      // +1 per save; optimistic concurrency token
  paused?: true;
  format: number;        // 1
  created_at: number;    // epoch seconds
  updated_at: number;
}
interface WorkflowGraph { nodes: WorkflowNode[]; edges: WorkflowEdge[]; strokes?: WorkflowStroke[] }
interface WorkflowNode {
  id: string;
  kind: WorkflowNodeKind; // §6.3
  at: { x: number; y: number };
  size?: { width?: number; height?: number; font?: number };
  locked?: boolean;
  fields: Record<string, string | number | boolean>;
  schedule?: WorkflowSchedule; // trigger nodes only, §6.4
}
interface WorkflowEdge { id: string; from: string; to: string; type: 'text'; branch?: 'yes' | 'no' }
interface WorkflowStroke { id: string; brush: string; color: string; width: number; points: {x:number;y:number}[] }
```

Strokes are pass-through annotation data in Phase 1 (stored, validated
loosely, never executed). The web canvas may ignore them initially.

### 6.2 Summary / detail / features

```ts
interface WorkflowSummary {
  id: string; title: string; steps: number; // runnable node count
  updated_at: number;
  last_run: { status: WorkflowRunStatus; at: number } | null;
  paused?: true;
}
interface WorkflowDetail { workflow: Workflow; triggers: WorkflowTriggerState[] }
interface WorkflowTriggerState { node_id: string; type: WorkflowTriggerType; next_due_at: number | null }
interface WorkflowFeatures {
  kinds: WorkflowNodeKind[];       // runnable + annotation kinds the server accepts
  triggers: WorkflowTriggerType[]; // ['manual','schedule'] in Phase 1
  outputs: WorkflowOutputTarget[]; // ['notify'] in Phase 1
  format: number;
}
```

### 6.3 Node kinds, ports, fields

Phase-1 kinds: `trigger`, `prompt`, `agent`, `llm`, `condition`, `approval`,
`output`, `text`, `note`, `shape`. (`image`/`asset` deferred, §11.)

Ports (in/out wire types; `text` only in Phase 1):

| kind | in | out | fields (Phase 1) |
|---|---|---|---|
| trigger | — | text | `triggerType: manual\|schedule` (also `node.schedule`) |
| prompt | — | text | `text` |
| agent | text | text | `agentId` (required, must exist for owner), `stepName?`, `model?` (informational; the saved agent's model wins unless the session create accepts an override — executor: verify against session-create, do not invent) |
| llm | text | text | `prompt`, `provider?`, `model?`, `stepName?` |
| condition | text | text | `source` (node id whose output is tested; default: first incoming), `operator: equals\|contains\|empty\|not_empty\|length_gt`, `value?` (for equals/contains/length_gt), outgoing edges must carry `branch: yes\|no` |
| approval | text | text | `message?`, `stepName?` |
| output | text | — | `target: notify`, `title?`, `message?` (default: upstream text) |
| text/note/shape | — | — | annotations: `text?`/`titleText?` etc. — stored, never executed, no edges allowed |

Common fields: `stepName` (display name in run views), `group`/`groupName`/
`groupFolded` (canvas grouping, pass-through in Phase 1).

### 6.4 Schedule shape (trigger nodes)

```ts
type WorkflowSchedule =
  | { kind: 'every'; minutes: number }        // ≥1
  | { kind: 'at'; at: number }                // epoch seconds, one-shot
  | { kind: 'daily'; hour: number; minute: number; tz?: string }; // Phase 1 bonus if trivial; else Phase 2
```

Cron/rrule are deferred (no cron dependency in this repo; DSH's scheduler is
session-prompt based and is not reused for graphs). `next_due_at` is computed
by the runner and reported in `WorkflowTriggerState`; it is derived state,
not stored on the node.

### 6.5 Run / step types

```ts
type WorkflowRunStatus = 'running'|'approval'|'stopping'|'done'|'failed'|'stopped';
type WorkflowStepStatus = 'running'|'approval'|'done'|'failed'|'stopped'|'skipped';
type WorkflowRunSource = 'manual'|'schedule'|'webhook'; // webhook: Phase 2
interface WorkflowRun {
  id: string; workflow_id: string; number: number;
  trigger_node_id: string | null; source: WorkflowRunSource;
  status: WorkflowRunStatus; error: string | null;
  started_at: number; ended_at: number | null;
}
interface WorkflowStep {
  id: string; workflow_id: string; run_id: string | null; node_id: string;
  attempt: number; agent_id: string | null; session_id: string | null;
  status: WorkflowStepStatus; output: string | null;
  branch: 'yes'|'no'|null; error: string | null;
  started_at: number | null; ended_at: number | null;
}
interface WorkflowRunDetail { run: WorkflowRun; steps: WorkflowStep[] }
```

## 7. Runner semantics

New service `src/workflows/runner.ts` (Cordis service or gateway-owned
executor — follow how schedules/jobs services are constructed in
`src/index.ts`; keep the runner out of the gateway request path). It is the
only writer of run/step state after creation.

### 7.1 Scheduling walk

- On run start: pin `graph` snapshot + `revision` onto the run row.
- Level walk over the pinned graph: a step node becomes ready when all
  incoming edges are satisfied (predecessor `done`, or `skipped` via an
  untaken condition branch). Independent ready steps run concurrently up to
  `workflow.max_concurrent_steps` (config, default 4, bounds-checked 1..16).
- Condition step: run predecessors, evaluate (§7.4), write `branch`; the
  untaken branch's downstream steps become `skipped` (transitively, unless
  reachable from a taken path).
- Run ends `done` when every step is terminal and none failed; `failed` with
  the first step error if any step failed and downstream could not run;
  `stopped` on cancel. A step waiting at approval sets run status `approval`.
- Cycles: validation rejects them in Phase 1 (no loop edges). Documented
  deviation from OpenBot; loops are Phase 2 (§11) and need an execution cap.

### 7.2 `agent` steps (session turns)

In-process, following the schedules precedent (`createIdleSession` is
in-process only; HTTP create always resolves a full agent):

1. Create the step's session for `(owner, fields.agentId)` with metadata
   `{source:'workflow', workflow_id, run_id, step_id}`; store `session_id`.
2. Compose the prompt: the node's own `fields.prompt/instructions` if any,
   then upstream text inputs under a clear heading
   (e.g. `--- input from <stepName> ---`), mirroring how schedule payloads are
   appended. Post one message event (steer-vs-followup: a fresh idle session
   always followups).
3. Follow the turn: poll the turns/items projection (or subscribe to session
   events in-process if the host exposes a clean seam) every
   `workflow.poll_ms` (default 1000) until the turn is terminal or
   `workflow.step_timeout_ms` (default 30 min) elapses.
   - Output = final assistant text of that turn.
   - If the turn parks at `requires_action` (approval/function_call), the step
     stays `running` but the run reports `approval`, and `session_id` +
     required action are linkable from the run view; the owner answers in the
     chat (existing approval bridge). Restart caveat: live approvals do not
     survive a restart (§9) — after recovery such a step is `failed` with
     error `interrupted: session approval lost on restart`, retryable.
4. Cancel: post the session cancel event; step -> `stopped`.

Executor note: confirm the exact in-process session-create signature
(`session-create.ts:200-202,397,541-554` per recon) before coding; do not add
an HTTP no-turn-create route for the runner's sake (YAGNI).

### 7.3 `llm` steps

In-process `ctx.llm.stream` (precedent `src/self-learning/reviewer.ts:385,412`,
rationale `src/self-learning/review-agent.ts:4-9`): messages =
system `fields.system?` + user = composed prompt + upstream inputs; collect
`text-delta` to the step `output`. `provider`/`model` from fields, else the
host default resolution (`resolveCallConfig` precedent). Single-attempt, no
durable retry (§9); failure -> step `failed` with the error message.

### 7.4 `condition` steps

Deterministic, runner-side, no code evaluation:

- Input text = output of `fields.source` step (or the single incoming edge's
  step), `''` if missing.
- `equals`: trimmed input === `value`; `contains`: includes `value`;
  `empty`/`not_empty`: trimmed length 0 / >0; `length_gt`: length > Number(`value`).
- Write `branch: yes|no`, step `done`, `output` = the input text (so the web
  can show what was tested).

### 7.5 `approval` steps

- Step -> `approval`, run -> `approval`; runner waits. This is durable
  Postgres state, so unlike session approvals it survives restarts.
- `POST …/decision {approved}` resumes: approved -> step `done`
  (output = upstream text, branch null), continue walk; denied -> step
  `done` with output unchanged but downstream **skipped**? No — denied means
  the human said stop here: step `failed` with error `declined by owner`,
  run `failed`. (Web copy: "Declined".) Keep this exact; do not invent a
  deny-branch in Phase 1.
- Solo approval step run (§7.6): same, output = `fields.message`.

### 7.6 Trigger / prompt / output / solo steps

- `trigger`: completes immediately; `output` = run input payload text
  (manual run may carry `{input?: string}`; schedule/webhook payload later).
- `prompt`: completes immediately, `output = fields.text`.
- `output` (`notify`): call the existing Notifier (`src/notify/service.ts`,
  `notify(owner, item)`) with kind — add a `workflow` kind to `NotifyKind`
  (`src/notify/types.ts`) rather than abusing `schedule_done`; title =
  `fields.title` or workflow title + step name; detail = composed text
  (Notifier already briefs/truncates). Step `done` even if no channel is
  bound (Notifier holds/summarises per its rules). Non-notify targets are
  rejected at save validation in Phase 1.
- Solo step run (`POST /agents/workflows/{id}/steps/{nodeId}/run`): executes
  one node with `run_id = null`, inputs from incoming `prompt`/`trigger`
  fields only (no upstream steps). Mirrors OpenBot's run-one-step.

### 7.7 Retry / cancel / recovery

- Step retry: `POST …/runs/{runId}/steps/{stepId}/retry {requestId}` —
  only from `failed`/`stopped`; creates `attempt+1` row for the same node,
  resets downstream `skipped` steps that depended on it back to pending,
  continues the walk. Run status returns to `running` (or `approval`).
- Cancel run: status `stopping` -> runner cancels in-flight sessions/LLM,
  pending steps `skipped`, run `stopped`.
- Startup recovery (when the runner service starts): runs in `running` with
  a step in `running` -> that step `failed`, error
  `interrupted by API restart`; steps in `approval` stay; then resume the
  walk for runs still `running`/`approval` with ready steps. Never re-post a
  prompt to a session blindly.

### 7.8 Schedules

One tick loop in the runner (every `workflow.schedule_tick_ms`, default
30 s, unref'd timer cleared on dispose): for each non-paused workflow with a
`schedule` trigger, compute `next_due_at`; when due, start a run with
`source: 'schedule'` (idempotency key `sched:<nodeId>:<dueEpoch>`), then
advance `next_due_at`. `every`: due + minutes; `at`: one-shot, then no next
due; `daily`: next occurrence in `tz` (default UTC). Missed dues during
downtime fire once on startup (not a catch-up storm).

## 8. HTTP API surface (all `/v1`, bearer + `OpenAI-Beta: agents=v1`)

Routes are prefix-relative; register before `/agents/:agent_id`.

| Route | Purpose | Notes |
|---|---|---|
| `GET /agents/workflows/features` | WorkflowFeatures (§6.2) | must precede `/{id}` |
| `GET /agents/workflows` | list summaries (OpenAI list shape) | `listQuery` |
| `POST /agents/workflows` | create `{title, graph?, paused?}` | validate graph if present; revision 1 |
| `GET /agents/workflows/{id}` | detail (§6.2) | |
| `PUT /agents/workflows/{id}` | save `{title?, graph?, paused?, baseRevision}` | 409 `{error:{code:'revision_conflict'}, current: <detail>}` when `baseRevision != revision`; success returns workflow with `revision+1`; appends version (§5.2) when graph changed |
| `DELETE /agents/workflows/{id}` | cancel running run, delete workflow+versions+runs+steps | 404 foreign |
| `POST /agents/workflows/{id}/pause` | `{paused: boolean}` | paused workflows do not fire schedules; manual start still allowed? No: manual start on paused returns 409 `workflow_paused` (explicit) |
| `GET /agents/workflows/{id}/versions` | list `{id, at, kind, revision}` newest first | graph only via restore/read below |
| `POST /agents/workflows/{id}/versions/{vid}/restore` | set graph to that version, revision+1, version kind `restore` | returns detail |
| `POST /agents/workflows/{id}/runs` | start run `{requestId, fromNodeId?, input?}` | 202 run; idempotent on `(owner, workflow, requestId)` returns existing run; `fromNodeId` starts walk at that node (its incoming edges ignored) |
| `GET /agents/workflows/{id}/runs` | run history, newest first (`before` cursor on started_at+id, `limit`) | |
| `GET /agents/workflows/{id}/runs/{runId}` | run detail + steps | |
| `POST /agents/workflows/{id}/runs/{runId}/cancel` | stop | idempotent |
| `POST /agents/workflows/{id}/runs/{runId}/steps/{stepId}/retry` | `{requestId}` | §7.7 |
| `POST /agents/workflows/{id}/runs/{runId}/steps/{stepId}/decision` | `{approved: boolean}` | only steps in `approval`; 409 otherwise |
| `POST /agents/workflows/{id}/steps/{nodeId}/run` | solo step `{requestId}` | §7.6, 202 step |

Validation errors: 400 `bad_request` with message naming the first graph
problem (§8.1). Unknown workflow/run/step/node: 404. Foreign owner: 404.
Store down: 503 via `guardStore`.

### 8.1 Graph validation (save + create; reimplemented, not copied)

Checks, in order, first failure wins (OpenBot's problem vocabulary is fine to
mirror: `annotation|port|branch|condition-branch|duplicate`, plus ours):

1. Kinds ⊆ Phase-1 kinds ∪ annotations; unknown kind -> 400.
2. Node ids unique; edge endpoints exist; annotations have no edges.
3. Ports: per §6.3 table; edge `type` must be `text` in Phase 1.
4. Branches: edges out of `condition` require `branch`; other edges must not carry one.
5. Duplicates: same `(from,to,type,branch)` twice -> error.
6. Acyclic (Phase 1): any cycle -> 400 `workflow cycle at <nodeId>`.
7. `agent` nodes: `fields.agentId` required and must name an agent visible to
   the owner (saved/builtin) -> otherwise 400 naming the node.
8. Limits: ≤200 nodes, ≤400 edges, coordinates within ±1_000_000, field
   string ≤100_000 chars. (Constants, not config, in Phase 1; revisit if the
   web canvas needs more.)

## 9. Known limitations accepted in Phase 1 (state them in the changelog note)

- In-flight `agent`/`llm` steps do not resume across an API restart; they
  fail `interrupted by API restart` and are retryable. Session approvals made
  mid-agent-step are also lost on restart (existing DSH behaviour).
- `llm` steps are single-attempt in-process calls; nothing enters a Session
  log, so the step row is the only record (input/output stored on the step).
- Conditions are a fixed operator set, not expressions/code.
- No loops; no image/file ports; strokes stored but not rendered by the API.
- Schedule firing is best-effort within one tick interval; no catch-up storm.

## 10. Phase 2 sketch (not in the plan; recorded so Phase 1 doesn't paint us out)

- Generic webhook trigger: mount like channel adapters
  (`POST /workflows/webhook/{workflowId}/{nodeId}`, outside the gateway
  route table, 1 MiB cap). Per-trigger secret generated at save, shown once,
  stored as sha256 hash; verify HMAC-SHA256 over raw body (`x-workflow-signature`),
  dedupe on `(nodeId, delivery-id header)` via `workflow_deliveries`, answer
  202 `{run_id}` (200 + existing run when duplicate). Payload text becomes
  the trigger step output. GitHub adapter reuses the same ingress with
  `X-Hub-Signature-256`/`X-GitHub-Delivery` headers (DSH's experimental
  `dsh-webhook-github` is the pattern reference; shipping it is upstream work,
  per repo rule "propose a small upstream change", not a fork edit).
- Outputs: `channel` (paired channel via Notifier transport), `file`
  (artifact hand-over), then platform outputs as adapters allow.
- Kinds: `image`/`asset` need the media pipeline (upload/preview URLs) —
  separate spec. Loops need a per-run step-execution cap + loop-edge marking.

## 11. Phase 3 sketch

- AI builder: an agent tool/endpoint that proposes graph diffs; apply only
  after validation; canvas morphs. Needs its own spec (tool + session UX).
- Message/platform triggers riding the channel runtime (a paired channel
  message can start a workflow whose trigger matches provider+chat).
- Presence, minimap, freehand strokes rendering: web-only concerns once the
  API stores strokes.

## 12. License boundary (OpenBot)

OpenBot is **PolyForm Noncommercial 1.0.0** (`~/code/openbot/LICENSE`):
source-available, noncommercial use only, commercial use needs a license
(`licenses@openbot.run`), and redistribution must carry the license terms
plus `Required Notice:` lines (Copyright 2026 Synthetify Labs sp. z o.o.).
It is not MIT/Apache. Therefore:

- **Do not copy code, CSS, or assets** from OpenBot into either Agentry repo.
  Reimplement from the documented/observed behaviour and the contract shapes
  summarised in the recon notes. Ideas, the node-kind vocabulary, and data
  shapes are what we build to; expression is ours.
- If the owner later chooses a personal-use-only port that does adapt code,
  that is a deliberate licensing decision for `~/code/openbot/LICENSE` terms:
  carry the PolyForm text + Required Notices and accept the noncommercial
  restriction on those files. This spec assumes the clean-room path.
- DSH is MIT: keep DeepSeek's copyright notice in files with substantial
  copied DSH code (repo rule, `AGENTS.md:32` in the API repo).

## 13. Testing

- Unit: graph validation (§8.1 each rule), condition operators, scheduler
  next-due computation, runner walk with a fake executor (branch skip,
  approval pause/resume, retry reset, cancel), recovery marking.
- Store: `MemoryStore` doubles for all five collections; Postgres migration
  smoke via existing testcontainers pattern if used by sibling stores.
- Contract: drift test (routes == yaml) + contract cases per route family
  (happy path, 400 validation, 404 foreign owner, 409 revision conflict /
  paused / decision-not-pending, idempotent run start).
- Runner integration: fake session/LLM seams injected; one end-to-end test
  trigger -> prompt -> condition -> agent(fake) -> approval -> output(notify fake).
- Commands (this repo): `pnpm typecheck`, `pnpm test`. No CI by decision;
  these suites are the gate.

## 14. Config additions (cordis plugin config, validated at startup)

```ts
workflow?: {
  max_concurrent_steps?: number; // default 4, integer 1..16
  step_timeout_ms?: number;      // default 1_800_000
  poll_ms?: number;              // default 1000
  schedule_tick_ms?: number;     // default 30_000
  max_steps_per_run?: number;    // default 500 (attempts incl. retries)
}
```

Invalid values fail startup loudly (`src/runtime-config.ts` pattern).

## 15. Open questions for the implementer (defaults chosen; override deliberately)

1. Does session-create accept a model override for an existing saved agent?
   Default: agent node's `model` field is display-only in Phase 1 unless the
   seam exists. Verify in `session-create.ts` before wiring.
2. In-process turn completion: poll turns projection vs subscribe to session
   events. Default: poll (simpler, restart-safe); switch only with evidence.
3. `daily` schedule with tz: include in Phase 1 only if trivial with `Intl`
   (Notifier already does tz math); else ship `every|at` and defer.
4. Solo step run for `condition`/`approval`: allowed; condition solo records
   branch but starts nothing downstream.
