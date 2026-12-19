# Workflows: more triggers and steps

Date: 2026-12-15. Approved by the owner in chat ("yes do"). Builds on
`2026-12-14-workflows-design.md`.

## Intent

A workflow should start from real events and do its own processing without asking a model
for every small thing: more freedom, without becoming n8n.

Non-goals now: loops / for-each, wait step, app events (Composio triggers), app actions.

## Approaches

- **Code step in a sandbox (chosen)** vs. in the API process (unsafe: owner and webhook data
  next to server secrets) vs. a fixed expression language (much work, little freedom).
- **HTTP from the API with a private-address block (chosen)** vs. from a sandbox (needs a
  sandbox for every call and puts Vault secrets inside it).

## Triggers (`fields.triggerType`)

| value | fields | run input |
|---|---|---|
| `webhook` | — | the request body |
| `message` | `match` (required: the message starts with these whole words, any case), `channel` (provider, `''` = any) | the message text |
| `workflow` | `workflowId` (not itself), `on`: `done` \| `failed` \| `any` | the finished run's last step output (its error when it failed) |

- Webhook: `POST {prefix}/agents/workflows/hooks/{workflow_id}/{token}`, no bearer token. The
  token is random, made by the server, kept beside the graph (never in it) and shown as
  `triggers[].hook_url`. `POST .../triggers/{node_id}/reset-hook` makes a new one. Body up to
  100 000 bytes. `202 {run_id}`; wrong token 404; paused 409; more than 10 unfinished runs 429.
  An `Idempotency-Key` or `X-GitHub-Delivery` header starts one run.
- `workflow.public_url` (optional config) is the base of `hook_url`; else the request's host.
- Message: only a **paired** channel account, only its owner's workflows. A match starts the
  runs, answers "Started <titles>." and does not reach the chat.
- After workflow: chains stop at depth 5.

## Steps

- `code`: `language` `python` | `javascript`, `code`, `sandboxId` (one of the owner's isolated
  sandboxes, never one on the server). The input is on stdin; `steps.json` in the working
  directory holds `{stepName: output}` of finished steps. Printed text is the output; a non-zero
  exit fails with the end of stderr. 10 minutes. `{{}}` is **not** filled into code (injection).
- `http`: `method`, `url`, `headers` (`Name: value` per line), `body`. 30 s, no redirects
  followed, response up to 100 000 characters; status 300 and up fails. Private, loopback and
  link-local addresses are refused at connect time. `{{secret:NAME}}` takes a Vault value; values
  are masked out of output and errors. The host part of `url` must be written out (no `{{}}`).
- `condition`: new operators `not_contains`, `starts_with`, `matches` (regular expression),
  `greater_than`, `less_than`; optional `path` picks a JSON field of the input first.

## References

`{{input}}`, `{{Step name}}`, `{{Step name.field.sub}}` in: prompt text, agent instructions,
model prompt and system, notify title and message, HTTP url / headers /
body, condition value. A name that is no step is left as written. A prompt that uses
`{{input}}` does not get the input appended again.

## Web

The editor offers the new triggers and steps, shows the webhook address with copy and a new
address button, and gives each new step a unique name so it can be referred to.
