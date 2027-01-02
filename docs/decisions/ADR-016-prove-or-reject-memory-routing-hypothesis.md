# ADR-016: Prove or reject the memory-routing hypothesis

- Status: **Accepted (evaluation and delivery policy)**
- Date: 2027-01-02
- Refines: [ADR-013](ADR-013-one-active-routing-milestone.md)
- Informs: [ADR-003](ADR-003-gate-measures-only-decided-tasks.md), [ADR-005](ADR-005-objective-must-match-gate.md), [ADR-009](ADR-009-verified-workload-evaluation.md), [ADR-011](ADR-011-evidence-first-routing-decision-model.md)
- Purpose: preserve the customer-specific memory strategy as the primary falsifiable hypothesis without treating it as a predetermined winner or creating an indefinite optimisation loop.

## Context

A3M's product thesis is that customer-owned, version-aware execution memory can improve model selection for a customer's actual workload. This is a promising differentiator, but it is not yet an established performance advantage.

The available evidence does not justify assuming that memory routing wins:

- The historical offline LLMRouterBench replay recorded mean selected-only lift of **-0.0736** against best-fixed across 21 comparable slices (22 evaluated, 8 skipped); the experiment is explicitly exploratory because its split reuses evaluation outcomes. It is a warning signal, not a clean independent estimate.
- The RouterArena PR #152 run recorded 50.59% accuracy and 0.5234 arena score, with malformed robustness output (0.0000); it was not an accepted leaderboard placement.
- RouterArena PR #189's 96.77% / 0.9404 result was rejected for ground-truth synchronisation and placeholders; it is invalid and must not be used.
- The local tier benchmark measures routing-tier classification, not model-answer quality or end-to-end task completion.
- The Terminal-Bench smoke run used an oracle harness and did not measure A3M routing.

These results must not be conflated. They establish neither that memory is the wrong approach nor that it is already competitive.

## Decision

### 1. Memory is the primary hypothesis, not a protected conclusion

Keep the A3M customer-specific evidence/memory policy as the **only active challenger** under ADR-013. Keep the deterministic legacy router as the production incumbent.

The challenger must earn continued investment by demonstrating a useful, reproducible improvement on authorised held-out work. Do not interpret its architectural importance or strategic attractiveness as evidence that it performs better.

Do not activate it in production on the basis of offline selection scores, architecture claims, dogfood verifier success, green CI or a single positive point estimate.

### 2. Use the simplest valid first comparison

The first decision-grade experiment must compare, on one pre-registered coding workload:

1. Legacy A3M incumbent.
2. A3M memory challenger.
3. Best-fixed eligible model, selected using training/validation data only.
4. Cheapest eligible model, using the pinned prices and hard eligibility constraints in force for the task.
5. Random eligible model, with a recorded seed.

"Best fixed" and "strongest fixed model" are one comparator unless a separately defined estimand makes them meaningfully different. Do not duplicate the same baseline under two names.

Use one of these evaluation designs for the primary claim:

**A. Complete matched outcome matrix.** Use this only where each candidate has actually been run on the same tasks under comparable conditions and independently verified. Select the memory policy and best-fixed baseline on training/validation data; assess both on a locked, task-family/repository/time-separated holdout. Only observed candidate outcomes count. The oracle may be shown as a diagnostic upper bound only when its full candidate outcome matrix exists.

**B. Randomised live policy assignment.** For full agent-task evaluation where candidates are not all run on every task, assign logical tasks to the pre-registered policy arms using a reproducible randomisation schedule. Record the assignment probability, policy version, candidate pool and task stratum before execution. Keep the agent harness, tool definitions, task reset, verifier, budget and environment constant. Analyse by assigned policy arm; report exclusions and incomplete trajectories. Paired repeats may be used only where tasks are resettable, repeatable and the extra spend is authorised.

Choose the design that the available data and benchmark permit. Pre-register exactly one primary estimand and design. Do not combine incompatible designs into a single headline estimate.

### 3. No off-policy estimator in the first milestone

Do not implement inverse-propensity scoring, doubly robust estimation or another off-policy estimator as a prerequisite for the first experiment.

A candidate that was not selected for a task has an **unobserved outcome**, not a failure, success or counterfactual. Selected-only replay is not an unbiased estimate of a different policy. If the data do not support a valid matched or randomised comparison, return `insufficient_evidence`.

Propensity-aware/off-policy methods may be reconsidered only in a later, separately approved ADR after the randomised or fully observed baseline exists and a measured limitation justifies the complexity.

