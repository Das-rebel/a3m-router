
# A3M Router V4 Delivery Plan: Router Memory

This plan supersedes the V3 production-wiring sequence. V3 modules remain available as
experimental foundations. The production request path remains on legacy routing until all
gates are satisfied.

| Phase | Scope | Exit condition |
|---|---|---|
| 0. Truth and identity | CI coverage, canonical candidate identity, event/task/evidence schemas, production lifecycle audit | Tests execute; all identity and lifecycle invariants are explicit |
| 1. Durable episodes | Request/attempt event wiring, persistent ledger, idempotency, concurrency, replay, privacy and retention | Real gateway attempts reconstruct identical state after restart |
| 2. Retrieval memory | Structured/lexical search, duplicate suppression, optional embeddings/vector search, adaptive retrieval weights | Relevant episodes retrieved with measured relevance and bounded latency |
| 3. Evidence graph | Verifier provenance/reliability, scoped claims, contradictions, staleness, task/model capability relationships | Every capability estimate can be traced to scoped evidence |
| 4. Memory policy | Evidence aggregation, uncertainty, fallback/backoff, decision explanation, derived capability projection | Held-out repeated evaluation safely matches or beats baselines |
| 5. Controlled rollout | Low-risk randomized canary, propensity logging, monitoring, rollback | Pre-registered success, calibration, cost and safety gates pass |

## Immediate engineering order

1. Repair CI so it runs both npx vitest run tests/ and the separate test/ suite.
2. Define one canonical versioned candidate ID and migrate selector/updater/replay/event keys.
3. Wire request-created, routing-decision, attempt-started/finished, fallback and verification
   events into the actual gateway lifecycle.
4. Ensure verifier reliability and evidence type reach the updater.
5. Implement a durable store with a safe multi-process concurrency model; JSONL remains a
   single-process/development option only.
6. Add deterministic replay and lifecycle tests before adding semantic retrieval.
7. Add retrieval in stages: exact/structured and lexical first; embeddings/vector and graph
   later, behind configuration.
8. Add evidence-aware aggregation and a memory-backed shadow policy.
9. Run offline repeated candidate-by-task evaluation with locked task-family/source holdouts.
10. Only then enable controlled low-risk canary traffic.

## Benchmark programme: external ranking before activation

The benchmark strategy is specified in [BENCHMARK_STRATEGY_V1.md](BENCHMARK_STRATEGY_V1.md).
Do not treat the current synthetic memory benchmark, golden-route check or heuristic shadow
comparison as evidence that A3M beats other routers. The benchmark programme separates
router-selection quality from end-to-end agent-work quality and operational reliability.

| Priority | Benchmark | Purpose | Planned integration |
|---|---|---|---|
| P0 | [RouterArena](https://github.com/RouteWorks/RouterArena) | External router comparison across accuracy, cost, optimality, robustness and latency | Add A3M adapter; run full and robustness tracks; obey evaluation-only/no-tuning rules |
| P0 | [LLMRouterBench](https://github.com/ynulihao/LLMRouterBench) | Broad standardized performance and performance-cost routing comparison, multiple datasets/model pools/baselines | Add adapter; report in-domain and out-of-domain splits against common model pools |
| P0 | [AutoBench Router Benchmark](https://www.autobench.org/reports) | Independent cost-aware sanity audit on long, open-ended prompts and billed prices | Reproduce protocol/data where access permits; compare against best fixed model with paired resampling |
| P1 | [Terminal-Bench 3.0](https://www.tbench.ai/news/terminal-bench-3-0) | Full terminal/agent workflow success, cost and trajectory efficiency | Keep agent harness fixed; route each model invocation through A3M |
| P1 | [SWE-Bench Pro V2](https://labs.scale.com/leaderboard/swe_bench_pro_public_v2) | Long-horizon software engineering with refreshed public tasks and locked evaluation | Integrate supported harness; use pristine verifier and report residual verifier risks |
| P1 | [BFCL V4](https://gorilla.cs.berkeley.edu/leaderboard) | Function/tool-call correctness, multi-turn and agentic tool use | Evaluate exact tool-call outcomes through the same tool schema and verifier |
| P2 | [tau-bench 2.0](https://github.com/sierra-research/tau2-bench) | Multi-turn policy-following workflows in airline, retail and telecom, with multilingual/voice extensions | Start with frozen English text tasks; expand after reproducible tool execution works |
| Supplementary | [SWE-bench Multilingual](https://www.swebench.com/multilingual) | Coding coverage beyond Python | Use as a language-diversity slice, not the sole coding score |

SWE-bench Verified must not be an A3M headline score: OpenAI reported material contamination
and recommended against continuing to use it as a frontier coding-capability measure.
Initial SWE-Bench Pro findings should not be mixed with V2; use the refreshed V2 protocol and
state its remaining verifier attack surface. See benchmark strategy for source and caveats.

## New implementation sequence

11. Build a common benchmark result schema, model-pool manifest, price snapshot, runtime
    manifest and immutable experiment registry entry for every run.
12. Implement the RouterArena A3M adapter and a compliance/reproducibility check. RouterArena
    data is evaluation-only: never train, fit, calibrate or tune A3M on its prompts, labels or
    config/template metadata.
13. Implement LLMRouterBench ingestion/adapters and baseline comparisons. Enforce identical
    candidate pools for all compared routers wherever possible; surface missing candidates and
    per-prompt coverage rather than silently changing the denominator.
14. Reproduce the AutoBench cost-vs-quality protocol with actual billed spend and paired
    bootstrap intervals. Always include the best fixed-model baseline.
15. Add agent-work adapters in this order: BFCL V4, Terminal-Bench 3.0, SWE-Bench Pro V2,
    then tau-bench 2.0. Hold agent scaffolding, tools, context, turn budget and task
    environment constant while changing only routing policy.
16. Build a private, consented A3M/Pi workload evaluation set as a separate track. Keep private
    tasks out of public submissions and do not treat unverified Pi turns as successful tasks.
17. Add routing-learning experiments only after external and agent-work baseline harnesses are
    reproducible. Keep a locked test set and report sample-efficiency curves, drift response
    and cold-start performance.
18. Keep the production selector on legacy until benchmark and rollout gates pass on
    representative, independently verified tasks.

## Explicitly deferred

- Thompson sampling as the default policy.
- EXP3 or additional exploration layers.
- Ecology/pheromone influencing production decisions.
- Multi-model ensembles.
- Full adaptive execution harness.
- Copying or embedding Sfoltire AGPL source.

These can return as challengers only when they show incremental value over the memory-driven
policy on held-out customer-representative workloads.
