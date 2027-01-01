# ADR-012: Preserve A3M's routing and execution product; memory is its compounding intelligence layer

- Status: Accepted (strategic architecture; no production rollout authorization)
- Date: 2026-12-31
- Refines: ADR-001, ADR-002, ADR-005, ADR-009, ADR-010, ADR-011
- Evidence: [Product Vision](../PRODUCT_VISION.md), [Ecosystem Adoption History](../ECOSYSTEM_ADOPTION_HISTORY.md), [Benchmark scorecard](../BENCHMARK.md), `src/routing/advancedRouter.ts`, `src/ensemble/parallelExecutor.ts`, `src/ensemble/shapleyValue.ts`, `integrations/browser-use/`

## Context

The recent evidence-first work correctly identified that A3M must not pretend its shadow posterior is learning without durable, authenticated outcome updates, and must not replace the production heuristic before a fair evaluation. However, the product can be mis-positioned if "evidence layer" is allowed to eclipse the router and execution surface that gave A3M its adoption path.

A3M's historical product is not only a classifier. It includes:
- a self-hosted, OpenAI-compatible multi-provider routing gateway;
- deterministic task/complexity and price-aware selection;
- provider retry, health-aware failover and cost controls;
- optional parallel multi-model execution and answer consensus;
- Shapley-style ensemble contribution analysis;
- optional, feature-flagged ecosystem resilience (ALC soft derating, verified-quality pheromone reinforcement and EXP3 anti-starvation);
- framework and agent integration code, including a Browser Use prototype;
- a growing execution-memory and independent-verification foundation.