### 4. Keep the first experiment bounded and interpretable

Freeze before execution:

- Primary outcome and estimand.
- Policy arms and policy versions.
- Common eligible candidate pool and exact model/version manifest.
- Task set, benchmark release, repository/source grouping and holdout hash.
- Agent harness, tools, context policy, runtime image and verifier.
- Price source, price timestamp and measured-cost source.
- Assignment seed and probabilities, if randomised.
- Minimum sample/power rationale, repeat count and missing-data rules.
- Quality non-inferiority margin and minimum economically meaningful improvement.
- Statistical method, confidence level, stopping rule and exclusions.
- Maximum inference and infrastructure spend.

Set the non-inferiority margin and economic hurdle from the workload's customer value, risk and expected variance **before** seeing test outcomes. Do not invent a universal percentage and do not tune thresholds after results are visible.

Use paired estimates and confidence intervals when the design supports pairing. Otherwise use the pre-registered randomised-arm estimand. Report effect sizes and uncertainty, not just a pass/fail label. Do not let a composite score hide a quality, security or hard-constraint failure.

### 5. Give the hypothesis one evidence-led repair cycle

If the first valid, adequately informative evaluation fails the registered quality or economic gate:

1. Stop challenger promotion and keep production on legacy.
2. Diagnose the measured failure using the existing evidence: eligibility, task signatures, memory coverage, evidence validity, model-version provenance, calibration, session economics or policy selection.
3. Permit **one bounded repair cycle** addressing the identified root cause, with a pre-declared acceptance test.
4. Retest on a fresh, untouched holdout or a new authorised workload sample.

If the repaired challenger again fails, pause memory-policy optimisation and revisit the product hypothesis and differentiation. Do not keep changing retrieval, policy parameters or algorithms until a benchmark happens to turn positive.

An evaluation that is underpowered, invalid, lacks common support or has incomplete costs is not a failure or a win; it is `insufficient_evidence`. Fix the evidence defect rather than tuning the policy.

### 6. Define SOTA as a vector of independently visible outcomes

A3M may claim a benchmark-specific advantage only when the exact benchmark, release, task set, candidate versions, harness, verifier, execution mode, measured costs and commit are reproducible.

Keep these result families separate:

- Request-level model routing.
- Full agent-task completion.
- Customer-specific adaptation over time.
- Cost and latency over the complete execution trajectory.
- Operational reliability, security and privacy.

At minimum report verified task success, cost per verified success, end-to-end time to success, router overhead, candidate coverage, eligibility violations, fallback/retry effects, uncertainty and evidence exclusions. Offline replay, live inference, selection-only prediction, oracle diagnostics and harness smoke tests are different evidence classes.

A parameter without adequate evidence is **unmeasured**, not an estimated high score. Any composite score must have pre-registered weights, preserve the component metrics and fail closed on critical quality or security violations.

### 7. Stop/go consequences

- A valid memory win may justify the next independently approved workload and rollout-gate review; it does not itself authorise production activation.
- A valid memory loss triggers the bounded diagnosis and repair rule above.
- An invalid or underpowered run yields `insufficient_evidence`.
- No result authorises paid inference beyond the experiment's explicit spend approval.
- New algorithms, broad benchmark adapters and additional workload verticals remain deferred unless the evidence identifies a specific capability gap that the current milestone cannot address.

## Consequences

- ADR-013 remains the single active delivery milestone.
- The memory policy remains the only active challenger, but its continued investment is evidence-contingent.
- The first evaluation avoids unnecessary off-policy estimator complexity.
- Benchmark breadth is a staged research catalogue, not a parallel implementation queue.
- SOTA claims become benchmark-specific, reproducible and component-visible.
- Legacy routing remains authoritative until the existing rollout gate is independently satisfied.

## Rejected alternatives

- **Assume memory will win because it is the product differentiator:** rejected; strategic differentiation is a hypothesis, not performance evidence.
- **Add an off-policy estimator before a valid experiment exists:** rejected; the first comparison should use directly observed matched outcomes or randomised assignment.
- **Run every public benchmark in parallel:** rejected; this creates cost and activity before the first loop is trustworthy.
- **Keep tuning until a positive result appears:** rejected; the repair cycle and fresh holdout prevent benchmark overfitting.
- **Collapse every capability into one SOTA number:** rejected; a composite cannot hide quality, cost, latency, reliability or security trade-offs.
