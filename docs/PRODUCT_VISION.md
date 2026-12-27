# A3M Product Vision: The Evidence Layer for Multi-Model AI Operations

Status: **strategic product direction**. This document defines the product thesis and differentiation we intend to earn. It is not a claim that every capability is already shipped.

Last reviewed: 2026-12-27

## 1. North star

**A3M should learn what works for each customer's AI workload from observed, verifiable execution outcomes, then make routing decisions that are explainable and remain under that customer's control.**

The product ambition is bigger than choosing a model for the next API call. A3M should build a trustworthy record of which provider and exact model version completes which kinds of work, under which constraints, at what cost and with what evidence.

### Positioning

**The evidence layer for multi-model AI operations.**

A3M is a self-hosted, customer-controlled gateway and learning system. It is designed to connect task-specific success criteria to real model/provider attempts, verified outcomes and explainable routing decisions.

### Core USP

**Customer-owned, version-aware execution memory that learns from what actually completes the work.**

The intended differentiation combines five properties:

1. **Task-specific outcome contracts.** Teams can define what successful completion means: tests pass, extracted fields validate, a tool executes correctly, a schema is satisfied or a human accepts the result.
2. **Evidence tied to real execution.** Requests, provider attempts, retries, fallbacks, exact model versions, costs, latency and verifier outcomes are connected rather than reduced to a generic model rating.
3. **Evidence provenance and uncertainty.** Each observation retains its source, scope, verifier, reliability, freshness and status. Unknown remains unknown; unverified is not success.
4. **Customer-controlled memory.** The workload's accumulated evidence is designed to remain self-hosted, inspectable, exportable and deletable under customer policy.
5. **Explainable routing.** A decision should show which candidates were eligible, which experiences mattered, what was verified, how uncertain the evidence is and why a fallback was chosen.

The gateway is the distribution and execution surface. The compounding product asset is the customer's useful, validated workload memory.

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

The implementation branch contains substantial V4 foundations, but the product promise must remain ahead of neither the evidence nor the shipped behaviour.

| Capability | Current implementation status on the V4 branch |
|---|---|
| Self-hosted OpenAI-compatible gateway and heuristic routing | Existing gateway behaviour |
| Durable privacy-safe request/attempt memory | Implemented and wired into the HTTP gateway |
| Canonical provider/model/version identity and versioned events | Implemented |
| Provenance-bearing evidence and deterministic contract checks | Implemented for supported structured contracts |
| Structured, lexical and fuzzy retrieval | Implemented as a library |
| Memory-driven challenger | Implemented in logging-only shadow mode; legacy decision is still returned |
| Semantic vector retrieval | Not implemented |
| General independent verification of free-form answers | Not implemented |
| Broad default provider model-version metadata | Not configured; many records may retain `unknown` |
| Proven improvement on representative real customer workloads | Not established |
| Memory-driven production selection | Not active |

See [the V4 implementation report](IMPLEMENTATION_REPORT_V4.md) and [Router Memory Architecture](ROUTER_MEMORY_ARCHITECTURE.md) for technical detail. This table must be updated as implementation and evidence change.

## 9. Strategic sequence

1. **Make memory trustworthy:** lifecycle completeness, concurrency, replay, retention, deletion, privacy and exact model-version attribution.
2. **Make success measurable:** task outcome contracts and a verifier/feedback interface with explicit provenance and limits.
3. **Make evidence useful:** improve task signatures, retrieval relevance, deduplication, calibration and decision explanations.
4. **Prove customer-specific lift:** compare against legacy and global baselines on real representative workloads, using locked holdouts and selection-bias-aware evaluation.
5. **Earn controlled autonomy:** introduce low-risk canaries only after pre-registered quality, cost, latency and safety gates pass.
6. **Make memory portable:** export/import, inspectability and customer-controlled lifecycle become first-class product features.
7. **Consider aggregate learning only by opt-in:** any cross-customer benchmark or shared prior must be privacy-preserving, explicit and independently useful. It is not assumed in the moat.

## 10. What success looks like

A customer can point A3M at a production workload, define what successful completion means, keep the resulting evidence under its control, inspect why routing decisions were made, and demonstrate over time that A3M makes that workload more successful or more economical without violating its constraints.

**Product promise:** Stop guessing which model is best. Learn what works for your workload.

That promise is earned by evidence, not by the number of routing algorithms in the codebase.