The external contribution history is also broader than the previous narrow RouterArena review:
- [RouterEval PR #4](https://github.com/MilkThink-Lab/RouterEval/pull/4) was merged upstream on 2026-06-03 as a custom baseline router. Its implementation uses query-embedding neighbours and historical candidate scores as a routing baseline. This is an accepted implementation contribution, not a benchmark rank.
- [MMR-Bench PR #4](https://github.com/Hunter-Wrynn/MMR-Bench/pull/4) was merged upstream on 2026-06-28 as a multimodal routing baseline contribution. A merge does not certify A3M's performance.
- [Awesome LLM Robotics PR #117](https://github.com/GT-RIPL/Awesome-LLM-Robotics/pull/117) and [Awesome LLM Gateways PR #1](https://github.com/wauputr4/awesome-llm-gateways/pull/1) were merged as resource listings.
- Browser Use, CrewAI and AutoGPT have upstream integration proposals, but the Browser Use PRs #5378/#5474/#5587, CrewAI #6794 and AutoGPT #14046 were closed without merge. Fork-level work in `Das-rebel/browser-use` and `Das-rebel/crewAI` is not upstream adoption.
- RouterArena PR #152 produced a genuine automated free-tier full-track evaluation (50.59% accuracy, 0.5234 score, about $0.0381/1K, robustness 0.0000), but its malformed robustness file and overlapping submission prevented acceptance/merge. PR #189's 96.77% / 0.9404 output was explicitly rejected for ground-truth synchronisation on 8,015/8,400 rows and placeholder/fabricated data; that score is invalid and withdrawn. PR #204 remains open but was incomplete at the latest maintainer review. RouterArena PRs #113/#120/#144 were also closed without merge. LLMRouterBench PR #3 was closed without merge. No accepted A3M RouterArena leaderboard placement is established.

The historical local tier-routing artifact (`benchmark-results.json`, v2.14.26, 200 queries) records 67% exact tier agreement, 96% within-one-tier agreement and 62.9% estimated savings against an all-premium cost model. Those are internal tier-classification/economic metrics, not model-answer accuracy or independent task-completion results. The previous `docs/BENCHMARK.md` table misread the stored percentage as a count; this ADR requires that it be corrected and explicitly scoped.

These records show why the architecture must keep routing, execution, integrations and experience memory together. They also preserve a genuine low-cost external measurement while excluding a contaminated headline result. They do not justify overstating upstream adoption or external leaderboard performance.

## Decision

### 1. A3M remains a router and execution product

The product is an **adaptive, self-hosted multi-model router and execution layer for AI workflows**. Its evidence and memory system is the compounding intelligence layer behind the router, not a replacement for the gateway and not merely a passive telemetry collector.

The customer-facing value path remains:

1. connect an application, agent or workflow through a stable gateway/adapter;
2. enforce hard capability, policy, price, latency and provider constraints;
3. select and execute a suitable route;
4. fail over or use a bounded parallel strategy when the workflow warrants it;
5. measure the resulting trajectory and learn from suitably verified outcomes;
6. explain and export the accumulated customer-owned experience.

The optional LiteLLM evidence callback remains valuable as a low-friction adoption path, but it is one entry point into A3M's memory, not the entire product.

### 2. Keep route selection and execution topology as separate decisions

A3M should reason about both **which candidate** and **how to execute**. The supported strategy space is:

- **Single route:** one eligible model for cost- and latency-sensitive requests.
- **Sequential fallback:** preserve the incumbent retry/failover behaviour when a provider fails or a typed execution signal requires recovery.
- **Parallel ensemble/consensus:** run a bounded set of eligible candidates concurrently only when the expected quality or latency value justifies the complete multi-call cost.
- **Session/stage-aware agent route:** preserve session/cache affinity and adjust effort, repair, switch or verify at explicit workflow stages. This remains a challenger until end-to-end evidence exists.

The route-topology decision must obey the same hard constraints and budget ceilings as candidate selection. Parallelism is not automatically better and must never be enabled merely to maximise diversity or the number of model calls.

**Amendment (2026-12-31): topology proposals are not yet orchestration.**

- `src/routing/executionTopology.ts` and the `stage_controller` policy **propose** a topology
  (`single`, `sequential_fallback`, `bounded_parallel_ensemble`). They do not execute it. Nothing
  in the request path currently drives a multi-model plan from a proposal, and the proposal is not
  yet linked to the strategy-level identity introduced by
  [ADR-015](ADR-015-typed-evidence-and-trajectory-learning.md).
- **A bounded parallel ensemble is not a subtask swarm.** `bounded_parallel_ensemble` sends the
  *same* request to several candidates and combines their outputs. An agent swarm (Kimi-style
  subtask orchestration) decomposes a task into dependent subtasks, allocates a model or skill per
  subtask, runs independent subtasks concurrently, aggregates the results and verifies the whole.
  These are different products. A3M currently has the former; it does not have the latter, and this
  record does not claim otherwise.
- A genuine orchestration layer would additionally require task decomposition, a dependency graph,
  subtask contracts, model/skill allocation, result aggregation and final verification, plus the
  `taskRunId`/`strategyRunId`/`decisionId` accounting that ADR-015 defines. That is registered as
  future work (P2.2), not as current capability.

### 3. Preserve optional resilience and execution capabilities

- Preserve the feature-flagged `A3M_ECOSYSTEM_ROUTING=1` operational resilience mechanism as a separate optional provider-health layer. Its ALC transport derating must not be treated as task-quality evidence; its pheromone updates require independently verified task outcomes. The simulation report is not a claim of production lift.
- Preserve the optional parallel executor/consensus strategy as a separate execution capability.

### 4. Preserve the deterministic router as the production incumbent

- Keep the current task-feature, complexity, provider-capability and price-aware heuristic as the fast deterministic baseline and safe fallback.
- Do not discard historical task/tier classification or the cost-aware gateway path while building memory.
- Treat the internal 200-query tier result accurately: 67% exact tier agreement, 96% within one tier, 62.9% cost savings under its committed local protocol. It is not task-answer accuracy.
- Preserve explicit candidate pool, pricing provenance, model-version identity, hard eligibility and request budgets.
- Memory must earn influence through matched-task evaluation; it must not widen eligibility by guessing capabilities or pricing.

### 5. Use a policy portfolio, not a new Jev-shaped judge

Jev remains retired; `jev-auto` remains a deprecated compatibility alias only. Do not replace it with a single opaque LLM judge.

All challenger policies must receive the same request/task context, eligible candidate pool, candidate versions, constraints, pricing snapshot and evaluation outcomes. The initial comparison set is:

| Policy | Role |
|---|---|
| Legacy A3M heuristic | Incumbent, latency baseline and rollback |
| Best fixed eligible model | Simple, strong non-routing baseline |
| Cheapest eligible model | Cost floor and failure control |
| RouterEval-style query-neighbour baseline | Retrieval baseline using similar tasks and historical per-candidate scores |
| A3M memory policy | Customer-specific, version-aware evidence challenger |
| RouteLLM-style pairwise router | Strong/cheap pairwise learned baseline |
| RouterDC-style multi-candidate router | Learned task-to-candidate ranking experiment |
| A3M parallel ensemble | Execution-topology challenger, cost-accounted separately |
| Stage-aware agent controller | Long-horizon agent-work challenger, not a drop-in general router |

A small classifier may be tested only when deterministic signals are ambiguous and the expected value of information exceeds its latency/cost. Thompson/Bayesian policies are eligible only after authenticated, durable feedback updates the posterior. Monte Carlo, ecology and Shapley components remain optional techniques, never product identity.

### 6. Make the learning signal the full task trajectory

The unit of learning for agentic workflows is the completed task trajectory, not an isolated HTTP request. Preserve attempt-level detail for retries, tool calls, fallbacks, model changes and cache effects. Attribute task success to the candidate or strategy that actually completed the task under a verifiable contract.

Keep verified task quality, transport, usability, cost, latency, policy/safety and verifier provenance separate. A verifier is authoritative only for what it actually checks. An LLM judge is not ground truth by default. Unknown and unverified stay distinct.

### 7. Separate ecosystem adoption from performance proof

Every public claim must identify its evidence class:

- **Upstream integration merged:** implementation accepted into the target repository.
- **Baseline contribution merged:** runnable baseline accepted into a benchmark repository.
- **Resource listing merged:** curated directory inclusion.
- **Upstream proposal pending/closed:** proposal only; not adoption.
- **Local benchmark artifact:** reproducible within the stated local protocol, not an external ranking.
- **Official benchmark result:** only after the benchmark's required inference/evaluation/scoring pipeline publishes a valid result.

Use [Ecosystem Adoption History](../ECOSYSTEM_ADOPTION_HISTORY.md) as the status ledger. Do not describe Browser Use, CrewAI or AutoGPT as official upstream integrations without a future merge. Do not describe RouterEval/MMR-Bench merges as A3M wins. Do not claim a RouterArena rank unless the official leaderboard/evaluator establishes it.

### 8. Evaluate breadth, not a cherry-picked single slice

Evaluation must keep separate scorecards for:
- routing decisions over a common candidate pool;
- multimodal routing (MMR-Bench);
- agent-work completion (Browser Use / terminal / software tasks);
- execution topology (single, fallback, parallel);
- operational robustness and latency;
- customer workload memory improvement.

For each, report baseline, matched task count, exact model/version coverage, price provenance, repeats, independent holdout, confidence intervals, selection coverage, actual full-trajectory cost and limitations. RouterArena evaluation data remains evaluation-only. LLMRouterBench evaluation rows must not be reused for training/calibration or called an independent holdout.

## Consequences

- The Product Vision and README describe A3M as a router and execution layer with memory, not as a passive evidence layer.
- RouterEval and MMR-Bench are retained as real upstream baseline-contribution milestones in the adoption ledger.
- Browser Use/CrewAI/AutoGPT upstream status is described accurately; A3M's own adapters and fork prototypes remain available as integration assets.
- The deterministic heuristic and optional ensemble remain explicit baselines and execution capabilities.
- The memory challenger, Monte Carlo policy and all new learned policies remain non-production until they pass the registered gates. This ADR does not authorize a policy activation or merge into production.
- Future routing changes should add evidence-backed capability without regressing the low-friction gateway, agent integration and execution paths.
- Topology is currently a *proposal* surface, not an orchestration surface. Documentation, product
  claims and the decision graph must not describe A3M as executing multi-model agent workflows.

## Rejected alternatives

- **Turn A3M into a passive evidence-only layer:** rejected because it discards the routing/execution surface and adoption path that make the memory useful.
- **Replace the heuristic immediately with a learned model:** rejected because the legacy route is the production incumbent and learned policies have not yet demonstrated matched-task lift.
- **Make every request parallel/ensemble:** rejected because parallelism multiplies calls and can reduce cost-efficiency; it must be an explicit workload policy.
- **Call Browser Use/CrewAI/AutoGPT official integrations:** rejected until their upstream repositories merge or document the support.
- **Use RouterArena PR history as a leaderboard score:** rejected because those proposals were closed without merge and the current resubmission is still pending.
