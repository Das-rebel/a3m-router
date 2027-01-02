# A3M Product Vision: Adaptive Multi-Model Routing with Customer-Owned Execution Memory

Status: **strategic product direction**. This document defines the product thesis and differentiation we intend to earn. It is not a claim that every capability is already shipped.

Last reviewed: 2027-01-01

## 1. North star

**A3M should route and execute AI work across model providers and agent workflows, then learn from observed, verified outcomes so each customer's future routing becomes more successful and economical under that customer's control.**

A3M is first a router and execution surface. Its memory is the compounding intelligence layer behind that surface, not a reason to turn the gateway into a passive telemetry product.

### Positioning

**A self-hosted, adaptive multi-model router and execution layer for AI workflows.**

A3M gives applications and agents one interface to multiple model providers. It can choose a model, apply cost and capability constraints, fail over when providers fail, and optionally execute independent candidates in parallel when the task justifies the extra cost.

### Core USP

**Customer-owned, version-aware execution memory that improves routing from what actually completes the work.**

The product combines four layers:

1. **Routing surface.** An OpenAI-compatible, self-hosted gateway and provider adapters that make multi-model routing easy to adopt in applications and agent frameworks.
2. **Execution strategies.** Single-model routing, bounded failover, optional parallel ensemble/consensus, and eventually session- and stage-aware agent execution. These are selectable operating modes, not one universal strategy.
3. **Verified experience memory.** A durable connection between tasks, provider attempts, retries, fallbacks, exact model versions, task outcomes, actual cost and latency.
4. **Customer control and explanation.** Memory remains inspectable, exportable, deletable and governed by customer policy. Decisions explain eligibility, evidence, uncertainty and the reason for a route or fallback.

The router and integrations are the distribution and execution surface. The customer's validated workload memory is the compounding product asset.

### Product layers and the job each performs

| Layer | Customer value | Rule |
|---|---|---|
| Gateway and integrations | Adopt A3M without rewriting the application or agent | Keep the request/response contract stable |
| Task-aware routing | Choose a capable model at an acceptable cost and latency | Preserve deterministic routing as the fast incumbent |
| Execution orchestration | Recover from failures or improve reliability with parallel candidates | Run ensembles only when the quality/latency value justifies their full cost |
| Experience memory | Learn which exact model versions work for which workload | Learn only from attributable, appropriately verified outcomes |
| Decision policy | Turn context and memory into a route | Keep policies replaceable; do not let one opaque judge bypass hard constraints |

A3M is not merely an evidence collector. A passive evidence mode can be useful beside an existing gateway, but the main product remains the router and execution layer.

## 2. The problem we want to solve

Model quality is not a single universal ranking. The best candidate depends on the task, output contract, tools, context, model version, provider conditions, latency budget, cost ceiling and risk.

A provider returning HTTP 200 does not prove that the task was completed. A valid JSON object does not prove its fields are correct. A model benchmark does not necessarily predict performance on a customer's production workload. A retry or fallback can also obscure which model actually produced the final result unless each attempt is recorded separately.

Teams therefore need more than model selection and request logs. They need a reliable feedback loop between:
- what the application asked the system to do;
- which eligible candidate actually attempted it;
- what happened during transport and execution;
- whether the output satisfied the relevant success contract;
- what the result cost and how long it took; and
- what the system should learn, with what confidence, for future similar work.

A3M's purpose is to make that loop durable, useful and auditable.

## 3. The moat hypothesis

The moat is not a secret routing formula. It is the quality and usefulness of a customer's accumulated execution evidence.

### 3.1 Workload-specific memory compounds

For each customer, A3M should accumulate linked evidence across task families, execution modes, providers, model versions and verifiers. As the workload repeats and changes, the memory should become more useful for that workload.

This is a **customer-specific data and workflow advantage**, not an assumed network effect. A3M must create value for one customer without pooling that customer's prompts or outcomes with other customers.

### 3.2 Verification makes memory more valuable than raw telemetry

