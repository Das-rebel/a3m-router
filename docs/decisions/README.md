# Decision graph

The decision records in this directory form A3M's **decision graph**: each ADR is a node, and the
links between them (informs, refines, supersedes, responds-to) are the edges. `ADR-001` is the
root decision that the rest of the graph hangs off.

A finding is only allowed into the graph when it has an **evidence artifact**. Every node below
names the artifact that justifies it.

## Nodes

| ADR | Title | Status | Date | Edges |
|---|---|---|---|---|
| [ADR-001](ADR-001-experience-driven-router.md) | Make A3M an experience-driven, memory-based router | Accepted | 2026-12-23 | root |
| [ADR-002](ADR-002-heterogeneous-benchmark-corpora.md) | Measure routing policies on heterogeneous corpora | Accepted | 2026-12-28 | informs ADR-001 |
| [ADR-003](ADR-003-gate-measures-only-decided-tasks.md) | The rollout gate measures a policy only on the tasks it decided | Accepted | 2026-12-28 | informs ADR-001, informs ADR-002 |
| [ADR-004](ADR-004-fingerprint-is-request-identity.md) | The request fingerprint is the request identity | Accepted | 2026-12-28 | informs ADR-001, informs ADR-002 |
| [ADR-005](ADR-005-objective-must-match-gate.md) | A router's selection objective must match the criterion it is judged by | Accepted | 2026-12-28 | informs ADR-001, informs ADR-003 |
| [ADR-006](ADR-006-release-publishing-pipeline.md) | Publish from CI on Node 22 with a re-triggerable workflow | Accepted | 2026-12-28 | none (operational) |
| [ADR-007](ADR-007-rollout-gate-contract.md) | The rollout gate requires an interval, a real selection, and the production comparator | Accepted | 2026-12-28 | informs ADR-001, ADR-002, ADR-003, ADR-005 |
| [ADR-008](ADR-008-model-version-provenance.md) | Model-version provenance is explicit, classified and never inferred | Accepted | 2026-12-29 | informs ADR-001, ADR-004 |
| [ADR-009](ADR-009-verified-workload-evaluation.md) | A verified workload evaluation is judged by an independent verifier, not by transport success | Accepted | 2026-12-29 | informs ADR-001, ADR-008 |
| [ADR-010](ADR-010-litellm-evidence-layer.md) | A3M can record execution evidence alongside LiteLLM as an optional evidence layer | Accepted | 2026-12-29 | informs ADR-001, ADR-009 |
| [ADR-011](ADR-011-evidence-first-routing-decision-model.md) | Use an evidence-first, pluggable routing decision model; do not reintroduce Jev | Accepted (architecture; rollout gated) | 2026-12-31 | refines ADR-001, informs ADR-002, ADR-003, ADR-005, ADR-008, ADR-009 |
| [ADR-012](ADR-012-preserve-router-execution-product.md) | Preserve A3M's routing and execution product; memory is its compounding intelligence layer | Accepted (strategic architecture; rollout gated) | 2026-12-31 | refines ADR-001 and ADR-011; informs ADR-002, ADR-005, ADR-009, ADR-010 |
| [ADR-013](ADR-013-one-active-routing-milestone.md) | One active routing milestone; scope follows evidence | Accepted (delivery policy) | 2027-01-01 | refines ADR-001, ADR-011, ADR-012 |
| [ADR-014](ADR-014-isolated-verifier-execution.md) | Isolated and reproducible verifier execution; the signing key never enters the sandbox | Accepted | 2026-12-31 | refines ADR-009 and ADR-015; informs ADR-001 |
| [ADR-015](ADR-015-typed-evidence-and-trajectory-learning.md) | Typed evidence and trajectory-level learning; one verified trajectory is one quality observation | Accepted | 2026-12-31 | refines ADR-009 and ADR-011; informs ADR-001 |
| [ADR-016](ADR-016-prove-or-reject-memory-routing-hypothesis.md) | Prove or reject the memory-routing hypothesis before continued optimisation | Accepted (evaluation and delivery policy) | 2027-01-02 | refines ADR-013; informs ADR-003, ADR-005, ADR-009, ADR-011 |

## Graph shape

