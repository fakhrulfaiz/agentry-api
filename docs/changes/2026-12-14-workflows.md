# Workflows (phase 1)

2026-12-14. Owner-scoped workflow graphs saved in Postgres (migration `0029-workflows.sql`).
Design: `docs/superpowers/specs/2026-12-14-workflows-design.md`.

## Definitions

- `/v1/agents/workflows`: list, create, read, save, delete, pause, versions and restore. `GET /v1/agents/workflows/features` names the node kinds, trigger types and outputs this server accepts.
- Saving needs `baseRevision`; a stale one answers 409 `revision_conflict` with the current detail.
- A graph is checked on create, save and restore; the first problem is answered as 400 `bad_request`. No loops, text wires only, at most 200 nodes and 400 edges.
- The newest 50 versions are kept, automatic ones dropped first.

## Runs

- `POST /v1/agents/workflows/{id}/runs` starts a run over a snapshot of the graph; the same `requestId` starts one run. Runs can be listed, read with their steps, cancelled; a failed or stopped step can be retried; a waiting approval is answered with `…/decision`. Declining fails the run.
- Independent steps run at the same time. A condition skips the branch it did not take; a node also reachable from the taken branch still runs.
- An `agent` step is a new chat with the saved agent (linked from the step as `session_id`). While that chat waits for an approval the run says `approval`; answer it in the chat.
- An `llm` step is one model call with no chat; the step row is its only record.
- `output` sends a notification of the new kind `workflow` (on by default; `kinds.workflow` in notification settings).
- A node can also run on its own (`POST …/steps/{nodeId}/run`, read with `GET …/steps/{stepId}`); not an approval node.

## Schedules and restarts

- A trigger can be scheduled `every` N minutes, `at` a time, or `daily` in a time zone. A missed time fires once. A paused workflow does not fire; resuming starts the interval again. A trigger whose last scheduled run is still going does not start another.
- After an API restart, a step that was running is `failed` (`interrupted by API restart`) and can be retried; nothing is sent again by itself. A waiting approval step stays.

## Configuration

`workflow.maxConcurrentSteps` (4, 1 to 16), `workflow.stepTimeoutMs` (30 minutes; a wait for the owner does not count), `workflow.scheduleTickMs` (30000), `workflow.maxStepsPerRun` (500).

## Live check (2026-12-14, dev server, real model)

A trigger, prompt, condition, agent, llm, approval and notify graph ran end to end. The API was
restarted while the approval waited; the run stayed waiting, was approved and finished `done`.

## Limitations

- An `llm` step checks the owner's spending limits before it starts and its tokens are added to the usage ledger (source `workflow`); per-agent and per-bot limits do not apply to it.
- A waiting `approval` step sends no notification of its own.
