# Hermes-style self-learning as a native DSH plugin (2026-11-29)

A separate, opt-in Cordis plugin, `@agentry/api/self-learning`, watches completed
turns and occasionally proposes a skill as a **pending filesystem draft**. It is
a normal DSH plugin: it works in a plain profile with no `@agentry/api` service,
no database, no web UI and no activation path. This document covers the native
half (Tasks 1–8 of the plan); the additive Agentry API adapter is a later task
and is not part of this change.

## Install and remove

```bash
pnpm dsh plugin --profile web add @agentry/api/self-learning
pnpm dsh plugin --profile web remove @agentry/api/self-learning
```

The row is independent of `@agentry/api`. With only self-learning in a profile,
learning is local; with only the API, learning is off; with both, a later
adapter can connect drafts to the approval UI. If the CLI does not accept the
subpath specifier, edit the profile patch instead (the same mechanism as
`agentry-working-directory`):

```yaml
- insert:
    - id: self-learning
      name: '@agentry/api/self-learning'
      config:
        enabled: true
        profileId: local
        memoryDir: /path/to/self-learning
```

Remove that row to uninstall. The plugin does not add itself to the API's
`inject`; with the row absent, the API boots exactly as before. `src/index.ts`
is untouched in this change.

## Env vars and config

The profile row in `cordis.patch.yml` reads:

| Env var | Default | Meaning |
| --- | --- | --- |
| `AGENTRY_SELF_LEARNING_ENABLED` | `0` (off) | Set to `1` to opt in. |
| `AGENTRY_SELF_LEARNING_PROFILE_ID` | `local` | Local principal id when no identity service exists. |
| `AGENTRY_SELF_LEARNING_DIR` | `~/.dsh/agentry-self-learning` | Store root; required when enabled. |
| `AGENTRY_SELF_LEARNING_MODEL` | parent turn's model | Optional reviewer model override. |

Fixed defaults: review every 10 user turns or 10 tool iterations, at most 30
reviewer calls per hour, 2,200 characters per memory item, 1,375 user characters,
24,000 review-input characters. Hard ceilings are 8,000 memory characters,
60,000 review-input characters and 1,000 calls/hour; config values above them
are clamped. Invalid config throws a named `ConfigError` at plugin apply.

The reviewer is one bounded `ctx.llm` call (`maxIterations: 1`, `temperature: 0`,
one purpose-tagged request) made off the turn's critical path. Interrupted,
scheduled, delegated and subagent turns are never reviewed. Turn bookkeeping is
queued per principal so a burst of completions cannot read one stale counter
snapshot and skip or duplicate a review.

## Filesystem layout

```
<memoryDir>/<principal-kind>/<sha256(principal.id)>/
  USER.md                 declarative user preferences (reserved, Phase 2)
  MEMORY.md               durable facts (reserved, Phase 2)
  proposals/<id>.json     proposal + provenance + status
  counters.json           user turns, tool iterations, last review time
  usage.json              skill usage (reserved, Phase 3)
  audit.jsonl             append-only operational audit
  skills/<name>/SKILL.md  pending draft with frontmatter and body
```

`principal-kind` is `profile` in plain DSH (`owner` requires a future adapter).
The raw id never appears in a path; `null`, `undefined`, `global`, traversal and
absolute ids are rejected before a path is built. There are no global rows.
Refused or unsafe proposals go only to `skills/.quarantine/<id>.md` with a
`quarantined` proposal row; they are never staged as drafts or shown to a model
as active skills.

## No auto-activation

Nothing is ever activated. A clean proposal writes a `SKILL.md` plus a
`proposals/<id>.json` row with `status: 'pending'`. The plugin never calls
`activateSkill`, never writes an API `skills` table or `skills.dir`, never
registers a live DSH skill and never imports `@agentry/api` internals. A human
(or the later adapter) must approve a draft before it becomes usable. The
native gate test asserts the complete file inventory contains only pending
drafts under the principal root.

## Rollback

Set `AGENTRY_SELF_LEARNING_ENABLED=0` or remove the profile row and restart the
profile. Drafts, counters and audit files remain on disk but are unused; no
generated item is deleted or activated by rollback. To discard local learning,
delete `AGENTRY_SELF_LEARNING_DIR` manually. Existing approved skills (from a
deployment that also runs the API) are ordinary user-owned skills and are not
touched.

## Verification of this task (2026-11-29)

Commands run with
`export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH` and
`export DSH_ROOT=/home/mffaiz/code/dsh-pinned` from the `feat/self-learning`
worktree.

**TDD RED:** `pnpm exec vitest run tests/self-learning-native.spec.ts` before the
file existed: `No test files found, exiting with code 1`. With the test written,
it failed with a 5 s timeout: 10 turns had incremented `counters.json` to
`userTurns: 10, toolIterations: 10`, but `reviewCalls` stayed 0 and no reviewer
was called. The fire-and-forget hook had run the completions concurrently, so
each read the same pre-write counter snapshot. Fixed by queueing
`onTurnComplete` per principal in `src/self-learning.ts`; no test assertion was
weakened.

**GREEN — native gate** (fake context plus real Cordis runtime smoke):

```text
pnpm exec vitest run tests/self-learning-native.spec.ts tests/self-learning-cadence.spec.ts tests/self-learning-session.spec.ts
 Test Files  3 passed (3)
 Tests  32 passed (32)
```

The gate asserts: plugin enabled with no API service, exactly one reviewer call
for 10 completed turns, one pending `SKILL.md` and one pending proposal row,
no activation or extra files, principal root under the configured `memoryDir`,
no `@agentry/api` import or staging/activation call in plugin sources, and only
`selfLearning` provided. The second test runs the same 10-turn flow in a real
Cordis `Context` from the pinned DSH runtime with a fake `llm` service.

**Typecheck:** `pnpm typecheck` — clean (`DSH pin OK: dsh-v0.2.2-rc.1`).

**Full suite:** `pnpm test` — 131 passed, 1 skipped files; 1,322 passed, 1
skipped tests. No serial re-run was needed.

**Real DSH profile smoke:** pinned DSH 0.2.2-rc.1 is available locally, so a
temporary profile was created inside the worktree (`.smoke-home`, removed after
the check):

```bash
DSH_HOME=$PWD/.smoke-home node --import tsx/esm $DSH_ROOT/apps/cli/src/bin.ts \
  plugin --profile smoke add file:$PWD
# profile bundles kept to @deepseek-ai/dsh-base; cordis.patch.yml got the
# self-learning row above with enabled: true and a worktree memoryDir
DSH_HOME=$PWD/.smoke-home node --import tsx/esm $DSH_ROOT/apps/cli/src/bin.ts \
  --profile smoke --dump-config
```

Result: the composed tree contained the `self-learning` row and no `agents-api`
row, so the plugin installs and configures in a profile with no API service.
The plugin was built with `pnpm build` (`lib/self-learning.js`) for that check.
Booting a headless profile with a live model needs an API key and network, so
that full live check is **owed**; the real Cordis service/event smoke test above
is the local gate for runtime integration.
