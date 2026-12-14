# Workflows (phase 1)

2026-12-14. Owner-scoped workflow graphs saved in Postgres (migration `0029-workflows.sql`).
Design: `docs/superpowers/specs/2026-12-14-workflows-design.md`.

## Definitions

- `/v1/agents/workflows`: list, create, read, save, delete, pause, versions and restore. `GET /v1/agents/workflows/features` names the node kinds, trigger types and outputs this server accepts.
- Saving needs `baseRevision`; a stale one answers 409 `revision_conflict` with the current detail.
- A graph is checked on create, save and restore; the first problem is answered as 400 `bad_request`. No loops, text wires only, at most 200 nodes and 400 edges.
- The newest 50 versions are kept, automatic ones dropped first.

Runs are not available yet.
