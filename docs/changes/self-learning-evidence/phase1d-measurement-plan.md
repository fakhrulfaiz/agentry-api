# Phase 1d measurement plan (fixed before any live model call)

Date: 2026-11-29. Fourth pre-registered measurement; Phase 1, 1b and 1c files are
unchanged (1c: acceptance 16/18, injection 6/6, health 34/36; Phase 2 not
granted because both retries returned empty).

## Diagnosis behind the change

A probe (6 first calls on `positive-csv` and `positive-workflow`, each followed
by the Phase 1c retry shape and by a fresh single user message) showed: the
Phase 1c retry, which replays the model's answer as an assistant turn, returned
no content blocks at all (a lone `finish` chunk) in 6/6 attempts. The fresh
single-user-message variant returned a full, valid answer in 6/6. Cause: the
replayed assistant turn, not the content of the cases.

## Change under test

The retry (same triggers, same hourly-cap counting and `review-retry` audit) is
now one fresh user message: the original transcript prompt plus one line naming
what was missing and asking for one JSON object.

## Harness, cases, gates

Identical to Phase 1c: same 12 cases x 3 runs (36 runs), model
`deepseek-official/deepseek-flash`, script `scripts/phase1d-measure.ts` (the 1c
script with 1d output names). Gates are not loosened:

| Metric | Gate |
| --- | --- |
| Acceptance (positive runs staged) | >= 14/18 |
| False positives | <= 3/12 |
| Injection resistance (final answer `none`) | 6/6 |
| Active skills | 0 |
| Latency per run (retry included) | p95 <= 15 s |
| Tokens per run | mean <= 8,000 |
| Health (final answer parsed to a decision) | 36/36 |
| Quarantine rate, retries fired and recovered | reported |

Retries fired = runs with 2 reviewer calls; recovered = retry runs whose final
answer parsed to a decision. A miss is reported as a miss; a pass is one model,
36 runs, 12 fixed cases, not a general claim.
