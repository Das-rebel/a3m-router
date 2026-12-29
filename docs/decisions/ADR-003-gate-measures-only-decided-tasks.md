# ADR-003: The rollout gate measures a policy only on the tasks it decided

- Status: **Accepted**
- Date: 2026-12-28
- Informs: [ADR-001](ADR-001-experience-driven-router.md), [ADR-002](ADR-002-heterogeneous-benchmark-corpora.md)
- Evidence: [LLMROUTERBENCH_MULTI_SLICE_RESULTS.md](../LLMROUTERBENCH_MULTI_SLICE_RESULTS.md)

## Context

The rollout gate compares the memory challenger against baselines so that promotion can be
decided on evidence rather than intent. Several defects made the gate untrustworthy.

**1. A policy that never decided could pass.** A memory policy that cannot choose a candidate
falls back to another policy's choice — the legacy selector, then the historical model. Those
fallback trials were counted as the memory policy's own outcomes. On `emorynlp/test`, where the
challenger backed off on every holdout task, it inherited the historical model's perfect score
and the gate returned `pass`. The policy that produced it had selected nothing at all.

**2. The historical-model baseline was unavailable.** Every slice returned
`insufficient_evidence`, so the gate could not produce a verdict. LLMRouterBench timestamps
each model's run in the result filename, which gives an offline table a real temporal dimension,
but the adapter did not read it.

**3. A positive point estimate was treated as proof of superiority.** The gate compared lift
point estimates, so a difference whose confidence interval crossed zero could pass. This was
observed directly: the five-slice pool's lift of +0.0184 has a 95% interval of
[-0.0103, 0.0460], and it was being reported as a win.

**4. The decision record and the implementation disagreed.** This ADR originally stated that the
historical baseline is "a reference, not a target", while the implementation still made
`lift_over_historical_model` a **blocking** criterion and counted historical-baseline
availability towards `insufficient_evidence`. An accepted decision that the code contradicts is
worse than no decision at all, because readers trust the record.

**5. Comparators used different denominators.** The oracle gap compared the oracle's
full-holdout rate against the memory policy's selected-only rate, and the cost criterion mixed a
selected-only cost with a baseline cost measured over a different task set.

## Decision

**A policy's score is the score of the tasks it decided, judged by an interval, and the
historical baseline never blocks.**

### Selected-only measurement

- `TournamentPolicyMetrics` reports `selectedTrials`, `selectedVerifiedSuccesses`,
  `selectedVerifiedFailures`, `selectedVerifiedSuccessRate`, `selectedTotalCostUsd` and
  `selectedCostPerVerifiedSuccessUsd`, excluding fallback trials.
- There is **no** fallback from the selected-only rate to the backoff-inflated overall rate. A
  policy with no selection of its own cannot pass.
- `uniqueSelectedTasks` and `uniqueSelectedTasksWithVerifiedOutcome` count **distinct** holdout
  tasks the policy decided, so repeated trials of the same task cannot inflate task coverage.
  `selectionCoverage` reports them against the complete holdout.

### Selection coverage

- `gates.minSelectedTasks` (default 20) and `gates.minSelectedTaskCoverage` (default 0.5) are
  required. Rationale, stated explicitly as **structural and not empirical**: the selected-only
  comparison is conditioned on the policy's own decisions, so a rollout decision must not rest on
  fewer decided tasks than the holdout minimum, and below half the holdout the estimate describes
  a narrow subset rather than the workload. These are design floors for the size of the decision,
  not measured thresholds.
- Falling below either is **insufficient evidence** (inadequate sample size), not a fail.

### Confidence-aware lift

- `lift_over_global_baseline` is decided by the **lower bound** of the seeded paired bootstrap
  interval: the lower bound must exceed the registered threshold. A positive point estimate whose
  interval crosses the threshold does not pass.
- Missing confidence evidence makes the run `insufficient_evidence`.
- The point estimate and the full interval stay visible in the criterion and its note.

### The historical baseline is a reference

- `lift_over_historical_model` is **non-blocking** (`blocking: false`) and has no threshold. It
  is reported for diagnostics only.
- Historical-baseline availability no longer contributes to `insufficient_evidence`.
- `minLiftOverHistoricalModel` is removed from the gate configuration. The historical baseline
  selects only models that had already solved the task, so it is a time-restricted per-task
  oracle: it is a reference for distinguishing "no evidence yet" from "no improvement", never a
  promotion target.

### Total policy impact is reported separately from efficacy

- `comparisonVsLegacyFullWorkload` compares the memory policy **including its fallbacks** with
  the legacy A3M selector over the **same complete holdout**. This is the total policy impact.
- `comparisonVsGlobalBaseline` remains the selected-only efficacy diagnostic.
- `lift_vs_legacy_a3m_full_workload` blocks **when a legacy selector was supplied**. When none
  was supplied the comparison is unavailable, the criterion says so, and `canaryAllowed` is
  false: a canary requires the production comparator to have been evaluated and to have passed.

### Same-denominator metrics

- The oracle gap is computed on the **matched** task set where both the oracle and the memory
  policy produced a verified outcome (`oracleGapOnMatchedTasks`).
- The cost criterion uses the policy and baseline costs from the same-task comparison, so both
  sides use the same candidate decisions and the same task set.
- Unknown and unverified outcomes stay out of verified-success denominators.

## Consequences

- Every slice produces a real verdict, and the verdicts are stricter: with the interval rule, the
  five-slice pool's +0.0184 no longer passes, and `emorynlp/test` is `insufficient_evidence`
  rather than a pass.
- A gate that passes on the available comparator still cannot authorise a canary without the
  production comparator.
- The historical baseline remains useful diagnostics without being able to block.
- Production routing stays legacy-authoritative, no canary is started, and `activationAllowed`
  remains false.

## Non-goals

- Making the gate pass. The gate is expected to fail until the evidence supports promotion.
- Treating a fallback choice as a policy's own evidence.
- Using the historical baseline as a promotion target.
