# ADR-007: The rollout gate requires an interval, a real selection, and the production comparator

- Status: **Accepted**
- Date: 2026-12-28
- Informs: [ADR-001](ADR-001-experience-driven-router.md), [ADR-002](ADR-002-heterogeneous-benchmark-corpora.md), [ADR-003](ADR-003-gate-measures-only-decided-tasks.md), [ADR-005](ADR-005-objective-must-match-gate.md)
- Evidence: `src/benchmark/modelTournament.ts`, `test/modelTournament.test.ts`, [LLMROUTERBENCH_MULTI_SLICE_RESULTS.md](../LLMROUTERBENCH_MULTI_SLICE_RESULTS.md)

## Context

ADR-003 established that a policy is judged only on the tasks it decided. Measuring the
challenger afterwards exposed four further ways the gate could give a wrong answer:

1. **A positive point estimate was treated as superiority.** The five-slice lift of `+0.0184`
   has a paired 95% interval of `[-0.0103, 0.0460]` — it crosses zero — and the gate passed it.
2. **Coverage was not measured.** A policy that decided on a handful of holdout tasks and
   backed off on the rest could present a selected-only rate computed from a tiny, biased subset.
   Repeated trials of one task also inflated the notion of "how many tasks were decided".
3. **Two different questions were conflated.** "Does the memory choose good candidates on the
   tasks it decides?" (efficacy) and "Does installing the memory policy, including its fallbacks,
   improve the whole workload?" (total impact) were not separated, and the production comparator
   — the legacy A3M selector — was never evaluated in the offline runs.
4. **The historical baseline was still a blocking criterion**, contradicting ADR-003.

## Decision

The rollout gate is defined by the following contract. A failure in `insufficient_evidence`
means "the run cannot answer the question", which is never a pass.

### 1. Selected-only efficacy

- `selectedVerifiedSuccessRate` and `selectedCostPerVerifiedSuccessUsd` use only trials where the
  policy itself chose the candidate. Backoff trials are excluded, with **no fallback** to the
  overall rate. A policy with zero selections has no rate and cannot pass.
- `uniqueSelectedTasks` counts **distinct** decided tasks; `selectionCoverage` is
  `uniqueSelectedTasks / holdoutTasks`. Repeated trials of one task never increase either.

### 2. Selection coverage is a precondition

- `gates.minSelectedTasks` (default 20) and `gates.minSelectedTaskCoverage` (default `0.5`).
- Falling below either is **`insufficient_evidence`** (inadequate sample), not `fail`.
- The defaults are **structural design floors**, not measured thresholds: the selected-only
  comparison is conditioned on the policy's own decisions, so a rollout decision must not rest on
  fewer decided tasks than the holdout minimum, nor on less than half the holdout. They are
  configurable and fail closed when unspecified.

### 3. Confidence-aware promotion

- `lift_over_global_baseline` passes only when the **lower bound** of the seeded paired bootstrap
  interval (`bootstrapPairedCI`, seed 1337, 2000 samples) exceeds the registered threshold.
- A positive point estimate whose interval crosses the threshold fails.
- Missing confidence evidence is `insufficient_evidence`.
- The point estimate and the full interval are always reported.

### 4. Two evaluation perspectives, reported separately

| Perspective | Policy | What it answers |
|---|---|---|
| Selected-only efficacy | `hybrid_memory` (selected-only metrics) vs `global_baseline` on the same tasks | Does memory choose good candidates where it decides? |
| Total policy impact | `memory_plus_fallback` (the memory policy including its fallbacks) vs `legacy_a3m` on the complete holdout | Would installing the memory policy improve the workload? |

`memory_plus_fallback` is reported with `selectionCoverage = 1` and `fallbackRate = 0` (it always
produces a decision); `hybrid_memory` reports its own `fallbackRate` and selection coverage.
Every comparison reports verified success, cost per verified success, total cost, fallback
rate, selection coverage and a paired confidence interval.

### 5. The production comparator is required for a canary

- `lift_vs_legacy_a3m_full_workload` blocks whenever a legacy selector was supplied.
- When no legacy selector was supplied the criterion is unavailable, the note says so, and
  `canaryAllowed` is **false**: a canary requires the production comparator to have been
  evaluated and to have passed.
- `activationAllowed` remains hardcoded `false`.

### 6. Same-denominator comparisons

- The oracle gap is computed on the **matched** task set where both the oracle and the memory
  policy produced a verified outcome (`oracleGapOnMatchedTasks`).
- The cost ratio uses the policy and baseline costs from the same same-task comparison.
- Unverified and unknown outcomes are never counted as success or failure.

### 7. Baselines in every meaningful tournament

Historical model, best fixed model (global baseline), legacy A3M selector, memory challenger
(selected-only), memory plus fallback, and the oracle (diagnostic only).

### 8. The historical model is diagnostic only

`lift_over_historical_model` is non-blocking, has no threshold, and cannot make a run
`insufficient_evidence` (ADR-003).

## Consequences

- The five-slice pool now returns **fail** instead of passing on the point estimate, and
  `emorynlp/test` returns **insufficient_evidence** (0 of 279 tasks decided).
- A composition that passes the available comparator still cannot authorise a canary until the
  legacy selector has been evaluated.
- Every verdict now carries the interval, the coverage and the fallback rate that produced it.
- Production routing stays legacy-authoritative; the memory challenger stays shadow-only.

## Non-goals

- Making the gate pass. The expected verdict on current evidence is `fail` or
  `insufficient_evidence`.
- Treating the oracle or the historical baseline as a promotion target.
- Running paid inference or enabling learned selection.
