# ADR-013: One active routing milestone; scope follows evidence

- Status: **Accepted (delivery policy)**
- Date: 2027-01-01
- Refines: [ADR-001](ADR-001-experience-driven-router.md), [ADR-011](ADR-011-evidence-first-routing-decision-model.md), [ADR-012](ADR-012-preserve-router-execution-product.md)
- Purpose: make the accepted product direction executable and stop research breadth from becoming implementation scope.
- Evidence: the unranked policy alternatives in [ADR-011](ADR-011-evidence-first-routing-decision-model.md), the preserved execution modes and broad scorecards in [ADR-012](ADR-012-preserve-router-execution-product.md), the seven-step strategic sequence in [Product Vision §9](../PRODUCT_VISION.md), and the multi-workstream scope of PR #85.

## Context

A3M's product vision is already clear: a self-hosted multi-model router and execution layer whose differentiator is customer-owned, version-aware memory of what actually completes each customer's work.

The decision graph nevertheless leaves too many items looking equally actionable:

- ADR-011 names several possible learned routers, classifiers, Bayesian policies and agent controllers.
- ADR-012 correctly preserves the gateway, fallback, ensemble, resilience and integration surfaces, but preservation can be mistaken for a commitment to keep expanding each one.
- The benchmark programme spans many datasets and agent harnesses before one complete request-to-verified-task learning loop has been proven.
- The graph has strong rollout restrictions but no single active milestone, no explicit parked list and no rule preventing a brainstorm or external paper from becoming a new parallel workstream.

This is a delivery-governance failure, not a missing algorithm. Adding another router, benchmark adapter or architecture layer would make it worse.

## Decision

### 1. Reaffirm one product objective

A3M optimises for **cost per independently verified successful task**, subject to customer-defined quality, safety, compatibility, latency and budget constraints.

The product remains a self-hosted router and execution layer. Customer-owned, version-aware, verifier-backed execution memory is the differentiator. The gateway, provider adapters and bounded failover are the stable product surface.

Do not optimise for the number of providers, policies, benchmarks, integrations, selected models, routing diversity, papers implemented or leaderboard submissions. Those are not customer outcomes.

### 2. Work on one vertical slice: close the evidence-to-decision loop

The only active architecture milestone is to make one truthful, reproducible loop work end to end:

1. Build one canonical decision context from the real request, exact candidate versions, actual eligible pool, hard constraints and a pinned price snapshot.
2. Run the incumbent and challenger against that same immutable context. Keep legacy A3M authoritative; route the experimental memory policy through the common policy contract.
3. Link the logical task to every candidate trajectory and provider attempt, including retries, fallbacks, model switches, cost, latency and cache effects.
4. Admit task-quality evidence only from a verifier that proves the registered task property. Response-format validity, transport success and tool-call syntax are separate signals, not task completion.
5. Apply at most one task-quality update per unique candidate/task trajectory and authenticated receipt. Preserve attempt-level observations for cost and reliability.
6. Replay and compare the challenger with legacy, best-fixed, cheapest-eligible and random controls on the same authorised workload and a locked, leakage-resistant holdout.
7. Report verified completion, cost per verified success, completion time, coverage, uncertainty and all exclusions. Offline outcome-table results and live end-to-end agent results remain separate.

The first objective-verification proving ground is the existing **coding workload pilot**. This is a proving ground, not a decision to make A3M a coding-only product. Do not open a second vertical until this loop is trustworthy and the first workload has an interpretable result.

### 3. Keep the policy portfolio deliberately small

- **Production incumbent:** the current deterministic legacy router.
- **Only active challenger:** A3M's customer-specific evidence/memory policy.
- **Required controls:** best fixed eligible model, cheapest eligible model and random eligible model.
- **Architecture rule:** retain the policy interface and registry so policies remain replaceable; do not implement a portfolio of new policies now.

Jev stays retired. `jev-auto` remains a compatibility alias only. Do not replace Jev with another opaque judge. RouteLLM, RouterDC, small classifiers, Monte Carlo/Thompson, ecological selection, semantic retrieval and agent-stage controllers are **deferred research candidates**, not active implementation tasks. They may be reconsidered only when a measured failure in the active milestone identifies a specific capability they could solve.

### 4. Preservation is not roadmap commitment

ADR-012 preserves existing gateway and optional execution capabilities for compatibility and future choice. It does **not** authorise parallel investment in all of them.

