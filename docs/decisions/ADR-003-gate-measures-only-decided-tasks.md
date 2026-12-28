# ADR-003: The rollout gate measures a policy only on the tasks it decided

- Status: **Accepted**
- Date: 2026-12-28
- Informs: [ADR-001](ADR-001-experience-driven-router.md), [ADR-002](ADR-002-heterogeneous-benchmark-corpora.md)
- Evidence: [LLMROUTERBENCH_MULTI_SLICE_RESULTS.md](../LLMROUTERBENCH_MULTI_SLICE_RESULTS.md)

## Context

The rollout gate compares the memory challenger against baselines so that promotion can be
decided on evidence rather than intent. Two defects made the gate untrustworthy.

**1. A policy that never decided could pass.** A memory policy that cannot choose a candidate
falls back to another policy's choice — the legacy selector, then the historical model. Those
fallback trials were counted as the memory policy's own outcomes. On `emorynlp/test`, where the
challenger backed off on every holdout task, it inherited the historical model's perfect score
and the gate returned `pass`. The policy that produced it had selected nothing at all.

**2. The historical-model baseline was unavailable.** Every slice returned
`insufficient_evidence`, so the gate could not produce a verdict. LLMRouterBench timestamps
each model's run in the result filename, which gives an offline table a real temporal dimension,
but the adapter did not read it.

There was also a comparison problem: policies were compared over the whole holdout, so a policy
could be credited for tasks it declined to answer.

## Decision

**A policy's score is the score of the tasks it decided.**

- `TournamentPolicyMetrics` reports `selectedTrials`, `selectedVerifiedSuccesses`,
  `selectedVerifiedFailures`, `selectedVerifiedSuccessRate`, `selectedTotalCostUsd` and
  `selectedCostPerVerifiedSuccessUsd`, excluding fallback trials.
- Policies are compared on the **same task subset** through `comparisonVsGlobalBaseline` and
  `comparisonVsHistoricalModel`, restricted to the tasks the policy itself chose.
- A policy with no selection of its own cannot pass. The criterion carries the note
  *"memory policy made no selection of its own"*.
- The historical-model baseline is derived from the run timestamps: for each task, the model that
  had already solved it **in an earlier run** than the slice's evaluation moment. Runs without a
  timestamp cannot be ordered historically and are never eligible.
- The historical baseline is a **reference, not a target**. It selects only models that already
  solved the task, so it reaches 1.0000 by construction. It exists to distinguish "no evidence
  yet" from "no improvement", and the gate does not treat beating it as a promotion requirement in
  the same sense as the other criteria.

## Consequences

- Every slice now produces a real verdict instead of `insufficient_evidence`.
- `emorynlp/test` is correctly reported as `insufficient_evidence` rather than a pass.
- The `lift_over_historical_model` criterion remains unsatisfied on every measured corpus, and
  that is expected: it measures against a time-restricted per-task oracle. It is retained because
  it is the strictest available signal that the memory is not merely reproducing what a single
  global model already does.
- The `verified_success` objective must be used when a policy is judged on success-rate lift
  (ADR-005); the default cost objective is a different policy.

## Non-goals

- Making the gate pass. The gate is expected to fail until the evidence supports promotion.
- Treating a fallback choice as a policy's own evidence.