Ordinary latency, price and availability metrics are useful but incomplete. The stronger signal is whether the output met a task-specific contract.

Examples:
- Coding: tests, build, static checks or sandboxed execution pass.
- Structured extraction: schema validity plus field-level checks against an accepted source.
- Tool workflows: correct tool, valid arguments, successful execution and expected postcondition.
- Human-reviewed work: acceptance, rejection or correction with explicit provenance.

A verifier is authoritative only for the property it actually checks. A JSON parser can establish parseability, not factual correctness. A model judge is supporting evidence, not ground truth by default.

### 3.3 Version-aware evidence avoids reputation leakage

Evidence must be associated with provider, model and exact version where available. A new version should not inherit an old version's reputation without evidence. Missing version metadata must remain explicitly unknown.

### 3.4 Portability and control create switching value

Customers should be able to inspect, retain, export, delete and rebuild their memory. Their accumulated operating knowledge should not be trapped in one hosted router or tied to one model vendor.

### 3.5 The moat must be demonstrated

The hypothesis only becomes defensible when repeated, representative evaluations show that A3M's workload memory improves independently verified task success, cost per verified success or another customer-agreed objective over simpler baselines.

A growing event database is not itself a moat. More records are not automatically better evidence.

## 4. Competitive reality: what is not unique

Current public product documentation shows that several adjacent capabilities are already available in the market:

| Existing market capability | Public examples | A3M implication |
|---|---|---|
| Automatic model choice using task assessment, price, cache and benchmarks | [OpenRouter Auto Router](https://openrouter.ai/docs/guides/routing/routers/auto-router) | General auto-routing and benchmark-aware selection are not unique. |
| Coding-specific routing using pass rate, speed and cost per solved task | [OpenRouter Auto Code announcement](https://openrouter.ai/blog/announcements/auto-and-auto-code-routers/) | Cost per solved task alone is not a differentiator. |
| Heuristic, LLM, lexical/semantic and adaptive Thompson-sampled routing | [LiteLLM Auto Routing](https://docs.litellm.ai/docs/proxy/auto_routing) | Adaptive algorithms, classifiers and semantic rules are not a moat. |
| Request signals used for conditional routing, logs and analytics | [Portkey Signals](https://portkey.ai/docs/aigw/product/policies/signals) | Classification, conditional routing and observability are not unique. |
| Trained routers and cost/quality evaluation | [RouteLLM](https://github.com/lm-sys/RouteLLM) | Trained model routers and benchmark evaluation are established approaches. |

This is a directional scan of public documentation, not a complete feature-by-feature competitive audit. It does not establish that every competitor has the same memory model or verification architecture.

A3M should therefore **not** claim defensibility from:
- number of supported providers;
- OpenAI-compatible gateway behaviour;
- lower latency or lower price by itself;
- model classification or semantic task routing;
- bandits, Monte Carlo, Thompson sampling or pheromone algorithms;
- generic request logs, dashboards or the statement that the router "learns".

Those can be important implementation capabilities. They are not the product's core differentiation.

The sharper question is: **Can A3M build a customer's most useful, trustworthy and portable record of which AI systems actually complete that customer's work?**

## 5. Who we serve first

The first customer is a team operating production AI workloads across multiple models or providers, with a reason to control its data and a way to define whether important tasks succeeded.

Likely early adopters:
- engineering teams running coding agents and automated software workflows;
- product teams using models for structured extraction, transformation and validation;
- teams operating tool-using agents and multi-step business workflows;
- organisations that need a self-hosted gateway, provider choice and an auditable execution record.

The initial wedge should favour tasks with objectively checkable outcomes. General free-form conversation quality is harder to verify consistently and should not be the first proof point.

### Initial use-case wedges

**Browser and computer-use agents**
- Success evidence: a completed browser task, validated page state, correct form submission or downstream postcondition, not merely a successful model response.
- Useful measures: task completion, tool-call correctness, retries, total trajectory cost and time to completion.
- A3M contains a Browser Use integration prototype; upstream Browser Use PRs have not been merged. Treat this as an integration path to validate, not an upstream endorsement.

**Coding and engineering agents**
- Success evidence: tests, builds, static checks, sandbox results and task completion.
- Useful measures: verified task success, cost per successful task, retries and time to completion.

**Structured extraction and transformation**
- Success evidence: schema validity, required-field completeness, field-level checks and downstream acceptance.
- Useful measures: exact/field accuracy, correction rate, cost per accepted record.

**Tool-using workflows**
- Success evidence: correct tool selection, valid arguments, successful execution and expected postconditions.
- Useful measures: successful workflow completion, invalid tool-call rate, recovery attempts and cost per completion.

These are proposed market-entry wedges, not claims that A3M already verifies all these outcomes.

## 6. Product principles

1. **Outcome before score.** Optimise for the work completed, not an opaque model ranking.
2. **Evidence before confidence.** Estimates must expose provenance, scope, sample size, freshness and uncertainty.
3. **Unknown is not failure; unverified is not success.** Missing evidence is not silently relabelled.
4. **Separate dimensions.** Transport reliability, response usability, verified task quality, cost and latency remain distinct.
5. **Exact identity matters.** Provider, model and version are part of candidate identity.
6. **Hard constraints come first.** Safety, privacy, compatibility, context, tools, budgets and deadlines cannot be traded away by a ranking score.
7. **Memory belongs to the customer.** Privacy-safe collection by default, retention controls, deletion, export and replayability are core product requirements.
8. **Explain every decision.** Preserve the evidence and reasons behind candidate selection, exclusions and fallbacks.
9. **Keep the simple baseline.** Compare against a global eligible model and the existing router. Memory must earn influence.
10. **No algorithm worship.** Monte Carlo, bandits, semantic retrieval, graphs and ecological methods are optional tools. Keep only what improves measured outcomes.

## 7. North-star metric and proof

The primary optimisation objective is:

**Cost per independently verified successful task**, subject to customer-defined minimum quality, safety, compatibility, latency and budget constraints.

Always report the dimensions that make this metric interpretable:
- independently verified task success and verifier coverage;
- unverified and unknown outcome rates;
- cost per request and cost per verified success;
- latency p50/p95 and time to completion;
- transport reliability, response usability, retry and fallback rates;
- performance by task family, provider and exact model version;
- calibration, evidence freshness and uncertainty;
- policy backoff and constraint exclusions.

Evaluation must use representative tasks, repeated runs and locked holdouts. Because a live router normally observes only the selected candidate's outcome, unselected candidates' results are counterfactual unknowns. Use all-candidate offline evaluation where practical and controlled, low-risk randomized evaluation with propensity logging when appropriate. Never count unobserved outcomes as failures or successes.

A3M must beat or safely match a simple global baseline on the customer's relevant objective before learned selection becomes the production default.

## 8. Product maturity: current versus intended

The implementation contains a real routing/gateway surface and optional execution strategies, alongside a more recent evidence-memory foundation. The memory challenger remains shadow-only. Keep these facts visible together: routing capability exists today; customer-specific learned improvement is still a hypothesis to prove.

| Capability | Current implementation status |
|---|---|
| Self-hosted OpenAI-compatible gateway | Implemented |
| Deterministic task/complexity and provider-tier routing | Implemented as the production incumbent; historical local tier benchmark is documented separately |
| Provider availability, retries and failover | Implemented, with provider-specific coverage limitations |
| Optional parallel execution and answer consensus | Implemented in the ensemble modules; not the default route and not proof of better outcomes by itself |
| Shapley-style ensemble contribution analysis | Implemented as an optional ensemble component; its estimates are not an independently verified quality signal |
| Ecosystem resilience (ALC + pheromone + EXP3) | Implemented behind `A3M_ECOSYSTEM_ROUTING=1`, disabled by default; transport health and verified task-quality signals remain separate |
| Framework adapters | Multiple TypeScript/Python adapters are present in this repository; support must be assessed per framework/version |
| Browser Use adapter | Prototype code is present in `integrations/browser-use`; official upstream Browser Use PRs were closed unmerged |
| Durable privacy-conscious request/attempt memory | Implemented and wired into gateway instrumentation |
| Canonical provider/model/version identity and evidence provenance | Implemented; many live catalogue entries may still have unknown version metadata |
| Signed, locked-policy coding verification | Implemented for the initial coding pilot |
| Pluggable decision-policy registry | Exported and test-covered with a shared eligibility gate plus legacy, memory, cheapest and random policies; not yet the central request-time path |
| Memory-driven challenger | Implemented in logging-only shadow mode; legacy decision is still returned |
| Monte Carlo / Thompson / niche ecological memory | Experimental decision-policy challengers; no authenticated, durable production learning loop is wired to them |
| Semantic vector retrieval | Not implemented |
| General independent verification of free-form answers | Not implemented |
| Proven improvement on representative real customer workloads | Not established |
| Memory-driven production selection | Not active |
| Official RouterArena leaderboard placement | Not established; earlier proposals were closed without merge |
| External benchmark integrations | RouterEval and MMR-Bench baseline contributions were merged upstream; see [Ecosystem Adoption History](ECOSYSTEM_ADOPTION_HISTORY.md). Merging a baseline does not certify an A3M score. |

See [Router Memory Architecture](ROUTER_MEMORY_ARCHITECTURE.md), [the decision graph](decisions/README.md), and [Ecosystem Adoption History](ECOSYSTEM_ADOPTION_HISTORY.md) for technical and external-status detail. This table must be updated as implementation and evidence change.

## 9. Strategic sequence

The strategy is intentionally staged. The list below is a dependency order, not permission to run parallel workstreams.

### Active milestone: prove one evidence-to-decision loop

1. **Canonical runtime decision:** build one immutable decision context containing the actual eligible candidate pool, exact model/version identity, request constraints and price snapshot. Route the incumbent and shadow challenger through the same policy contract without changing production behaviour.
2. **Truthful trajectory evidence:** connect each logical task to candidate trajectories and provider attempts. Keep transport, format validity, tool execution and task postconditions distinct. Only authenticated evidence for the registered task property updates task-quality memory, once per candidate-task trajectory.
3. **One objective-verification workload:** use the existing coding pilot as the first proving ground. Keep the verifier isolated and trusted; a git worktree alone is not a sandbox for untrusted repositories.
4. **One matched evaluation:** compare legacy and the memory challenger against best-fixed, cheapest-eligible and random controls on an authorised, pre-registered, leakage-resistant holdout. Separate offline outcome-table results from live agent execution. Report verified completion, full-workflow cost, time, coverage and uncertainty.
5. **Gate, then decide:** keep production on legacy unless the challenger meets the registered quality/non-inferiority floor and economic hurdle. Memory is a falsifiable hypothesis, not a protected conclusion: a valid failure permits one bounded root-cause repair and a fresh holdout; a second valid failure pauses memory optimisation and triggers a thesis review. An invalid or underpowered run is `insufficient_evidence`. The first comparison uses complete matched outcomes or randomised live policy assignment, not off-policy estimation. See ADR-016.

### Parked until the active milestone is complete

New classifier or LLM judge; RouteLLM/RouterDC policy implementations; Monte Carlo/Thompson/ecological expansion; semantic vector retrieval; new agent-stage controllers; expanded parallel ensemble/consensus; new framework integrations; and additional benchmark adapters. Existing implementations remain available for compatibility, baselines and necessary bug fixes, but do not receive roadmap investment by default.

After the first loop is trustworthy, choose the next workload from customer evidence. Do not assume that the next benchmark, paper or integration is the next product milestone.

## 10. What success looks like

A customer can point A3M at a production workload, define what successful completion means, keep the resulting evidence under its control, inspect why routing decisions were made, and demonstrate over time that A3M makes that workload more successful or more economical without violating its constraints.

**Product promise:** Stop guessing which model is best. Learn what works for your workload.

That promise is earned by evidence, not by the number of routing algorithms in the codebase.