```
                        ADR-001  experience-driven, memory-based router
                            |
        +-------------------+-------------------+-------------------+
        |                   |                   |                   |
    ADR-002             ADR-003             ADR-004             ADR-005
 heterogeneous         gate measures       fingerprint is       objective must
 corpora               only decided tasks  request identity     match the gate
        |                   |                   |                   |
        +-------------------+-------------------+-------------------+
                            |
                        ADR-009  verified workload evaluation (signed receipts)
                            |
                        ADR-010  optional LiteLLM evidence layer
                            |
                        ADR-011  evidence-first decision model
                            |
               pluggable policies, hard gates, session-aware
               economics; Jev remains a deprecated alias only
                            |
               ADR-012 preserves gateway, routing, fallback,
               ensemble and framework-adapter surfaces
                            |
               production remains legacy until independent
               matched-task evidence passes the rollout gate
                            |
                        ADR-013 one active milestone
                            |
               one challenger, one proving workload,
               one end-to-end evidence-to-decision loop
                            |
                        ADR-016 prove or reject
                         the memory hypothesis
                            |
               bounded matched or randomised evaluation;
               one repair cycle, then thesis review if it fails
                            |
               ADR-015 typed evidence; one trajectory =
               one quality observation; hierarchical identity
                            |
               ADR-014 isolated verifier execution;
               sandbox boundary, signer outside the sandbox
```

## Findings ledger

The findings that produced these decisions, and the artifact that backs each one. Each row
identifies its evidence class: reproducible internal measurement, independent automated
benchmark evaluation, submitter-reported claim, simulation, or repository adoption status.
These classes are not interchangeable; an author-reported number or simulation is not treated
as independently verified benchmark performance.

