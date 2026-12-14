# Workflow triggers and steps Implementation Plan

> Executed inline with superpowers:executing-plans.

**Goal:** webhook, message and after-workflow triggers; code and HTTP steps; `{{}}` references; richer conditions.

**Architecture:** new pure modules (`refs.ts`, `conditions.ts`) and two executors (`code.ts`, `http.ts`) beside the existing ones; the runner gains no new state beyond `hooks` on the workflow record. No migration.

**Spec:** `docs/superpowers/specs/2026-12-15-workflows-triggers-nodes-design.md`

## Global Constraints

- `export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH; export DSH_ROOT=$HOME/code/dsh-pinned`
- Commit as `fakhrulfaiz <fakhrulfaiz2003@gmail.com>`, no AI attribution, no push.
- `openapi/agentry.yaml` matches the routes (drift test); CHANGELOG bullet in both repos.
- Code runs only on `provider === 'sandbox'` environments of the run's owner.

## Review Focus

- A webhook body used in an HTTP url cannot move the request to another host.
- An HTTP step cannot reach 127.0.0.1, 10/8, 172.16/12, 192.168/16, 169.254/16, ::1, fc00::/7, also by DNS name.
- A secret echoed by a server does not appear in output or error.
- Two workflows triggering each other stop.
- A chat message that matches no trigger still reaches the chat.

## Tasks

- [ ] 1. `src/workflows/refs.ts` `fill(template, {input, byName}): string` and `conditions.ts` `evalCondition(operator, value, input, path?)`; tests `tests/workflows-refs.spec.ts`.
- [ ] 2. Graph rules for the new kinds and triggers (`graph.ts`, `types.ts`); tests in `tests/workflows-graph.spec.ts`.
- [ ] 3. Runner: apply references, `code`/`http` executors via deps `executeCodeStep`, `executeHttpStep`, after-workflow firing with depth, `startFrom(owner, workflow, node, input, source, requestId)`; tests in `tests/workflows-runner.spec.ts`.
- [ ] 4. `src/workflows/code.ts` `runCodeStep(deps, step)` and `http.ts` `runHttpStep(deps, step)` with `isPublicAddress(ip)`; tests `tests/workflows-steps.spec.ts`.
- [ ] 5. Gateway: hook route (before auth), reset-hook, `hook_url`, message trigger in the channel runtime, features, config `public_url`, openapi; tests `tests/workflows-hooks.spec.ts`.
- [ ] 6. Web: types, `graph.ts`, inspector, icons, client `resetWorkflowHook`, allow-list; tests in `tests/unit/workflows/graph.spec.ts`.
- [ ] 7. Full suites both repos, live smoke with a new workflow (webhook → code → condition → http → notify), delete test data.
