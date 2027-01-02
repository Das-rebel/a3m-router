# A3M SOTA Delivery Plan

- Status: **Active execution plan**
- Last reviewed: 2027-01-02
- Governing decisions: [ADR-013](decisions/ADR-013-one-active-routing-milestone.md), [ADR-016](decisions/ADR-016-prove-or-reject-memory-routing-hypothesis.md)
- Current implementation baseline reviewed: `feat/coding-model-audit-report` at `a5eb83945ef88f147a36ae3590dc545435294318`
- Current parent PR: [#85](https://github.com/Das-rebel/a3m-router/pull/85), open draft. This document branch is stacked on that branch; do not merge it into `main` ahead of its parent.

## 1. Mission and definition of success

A3M is a self-hosted multi-model router and execution layer. Its proposed differentiator is customer-owned, version-aware memory of what actually completes each customer's work.

The product objective is:

> Minimise total cost and time per independently verified successful task, subject to customer-defined quality, security, privacy, compatibility, capability, latency and budget constraints.

SOTA is not a claim that A3M has the most policies, integrations, supported providers or benchmark adapters. It is an evidence-backed position on the quality-cost-latency frontier for clearly specified workloads.

The strategic memory thesis is a **falsifiable hypothesis**, not a predetermined winner. ADR-016 defines the experiment and the stop/repair rule.

## 2. Evidence baseline: what is known and what is not

| Evidence | Observed result | What it supports | What it does not support |
|---|---|---|---|
| Historical LLMRouterBench offline replay | 22 slices evaluated, 8 skipped; 21 comparable slices reported mean selected-only memory lift of -0.0736 vs best-fixed, median -0.0517; 4 better, 14 worse, 3 tied | A warning that memory did not show broad lift in this exploratory replay | A clean independent estimate: the historical release/split reused evaluation outcomes and was explicitly exploratory |
| RouterArena PR #152 | 50.59% accuracy, 0.5234 arena score, about $0.0381/1K; robustness 0.0000/malformed | A historical genuine inference attempt and its limitations | An accepted leaderboard placement, a valid robustness score or memory-challenger performance |
| RouterArena PR #189 | 96.77% / 0.9404 submission rejected for ground-truth synchronisation and placeholder rows | An integrity failure to guard against | A valid A3M score; it must never be quoted as performance evidence |
| Local tier benchmark | 67% exact and 96% within-one-tier on 200 queries | Internal routing-tier classification behaviour | Model-answer accuracy, task completion or general SOTA |
| Terminal-Bench smoke | Four oracle trials resolved in a harness smoke test | Harness plumbing can execute a small smoke test | A3M routing quality or a benchmark score |
| Dogfood verifier run | One local repo task verified with no model inference; cost unavailable | Receipt and verifier plumbing for that specific run | Router performance, cost efficiency or a powered comparison |

**Interpretation:** there is currently no demonstrated SOTA advantage. The historical evidence is mixed and, in the strongest memory-specific offline comparison, negative but exploratory. This warrants a valid experiment, not a declaration that memory is doomed or that it already wins.

## 3. Competitive measurement framework

Maintain separate scorecards for:

1. **Request-level routing:** model choice quality, eligibility correctness, router decision overhead and price/candidate coverage.
2. **Full agent-task completion:** independently verified task success, full trajectory cost, end-to-end time, retries, fallbacks and tool recovery.
3. **Customer-specific adaptation:** held-out lift over customer baselines, cold-start performance, evidence efficiency, version drift and performance over time.
4. **Operational trust:** verifier isolation, evidence authenticity, privacy, durable state, reproducibility and failure recovery.

For any parameter without a valid measurement, publish **unmeasured**. Do not assign a high score from architectural intent. If a composite is ever published, pre-register its weights and retain every component score; critical quality, safety or security failures cannot be averaged away.

Required parameters:

| Parameter | Primary measurement |
|---|---|
| Verified task success | Official or independently defined task postcondition pass rate |
| Cost efficiency | Actual total billed cost / independently verified successes |
| Quality-cost frontier | Dominance against legacy, best-fixed and cheapest-eligible |
| Time to success | End-to-end wall-clock time to verified completion; median and p95 |
| Routing overhead | p50/p95/p99 decision latency, separate from provider latency |
| Long-horizon reliability | Verified completion per logical task trajectory |
| Session adaptation | Session-level outcome and economics; unnecessary switch rate |
| Cache economics | Actual cache read/write/miss and rebuild cost where provider semantics permit |
| Memory effectiveness | Pre-registered held-out lift over incumbent and controls |
| Cold-start | Performance before sufficient customer-specific evidence exists |
| Generalisation | Held-out task families, repositories, time periods and model versions |
| Eligibility | Hard-constraint violation rate; target is zero |
| Fallback resilience | Final verified completion and full cost after retry/fallback |
| Evidence quality | Authenticated, correctly scoped, once-per-trajectory quality outcomes |
| Learning efficiency | Improvement versus amount/cost of verified feedback |
| Security/privacy | Sandbox enforcement, provenance, secret isolation and data minimisation |
| Operational reliability | Persistence, replay, idempotency, error recovery and reproducibility |
| Developer experience | Compatibility, integration correctness and actionable diagnostics |

## 4. Active delivery sequence

Only one milestone is active: close the evidence-to-decision loop on the coding workload pilot. Coding is the first objectively verifiable proving ground, not the product boundary.

### P0 — Runtime and evaluation correctness

Verify and fix the following findings on the current branch before trusting a tournament result:

- **Pricing units:** `advancedRouter.buildDecisionInput()` appears to pass per-1K profile rates into `DecisionCandidate.costPerMillionUsd`. Correct the conversion and add dimensional tests.
- **Canonical constraints:** decision context currently lacks real token estimates and request-level tools/streaming/context constraints. Populate only facts actually available; unknown remains unknown.
- **Eligibility:** remove fail-open challenger behaviour when the shared eligibility calculation errors. Do not invent eligible candidates.
- **Tournament challenger:** `workloadPolicyTournament.ts` currently defaults to query-neighbour, not the approved memory challenger.
- **Incumbent comparator:** wire the actual legacy selector into the CLI path, not just the library option.
- **Pricing for controls:** the CLI currently lacks a reliable price input path; do not mark pricing known or allow cheapest-eligible to run without actual usable prices.
- **Task identity/grouping:** do not derive semantic similarity from opaque task IDs. Preserve privacy-safe signatures plus source/task-family/repository/time grouping metadata.
- **Counterfactual validity:** missing outcomes for unselected candidates remain missing. Require a complete matched matrix or an ADR-016-compliant randomised design.
- **Library contract:** make evidence/receipt validation guarantees explicit and enforce them at public function boundaries where feasible.

Acceptance: unit tests prove dimensional correctness, common eligibility, correct policy wiring, real price handling and fail-closed insufficient-evidence behaviour. No performance claim is generated by this phase.

### P1 — Operational evidence-to-decision loop

Implement and test:

- Durable decision receipt storage in the configured runtime, not a process-local default in production.
- Stable correlation from decision request to logical task and candidate trajectory.
- Receipt/outcome linking that rejects cross-task and cross-candidate matches.
- Authenticated evidence ingestion in the real workflow.
- Exactly one task-quality update per unique candidate/task trajectory; individual request attempts remain available for cost and reliability.
- Durable posterior/memory persistence and safe restart/replay.
- Session continuity across turns, including previous candidate/version and actual cache economics.
- Unknown provider usage remains null, never silently zero.

Acceptance: a real verified task can be traced to its decision and, after a process restart, update memory exactly once. Duplicate imports and replays are no-ops; mismatches, contradictory evidence and forged receipts are rejected.

### P2 — Verifier security and reproducibility

Audit and test:

- Network allowlist must actually enforce destination restrictions; if unsupported, reject it rather than permitting unrestricted egress.
- Sandboxed execution must never mount and modify the original working repository.
- `isolate: false` must not bypass sandbox guarantees for untrusted repositories.
- Enforce actual writable-volume/disk limits, memory, CPU, pids and wall-clock limits.
- Keep signing secrets and provider credentials outside the sandbox.
- Pin and record verifier image digests; do not claim reproducibility with an unresolved mutable image tag.
- Validate worktree dependency links and symlinks within the container's mount namespace.
- Run real container-backed integration tests; skipped tests are not evidence that isolation works.

Acceptance: adversarial integration tests establish the declared security boundary, or the verifier fails closed.

### P3 — One decision-grade experiment

Follow ADR-016. Do not build an off-policy estimator in this milestone.

The primary policy arms are:

- Legacy A3M.
- A3M memory challenger.
- Best-fixed eligible model, selected on training/validation only.
- Cheapest eligible model using pinned actual prices and the same eligibility constraints.
- Random eligible model using a recorded seed.

Use one primary design:
- Full matched candidate outcome matrix only when each relevant candidate has actually been run and verified on the same tasks; or
- Randomised live assignment of logical tasks to pre-registered policy arms, with assignment probabilities recorded and an identical agent harness/environment/verifier.

Never treat unselected candidate outcomes as known. Never train or tune on the locked holdout. Use one best-fixed comparator; an oracle is diagnostic only and requires complete candidate outcomes.

Pre-register:
- primary estimand and outcome;
- policy/benchmark versions and common candidate pool;
- dataset/release, split and holdout hash;
- assignment plan, seed and propensity where relevant;
- sample-size/power rationale;
- quality non-inferiority margin;
- minimum economically meaningful improvement;
- full-cost and time measurement;
- confidence interval/statistical method;
- exclusions, missing data and stopping rules;
- maximum inference and infrastructure budget.

Set thresholds before execution based on customer value and workload risk. No paid inference without explicit spend approval.

Acceptance: the evaluation returns a reproducible estimate with uncertainty or `insufficient_evidence`. It cannot produce a positive recommendation from missing cost, unsupported counterfactuals or an invalid verifier.

### P4 — Evidence-led decision on the memory thesis

- **Valid win:** retain memory as the challenger and seek approval for the next independent workload and rollout-gate review. Production still remains legacy until separately authorised.
- **Valid loss:** stop promotion, diagnose the measured failure and permit one bounded root-cause repair cycle. Retest on a fresh holdout.
- **Second valid loss:** pause memory-policy optimisation and revisit the product thesis and differentiation.
- **Invalid or underpowered run:** report `insufficient_evidence`; fix the evidence problem, not the policy parameters.

No endless tuning and no adding new algorithms to rescue a weak result.

### P5 — Expand only after the first result is interpretable

After P4, use the measured gap to choose the next workload or technical investment. A public benchmark catalogue may include request-level router benchmarks and agentic coding/terminal benchmarks, but it is not an immediate implementation queue.

Revisit retrieval, calibration, feedback acquisition, candidate capability learning, session switching or alternative policy families only when a measured failure identifies the missing capability. A second workload vertical requires a separate scope decision.

## 5. Benchmark evidence classes

Every report must label each result as one of:

- **Live end-to-end inference:** actual model calls, agent trajectory, verifier, actual provider spend and elapsed time.
- **Complete offline outcome replay:** every relevant candidate outcome was actually observed for each evaluated task; no invented counterfactuals.
- **Selection-only prediction:** candidate choices without executing/verifying the chosen model; not task-performance evidence.
- **Oracle diagnostic:** an upper bound from a complete outcome matrix; never a deployable baseline.
- **Harness smoke test:** checks infrastructure; not router performance.
- **Vendor/submitter reported:** clearly labelled and not presented as independently reproduced.

Do not aggregate these evidence classes into a single headline score.

## 6. Scope guard and deferred work

ADR-013 remains binding. Keep legacy routing authoritative and memory shadow-only until the registered rollout gate passes.

Deferred unless a measured blocker and separate decision authorise them:
- New router classifiers or LLM judges.
- RouteLLM/RouterDC or additional learned policy implementations.
- Monte Carlo/Thompson/ecological algorithm expansion.
- Off-policy estimators for the first experiment.
- Semantic/vector retrieval expansion.
- New agent-stage controllers or ensemble defaults.
- Broad benchmark adapter proliferation.
- New framework integrations and additional workload verticals.

Preserve existing compatibility surfaces and fix defects that directly block the active milestone. Do not expand a preserved capability merely because it exists.

## 7. Delivery discipline

- Keep PR #85 separate from this documentation follow-up; this plan is stacked on its branch and must be retargeted/rebased after PR #85 merges.
- Use focused branches and PRs for P0/P1/P2 implementation changes.
- Do not force-push, reset or delete user work.
- Each PR must include its acceptance criteria, evidence artifact, focused tests and truthful documentation.
- Run typecheck, lint, build, targeted tests and full suites as appropriate. Run Python tests for Python evidence changes and real integration tests for infrastructure claims.
- Record commit SHA, exact commands, test counts, skips, execution mode and artifacts.
- Never describe planned work as completed, skipped tests as passed, offline replay as live inference, or a smoke test as a benchmark score.

## 8. Immediate next actions

1. Land ADR-016 and this plan with the decision graph and product/benchmark strategy references aligned.
2. Implement P0 as focused corrective PRs, beginning with pricing units and canonical decision context.
3. Complete P1's durable decision/outcome correlation and session-level integration.
4. Complete P2's real sandbox guarantees.
5. Pre-register and execute the first approved P3 experiment.
6. Apply the ADR-016 memory-thesis decision rule to the result.

**North star:** understand the request, choose only among eligible candidates, execute the task, verify its outcome, measure full cost and time, learn once from authenticated evidence, and make the next decision better.
