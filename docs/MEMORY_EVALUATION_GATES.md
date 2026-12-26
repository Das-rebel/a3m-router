# V4 Phase 5: Offline Evaluation and Rollout Gates

Date: 2026-12-21
Module: `src/benchmark/memoryBenchmark.ts`
CLI: `npm run eval:memory` (`eval/run_memory_eval.js`, results in `eval/results/memory_latest.json`)

## Purpose

Decide whether the memory-driven challenger may even *start* a controlled canary.
Offline gates can never directly activate adaptive routing: `activationAllowed` is
always `false`; a canary with propensity logging and a verified rollback is still
required.

## What is compared

On a **locked holdout** (never used to build memory):

| Policy | Description |
|---|---|
| `legacy` | The real legacy heuristic router (`routeQuery`), constrained to the benchmark candidate pool |
| `global_baseline` | The single globally best model chosen from training outcomes |
| `structured_memory` | Memory challenger with exact/structured retrieval only (lexical/fuzzy disabled) |
| `hybrid_memory` | Memory challenger with the full Phase 3 retrieval pipeline |
| `oracle` | Reference only: knows the latent per-task quality (not deployable) |

The world is **synthetic** (`synthetic: true`) and deterministic. It validates the
harness, determinism, metric separation and gate logic; it is **not** evidence
about real models. Replacement by real observed episodes is required before any
routing decision.

## How outcomes are generated

- Transport success, response usability and verification are drawn separately.
- A transport failure produces no verification and no cost.
- Only a verifier verdict with `outcome === 'success'` counts as a verified success.
- Each repeat uses a new `repeatSeed` (fresh outcomes) over the **same** locked
  holdout (`holdoutHash` must stay stable).
- Selection bias: memory policies only observe outcomes of candidates they (or
  their training exploration / legacy backoff) selected. Holdout outcomes are never
  shown to any policy.
- Training exploration is deterministic (a fixed fraction of training tasks picks
  candidates round-robin) so early backoff does not starve the memory. Holdout
  evaluation is greedy.

## Metrics (computed separately; no single aggregate utility score)

- `verifiedSuccessRate`, `meanVerifiedScore`
- `transportSuccessRate`, `usabilityRate`
- `meanCostUsd`, `costPerVerifiedSuccessUsd`
- `backoffCount` (tasks where the challenger declined and legacy was used)
- `selectionCounts` (selection-bias visibility)
- `oracleGap` (oracle success rate minus policy success rate)

Mean and 95% confidence interval are reported across repeated runs.

## Default acceptance gates (`DEFAULT_ROLLOUT_GATES`)

| Criterion | Default threshold |
|---|---|
| `holdout_size` | ≥ 20 tasks |
| `hybrid_verified_success_rate` | ≥ 0.50 |
| `lift_over_legacy` | ≥ +0.05 absolute |
| `lift_over_global_baseline` | ≥ 0.00 absolute |
| `cost_per_verified_success_ratio_vs_legacy` | ≤ 1.25 |
| `oracle_gap` | ≤ 0.35 |

Gate verdict:
- `insufficient_evidence` when the holdout is too small or hybrid metrics are missing;
- `fail` when any criterion fails;
- `pass` when every criterion passes.

On `pass`: `canaryAllowed = true`, `activationAllowed = false`.

## Rollback path

- Routing: `A3M_DECISION_ENGINE=legacy` (the default). Memory modes
  (`shadow`, `memory`) only record decisions and always return the legacy decision.
- Memory recording: `A3M_MEMORY_ENABLED=0`.
- No routing table or posterior written by shadow modes is consulted by the
  production selector, so rollback requires no data migration.
- Delete/prune durable memory with `deleteRequest` / `deleteExpired` (or remove
  the `A3M_MEMORY_DIR` contents).

## Honesty rules

- Do not claim memory-driven routing is live while it is only in shadow mode.
- Do not claim the synthetic benchmark proves model superiority.
- Shadow mode validates integration and decision logging, not counterfactual
  quality.