For this milestone:
- Keep single-model routing and bounded provider failover stable.
- Keep ensemble, Shapley, ALC/pheromone/EXP3 and framework adapters available as-is, subject to existing feature flags and correctness fixes.
- Do not expand ensemble orchestration, agent workflow topologies, new framework integrations, semantic vector stores or broad benchmark adapters.
- Do not activate experimental resilience or learned policies as a substitute for verified task evidence.

### 5. Define the stop/go boundary before building

The active milestone is complete only when all of the following hold:

- The production request path and shadow challenger use the same canonical decision contract and genuinely eligible candidate set; the legacy result is unchanged unless rollout is separately authorised.
- Candidate identity, model-version provenance, constraints and price provenance are pinned to each decision.
- Only correctly scoped, authenticated task-level evidence updates task-quality memory; transport/format/tool-schema events cannot masquerade as task success.
- Multi-request retries/fallbacks form one candidate-task trajectory for quality learning, while every attempt remains represented in workload cost.
- The coding pilot runs in a trusted, isolated verifier environment. A git worktree alone is not a security sandbox for untrusted repositories.
- The evaluation is pre-registered, matched, reproducible and leakage-resistant, with the incumbent and simple controls. It reports actual full-workflow cost where live execution is claimed.
- The challenger meets the registered quality/non-inferiority floor and the economic hurdle in the rollout gate. Until then, production remains legacy and the challenger remains shadow-only.

If the challenger fails, the next task is to diagnose the measured failure (eligibility, evidence quality, coverage, retrieval, calibration or economics). **Do not respond to a failed result by adding another algorithm or benchmark.** Revisit the product hypothesis only when the evidence shows the current one is wrong.

### 5.1 The challenger is a hypothesis, not a protected conclusion

The memory policy remains the only active challenger, but its continued investment is conditional on evidence. Use the simplest valid first comparison: a complete matched candidate-outcome matrix where all outcomes were actually observed, or randomised live assignment of logical tasks to pre-registered policy arms. Do not implement off-policy estimators in the first milestone. An unselected candidate's outcome is unknown, never an inferred counterfactual.

Pre-register the primary estimand, common eligible pool, task/holdout manifest, policy versions, quality non-inferiority margin, minimum economically meaningful improvement, cost/latency measurement, sample-size rationale, confidence method, exclusions, stopping rule and maximum spend before execution. The best-fixed control is selected on training/validation data only; do not duplicate it under a second name.

A valid failure permits one bounded root-cause repair followed by a fresh holdout. A second valid failure pauses memory-policy optimisation and triggers a review of the product hypothesis. An underpowered or invalid run is `insufficient_evidence`, not a failure and not a win. ADR-016 defines the binding protocol.

### 6. Add a scope gate to every new work item

A proposal enters active work only when it states:

- the exact customer outcome or active-milestone defect it addresses;
- the falsifiable hypothesis and existing baseline;
- the authorised data, benchmark, licensing and execution requirements;
- expected engineering effort and inference/evaluation cost;
- the acceptance threshold and a kill/defer condition.

Every PR should solve one bounded problem, update its evidence artifact and include focused regression tests. A brainstorm, paper, benchmark leaderboard, integration opportunity or assistant suggestion is a hypothesis queue item, not a commitment. Record new findings in the existing evidence ledger; add an ADR only when an evidence-backed architectural decision changes.

## Why this corrects the drift

The repeated digressions came from three ambiguities: candidate lists were mistaken for approved work, preserved capabilities were mistaken for active priorities, and no single milestone defined what to finish before starting something else. This ADR closes those gaps.

## Consequences

- ADR-011 remains the decision architecture; its candidate table is not a build queue.
- ADR-012 remains the product-preservation decision; preserved optional features are not funded roadmap items by default.
- Product delivery has one active challenger and one proving-ground workload.
- New research must falsify or unblock the active milestone to change the sequence.
- No production routing or policy activation is authorised by this ADR.

## Rejected alternatives

- **Add another decision model now:** rejected; the current memory challenger has not demonstrated reliable lift.
- **Run every available benchmark in parallel:** rejected; breadth without a valid end-to-end loop creates activity, not evidence.
- **Remove optional product capabilities:** rejected; preserve compatibility, but stop treating preservation as a mandate to expand.
- **Turn the product into a coding-only router:** rejected; coding is the first objectively verifiable proving ground, not the market boundary.