| Finding | Evidence artifact | Decision |
|---|---|---|
| A policy that always backs off inherited another policy's score and produced a `pass` verdict on `emorynlp/test` | `docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md` (gate corrections) | ADR-003 |
| The historical-model baseline was unavailable, so every slice returned `insufficient_evidence` | `docs/LLMROUTERBENCH_ADAPTER.md` (run timestamps) | ADR-003 |
| The near-duplicate test merged distinct requests: 118 training episodes collapsed to 11, so the quality estimate stopped discriminating and selection fell through to the cost tie-break | `src/learning/retrieval.ts`, `test/retrieval.test.ts` stages 6c/6d | ADR-004 |
| The challenger's default objective (cost per verified success) was misaligned with the gate criterion (success-rate lift) | `docs/CONFIGURATION.md` (`A3M_MEMORY_OBJECTIVE`) | ADR-005 |
| On a single-dataset slice the challenger reached parity only; per-intent routing on those corpora has at most +0.0151 headroom and is worse on `gpqa/test` | `docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md` (corpus headroom) | ADR-002 |
| On a heterogeneous pool the challenger showed a small positive lift (0.6523 to 0.6777, +0.0184 at 0.86x the cost) and selected 7 distinct candidates instead of 1-2 | `docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md` (heterogeneous pool) | ADR-002 |
| That lift is **not statistically established**: the five-slice interval crosses zero ([-0.0103, 0.0460]) and only one of four pool compositions separates from zero | `docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md` (uncertainty), `src/evaluation/bootstrap.ts` | ADR-002 |
| The publish workflow ran on Node 20, where Vitest's reporter needs `Map.groupBy` (Node 21+), so the test gate aborted the publish | `.github/workflows/npm-publish.yml` | ADR-006 |
| **The accepted decision and the implementation disagreed**: ADR-003 said the historical baseline was a reference, while the gate still made `lift_over_historical_model` blocking and counted its availability towards `insufficient_evidence` | `src/benchmark/modelTournament.ts`, ADR-003 | ADR-003 |
| A positive point estimate could pass a superiority gate: the five-slice lift of +0.0184 has a 95% interval of [-0.0103, 0.0460] | `src/evaluation/bootstrap.ts`, `docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md` | ADR-003 |
| The oracle gap compared the oracle's full-holdout rate against the memory policy's selected-only rate — different denominators | `src/benchmark/modelTournament.ts` | ADR-003 |
| The production comparator (the legacy A3M selector) was never evaluated in the offline runs, so `legacy_a3m` was unavailable | `docs/LLMROUTERBENCH_ADAPTER.md` | ADR-003 |
| Recombining the same five slices is not evidence: across 26 pool compositions and two seeds only 2 separated from zero with the same sign | `docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md` (composition sweep) | ADR-002 |
| A policy that backed off on every holdout task could still present a score; repeated trials could inflate "tasks decided"; selected-only efficacy and full-workload impact were conflated | `src/benchmark/modelTournament.ts`, `test/modelTournament.test.ts` | ADR-007 |
| None of the 19 locally inspected provider configurations declared `modelVersions`, so every gateway record used `@unknown`; immutable dated model identifiers were ignored and a mutable alias was indistinguishable from an unknown version | `src/identity/modelVersionProvenance.ts`, `tests/identity/modelVersionProvenance.test.ts` | ADR-008 |
| There was no task-level outcome contract, no per-criterion result, no verifier provenance validation, and no audit/replay ledger for workload evidence | `src/evaluation/workloadContract.ts`, `src/learning/workloadLedger.ts`, `src/benchmark/workloadEvaluation.ts` | ADR-009 |
| The evaluator accepted caller-supplied `taskOutcome` labels and turned them into training episodes with a synthesized verifier identity and reliability 1; a verifier id string was treated as proof a verifier ran | `src/evaluation/verifierReceipt.ts`, `src/evaluation/codingVerifier.ts`, `tests/evaluation/verifierReceipt.test.ts` | ADR-009 (updated) |
| The default pre-registration was dated 1970-01-01 | `src/benchmark/workloadEvaluation.ts` | ADR-009 (updated) |
| Cost was per-request only and a missing cost was silently treated as zero | `src/learning/workloadLedger.ts`, `src/benchmark/workloadEvaluation.ts` | ADR-009 (updated) |
| A3M had no way to gather execution evidence from a gateway the customer already runs (LiteLLM); evidence could only come from A3M's own proxy | `python/a3m/litellm_evidence.py`, `tests/python/test_litellm_evidence.py` | ADR-010 |
| There was no CLI to run the trusted coding verifier and record a receipt-backed outcome for a real repository task | `src/cli.ts` (`workload verify`), `examples/coding-pilot/run_dogfood.mjs`, `tests/tools/workloadCli.test.ts` | ADR-009 |
| A verifier identity string was not proof a verifier ran: caller-supplied commands and outcomes could become verified evidence | `src/evaluation/verifierPolicy.ts`, `src/evaluation/codingVerifier.ts`, `src/evaluation/verifierReceipt.ts` | ADR-009 (updated) |
| Request records were counted as completed tasks: one task with four requests could count as four successes | `src/benchmark/workloadReport.ts`, `tests/benchmark/workloadReport.test.ts` | ADR-009 (updated) |
| The recommendation could infer an incumbent and compare several alternatives without correction; the 1970 placeholder pre-registration and caller-supplied confidence were accepted | `src/benchmark/workloadReport.ts`, `src/evaluation/workloadContract.ts` | ADR-009 (updated) |
| There was no report turning audited workload evidence into the six audit answers | `src/benchmark/workloadReport.ts`, `tests/benchmark/workloadReport.test.ts` | ADR-009 |
| There was no common decision-policy interface: the legacy heuristic, Monte Carlo shadow policy and memory challenger used different inputs and constraints | `src/routing/decisionPolicy.ts`, `tests/routing/decisionPolicy.test.ts` | ADR-011 |
| There was no direct estimate of verified task success from task-level outcomes; posteriors were process-local and fed by unauthenticated signals | `src/learning/authenticatedOutcomeLearning.ts`, `src/learning/taskSuccessEstimator.ts`, `tests/learning/` | ADR-011 |
| There was no report turning audited workload evidence into the six audit answers (completion per task, acceptance/regression, cost per passing task, cost drivers, cheaper-model trade-off, recommendation) | `src/benchmark/workloadReport.ts`, `tests/benchmark/workloadReport.test.ts` | ADR-009 |
| The production `auto` route still depends on hand-tuned feature/tier/strength rules; JEV is already removed and `jev-auto` is only a compatibility alias | `src/routing/advancedRouter.ts`, `README.md` | ADR-011 |
| A3M has accepted upstream baseline contributions in RouterEval and MMR-Bench, and accepted community resource listings; these are adoption/integration outcomes, not independent ranking claims. MMR-Bench PR text reports 67% / 63.5% / 0.86 but no independent run artifact was attached | `docs/ECOSYSTEM_ADOPTION_HISTORY.md`, RouterEval #4, MMR-Bench #4 | ADR-012 |
| RouterArena #152 produced a genuine free-tier automated score (50.59%, 0.5234, $0.0381/1K) but robustness was 0.0000 and malformed; the PR was closed without merge. RouterArena #189's 96.77% / 0.9404 was rejected for ground-truth synchronisation on 8,015 rows and placeholders. PR #204 is incomplete | `docs/ECOSYSTEM_ADOPTION_HISTORY.md`, RouterArena #152/#189/#204 evaluation threads | ADR-012 |
| Browser Use, CrewAI and AutoGPT upstream integration proposals were closed without merge; fork-level integrations and A3M-owned adapters must not be called upstream adoption | `docs/ECOSYSTEM_ADOPTION_HISTORY.md`, upstream PR records | ADR-012 |
| The local 200-query tier benchmark stores 67 as a percentage, not a count; its confusion matrix contains 134/200 exact and 192/200 within-one-tier classifications | `benchmark-results.json`, `docs/BENCHMARK.md` | ADR-012 |
| The router product must preserve deterministic tier routing, failover and optional parallel execution; memory is the customer-specific intelligence layer, not a replacement for the gateway | `src/ensemble/parallelExecutor.ts`, `integrations/browser-use/`, `docs/PRODUCT_VISION.md` | ADR-012 |
| The Monte Carlo shadow posterior is process-local and no verified outcome update path was found in the routing flow; it must not be described as adaptive learning until evidence ingestion and persistence are wired | `src/routing/shadowDecision.ts`, `src/decision/posteriorStore.ts` | ADR-011 |
| Memory and Monte Carlo shadow routes must not rank candidates that legacy eligibility removed; memory shadow also previously asserted tool and streaming support without evidence | `src/routing/advancedRouter.ts`, `tests/routing/routerScoring.test.ts` | ADR-011 (implemented on PR #85 branch) |
| Runtime provider registration previously defaulted an omitted price to `{0,0}`, making unknown pricing indistinguishable from free; the batch route could select the first low-input-price catalogue entry without respecting per-prompt eligibility | `src/providers/providerConfig.ts`, `src/routing/advancedRouter.ts`, `tests/routing/routerScoring.test.ts` | ADR-011 (implemented on PR #85 branch) |
| The legacy `updateModelProfile()` helper could change routing quality priors from caller-supplied ratings without verifier provenance | `src/routing/advancedRouter.ts`, `tests/routing/routerScoring.test.ts` | ADR-011 |
| RouterArena selection-only used MiniMax-M3 for 93.3–95.2% of predictions; this is a legacy-stateless selection distribution, not an official score or a memory-policy result | `docs/BENCHMARK_STRATEGY_V1.md` §10.5 | ADR-011 |
| LLMRouterBench offline sweep showed -7.36 pp mean selected-only lift against a training-split best-fixed comparator across 21 comparable slices; all-split reuse makes it exploratory rather than an independent generalisation test | `docs/BENCHMARK_STRATEGY_V1.md` §10.4 | ADR-011

## Active delivery decision (ADR-013)

**One active milestone:** close the evidence-to-decision loop on the existing coding workload pilot. Coding is the first objective-verification proving ground, not A3M's product boundary.

| Role | Current decision |
|---|---|
| Production incumbent | Legacy deterministic router |
| Active challenger | A3M evidence/memory policy only |
| Evaluation controls | Best fixed eligible, cheapest eligible and random eligible |
| Preserved, not expanded | Gateway, bounded failover, optional ensemble, resilience modules and existing adapters |
| Deferred | New router/classifier implementations, Monte Carlo/Thompson/ecological expansion, semantic vector retrieval, new agent topologies and broad benchmark adapters |

The next implementation sequence is: (1) one canonical runtime decision context and eligible pool, (2) correctly scoped and once-per-trajectory authenticated task evidence, then (3) a pre-registered matched coding-workload comparison with full-workflow economics. The legacy route remains authoritative until the rollout gate passes.

[ADR-016](ADR-016-prove-or-reject-memory-routing-hypothesis.md) makes the memory challenger explicitly falsifiable: the first comparison must use a complete matched outcome matrix or randomised live policy assignment; no off-policy estimator is in the first milestone; a valid failure permits one bounded root-cause repair and fresh holdout, then pauses memory optimisation if it fails again. Missing or unsupported outcomes yield `insufficient_evidence`, never invented counterfactuals.

A new paper, benchmark, integration or brainstorm is not automatically roadmap work. It must identify a measured blocker in this milestone and pass ADR-013's scope gate. ADR-012's preservation decision means compatibility, not a commitment to expand every optional capability.

| Several accepted policy alternatives and preserved execution modes had no single active delivery milestone; the product sequence and PR scope allowed independent workstreams to compete | `docs/decisions/ADR-011-evidence-first-routing-decision-model.md`, `docs/decisions/ADR-012-preserve-router-execution-product.md`, `docs/PRODUCT_VISION.md` §9, PR #85 (98 commits / 74 changed files at ADR-013 adoption) | ADR-013 |
| Customer-specific memory remains the strategic differentiator but had not earned a reproducible performance advantage; the historical memory replay was negative and exploratory, while other benchmark artifacts were selection-only, invalid or oracle smoke tests | `docs/SOTA_DELIVERY_PLAN.md`, `docs/BENCHMARK_STRATEGY_V1.md` and the historical results recorded in PR #85 | ADR-016 |

## What the graph does not yet contain

- No decision authorises production routing on memory evidence. The rollout gate returns `fail`
  on every measured corpus, and where one composition passes, the production comparator has still
  not been evaluated, so no canary is permitted. Legacy routing stays authoritative (ADR-001).
- No decision authorises an npm publish from a web-login session token; npm's policy requires a
  granular/automation token with 2FA bypass (ADR-006).
- No decision authorises a replacement classifier/router or production activation. ADR-011 accepts the architecture and policy-comparison programme, not an implementation winner. Legacy remains authoritative until a pre-registered matched-task evaluation passes.
