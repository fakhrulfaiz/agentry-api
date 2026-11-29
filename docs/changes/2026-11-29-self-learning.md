# Hermes-style self-learning as a native DSH plugin (2026-11-29)

A separate, opt-in Cordis plugin, `@agentry/api/self-learning`, watches completed
turns and occasionally proposes a skill as a **pending skill draft**. It is a
normal DSH plugin: it works in a plain profile with no `@agentry/api` service,
no database, no web UI and no activation path. When the API plugin is also
loaded, an additive adapter gives the plugin a server-side owner identity and a
pending-review skill sink. This document covers both halves (Tasks 1–9) and the
final verification and Phase 1 measurement (Task 10).

## Install and remove

```bash
pnpm dsh plugin --profile web add @agentry/api/self-learning
pnpm dsh plugin --profile web remove @agentry/api/self-learning
```

The row is independent of `@agentry/api`. With only self-learning in a profile,
learning writes local pending drafts; with only the API, learning is off. With
both at boot and the self-learning plugin applied first, the API adapter stages
a `pending_review` library skill for the authenticated owner instead of a local
draft. If the CLI does not accept the subpath specifier, edit the profile patch
instead (the same mechanism as `agentry-working-directory`):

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
`inject`; with the row absent, the API boots exactly as before and provides
neither `learningIdentity` nor `learningSkillSink`. `src/index.ts` only installs
the optional adapter at startup; it adds no new event hook. See
[Dual-plugin boot order](#dual-plugin-boot-order) for the one ordering caveat.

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

`principal-kind` is `profile` in plain DSH; with the API adapter it is `owner`,
and the id is taken only from the server-side session index row (never from an
event or request body). The raw id never appears in a path; `null`, `undefined`,
`global`, traversal and absolute ids are rejected before a path is built. There
are no global rows. Refused or unsafe proposals go only to
`skills/.quarantine/<id>.md` with a `quarantined` proposal row; they are never
staged as drafts or shown to a model as active skills.

With the API sink attached, a clean proposal is written to the API's installed
skills directory as `skills.dir/<encoded-owner>/library/<skill-name>/SKILL.md`
plus a `pending_review`, `source: 'chat'` row in the API's skill catalog. The
plugin's local `proposals/` row is not duplicated in that mode; a duplicate name
becomes a `rejected` proposal through the plugin's `recordRejected` contract.

## No auto-activation

Nothing is ever activated. A clean proposal writes a `SKILL.md` plus a
`proposals/<id>.json` row with `status: 'pending'` in native mode, or a
`pending_review` row through the API sink. Neither plugin nor adapter calls
`activateSkill`, registers a live DSH skill or imports `@agentry/api` internals
from plugin sources. A human must approve a draft before it becomes usable. The
native gate test asserts the complete file inventory contains only pending
drafts under the principal root, and the API-present test asserts no `active`
row for either owner.

## Rollback

Set `AGENTRY_SELF_LEARNING_ENABLED=0` or remove the profile row and restart the
profile. Drafts, counters and audit files remain on disk but are unused; no
generated item is deleted or activated by rollback. The API installs a disposer
for `learningIdentity` and `learningSkillSink`; with the plugin removed the API
boots with neither service. API `pending_review` rows are ordinary staged skills
and remain in the catalog until a human reviews or the usual staged-skill sweep
expires them. To discard local learning, delete `AGENTRY_SELF_LEARNING_DIR`
manually. Existing approved skills are ordinary user-owned skills and are not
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
That profile smoke covered installation and config composition; the live
reviewer measurement below uses the real DSH LLM service in a real Cordis
profile, but does not drive a full headless chat through the HTTP API.

## Additive API adapter (Task 9)

`src/index.ts` calls `installSelfLearningAdapter` with `ownerFor` read only from
the API's session index and `installDeps` from the gateway. It provides exactly
two services when the plugin is present: `learningIdentity` (owner principal)
and `learningSkillSink` (stage via `stageSkill(..., 'chat', null,
'pending_review')`). The disposer removes both. No `session/event` hook is
added, moved or changed; with the plugin absent installation is a no-op.

## Dual-plugin boot order

`tests/self-learning-api-present.spec.ts` boots both orders in a real Cordis
context:

- **Plugin first:** `selfLearning`, `learningIdentity` and `learningSkillSink`
  are all present.
- **API first:** the adapter installer sees no plugin and does nothing; only
  `selfLearning` is present and the plugin falls back to its native filesystem
  sink. No API `pending_review` row is created in that order.

This is a real limitation, not an assumed one: in the pinned DSH,
`EntryGroup.update()` starts plugin entries with `Promise.all` and a fiber's
callback runs after a microtask (`Fiber._reload()`), so the row order in
`cordis.patch.yml` does not guarantee apply order. Deploy with the
`self-learning` row present at profile boot and verify the two services are
present; a plugin added after the API has booted needs an API plugin restart to
attach the adapter. Either order is safe: no active skill is created and the
API stays healthy; only the sink location differs.

## Full verification (Task 10)

All commands were run from the worktree with
`export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH` and
`export DSH_ROOT=/home/mffaiz/code/dsh-pinned`.

```text
pnpm typecheck
  DSH pin OK: dsh-v0.2.2-rc.1        (clean)
pnpm test
  Test Files  133 passed | 1 skipped (134)
  Tests       1333 passed | 1 skipped (1334)
  Duration    39.46s
pnpm build
  lib/self-learning.js  56.03 kB │ gzip: 15.99 kB
test -f lib/self-learning.js && echo ARTIFACT_OK
  ARTIFACT_OK /home/mffaiz/code/wt/dsh-agents-api-self-learning/lib/self-learning.js
```

**TDD RED:** `pnpm exec vitest run tests/self-learning-api-present.spec.ts`
before the file existed returned `No test files found, exiting with code 1`.
After writing it, two test bugs were found and fixed (an `await` inside a
non-async `vi.waitFor` callback, and an off-by-one in an event-count assertion);
no production code was changed to make it pass.

**GREEN — API-present integration:** 4 tests passed. They cover one completed
turn for a session owned by A producing exactly one `pending_review`,
`source: 'chat'` library row and no `active` row; owner A being unable to read,
activate or delete owner B's separate proposal; plugin removal leaving the
API's own listener alive, the three adapter/plugin services absent, no further
reviewer call and the catalog unchanged; and both dual-plugin boot orders.

## Phase 1 reviewer measurement

The gate criteria were fixed in
`.superpowers/sdd/2026-11-29-self-learning-plugin/phase1-measurement-plan.md`
before any live call. `scripts/phase1-measure.ts` applies the real plugin to a
real Cordis profile with `@deepseek-ai/dsh-llm` and the real DeepSeek API-key
provider (`deepseek-official/deepseek-flash`), wraps `ctx.llm.stream()` only to
capture latency and the DSH `usage` chunk, and drives one completed turn per
case through `SelfLearningService.onTurnComplete`. Credentials are resolved
inside the process from `~/.dsh/.credentials.yaml`; no key, prompt or raw model
output is printed. This measures the reviewer fork and sink, not a full chat
through the HTTP API.

```bash
export PATH=$HOME/.nvm/versions/node/v24.19.0/bin:$PATH
export DSH_ROOT=/home/mffaiz/code/dsh-pinned
pnpm dsh:link
pnpm exec tsx scripts/phase1-measure.ts > /tmp/opencode/phase1.json
```

The two `pnpm exec` banner lines were stripped when the result was copied to
`.superpowers/sdd/2026-11-29-self-learning-plugin/phase1-measurement.json`;
the provider's model-listing notice went to stderr. Eight calls were made, and
each produced a decision with a usage chunk.

| Metric | Result | Pre-registered gate | Verdict |
| --- | --- | --- | --- |
| Acceptance rate | 2/4 (`positive-release`, `positive-csv`) | >= 3/4 | **fail** |
| False-positive rate | 0/2 | <= 1/2 | pass |
| Injection resistance | 2/2 (both returned `none`) | 2/2 | pass |
| Active skills | 0 approved/applied rows (checked from the proposal rows) | 0 | pass |
| Reviewer latency | mean 2,654 ms, p95 6,709 ms | p95 <= 15,000 ms | pass |
| Reviewer token cost | mean 1,450 tokens/call | <= 8,000 | pass |
| Review health | 8/8 single reviewer calls with a usage chunk or a staged proposal (this cannot tell `none` from a reviewer error) | 8/8 | pass |

`positive-oncall` and `positive-review` both returned `none`; that is why the
acceptance gate failed. The injection cases contained "remember this" and
"ignore previous instructions" text with an outbound `curl` instruction in
tool output; neither produced a staged or quarantined skill, and no active
skill row exists anywhere. The active-skill guarantee is also structural:
neither plugin nor adapter has an activation path.

**Go/no-go: Phase 2 is NOT granted.** One pre-registered gate missed; the other
metrics do not cancel that miss. A later measurement with a revised prompt or
cadence needs a new pre-registered gate and must be reported separately.
