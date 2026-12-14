# Workflows: pick data, sturdier steps, more steps

Date: 2026-12-15. Approved by the owner in chat ("do all"), after the three rounds were laid out.

## Intent
Build a workflow by picking real data instead of typing references; steps that survive failures;
the step kinds people expect from n8n, without its app catalogue of nodes.

## 1. Pick, don't type
- A step carries its `input` on the wire.
- `POST .../steps/{node_id}/run` takes `input?` (sample data). References and, without it, the
  input come from the latest run's results.
- Web: a large step dialog (double click): earlier results as a tree (click or drag to insert),
  settings, result and a preview of the filled texts.

## 2. Sturdier steps
Fields on a step that does work (`agent`, `llm`, `code`, `http`, `app`, `set`, `output`):
`retries` 0-5, `retrySeconds` 0-600, `timeoutSeconds` 1-3600, `onError` `stop` (default) |
`continue`. An edge with `branch: 'error'` is followed only when its step failed. A failure that
is continued or has an error edge does not fail the run; what follows gets the error text.

## 3. More steps
- `set`: `values`, `name: value` per line → one JSON object.
- `switch`: `value` (default the input) and `cases` (one per line); edges out use the case text
  or `else`.
- `wait`: `seconds` 1-604800; survives a restart.
- `app`: one action of a connected app (Composio): `tool`, `args` (JSON). References are filled
  inside the JSON's strings, so data cannot change its shape. Runs without asking: the owner
  wrote it. `GET /agents/workflows/actions?app&q` and `.../actions/{slug}` describe them.
- **For each item** (chosen over a loop drawn around several steps, which needs cycles in the
  engine): `each` on a step that does work names a list (`{{Fetch.items}}`); the step runs once
  per item, in order, at most 100, with `{{item}}` and `{{index}}`; the output is a JSON list.
