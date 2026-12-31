
# A3M Router V4 Delivery Plan: Router Memory

This plan supersedes the V3 production-wiring sequence. V3 modules remain available as
experimental foundations. The production request path remains on legacy routing until all
gates are satisfied.

| Phase | Scope | Exit condition |
|---|---|---|
| 0. Truth, policy port and identity | CI coverage, canonical candidate identity, event/task/evidence schemas, production lifecycle audit, central request-path integration of the exported DecisionPolicyRegistry with legacy as the only production policy | Tests execute; shared eligibility gate is used by the request path; identity and lifecycle invariants are explicit |
| 1. Durable episodes | Request/attempt/trajectory event wiring, persistent ledger, idempotency, concurrency, replay, privacy and retention | Real gateway attempts reconstruct identical state after restart |
| 2. Retrieval memory | Structured/lexical search, duplicate suppression, optional local embeddings/vector search, RouterEval-style top-k neighbour retrieval and adaptive retrieval weights | Relevant episodes retrieved with measured relevance and bounded latency; query-neighbour challenger is reproducible on permitted training data |
| 3. Evidence graph | Verifier provenance/reliability, scoped claims, contradictions, staleness, task/model capability relationships | Every capability estimate can be traced to scoped evidence |
| 4. Memory policy | Evidence aggregation, uncertainty, fallback/backoff, decision explanation, derived capability projection | Held-out repeated evaluation safely matches or beats baselines |
| 5. Controlled rollout | Low-risk randomized canary, propensity logging, monitoring, rollback | Pre-registered success, calibration, cost and safety gates pass |

**Rollout gate contract (ADR-003, ADR-007):** the gate requires a paired confidence interval
whose lower bound clears the threshold, a minimum number of distinct decided holdout tasks and a
minimum holdout coverage, the memory policy measured on the tasks it decided (no fallback to a
backoff-inflated rate), a separate full-workload comparison against the legacy A3M selector, the
production comparator before a canary is permitted, and the historical-model baseline as a
non-blocking diagnostic. Production routing remains legacy-authoritative.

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
11. Add a separate execution-topology contract (single, fallback, bounded parallel ensemble, staged agent) and account for full trajectory cost before any topology policy can influence the gateway.

## Benchmark programme: external ranking before activation

The benchmark strategy is specified in [BENCHMARK_STRATEGY_V1.md](BENCHMARK_STRATEGY_V1.md).
Do not treat the current synthetic memory benchmark, golden-route check or heuristic shadow
comparison as evidence that A3M beats other routers. The benchmark programme separates
router-selection quality from end-to-end agent-work quality and operational reliability.

| Priority | Benchmark | Purpose | Planned integration |
|---|---|---|---|
| P0 | [RouterArena](https://github.com/RouteWorks/RouterArena) | External router comparison across accuracy, cost, optimality, robustness and latency | **Decision-only adapter implemented and schema-validated locally** (sub_10/full/robustness); remaining work is a complete real-inference submission with correct token/pricing provenance and robustness file. Obey evaluation-only/no-tuning rules. |
| P0 | [LLMRouterBench](https://github.com/ynulihao/LLMRouterBench) | Broad standardized performance and performance-cost routing comparison, multiple datasets/model pools/baselines | Add adapter; report in-domain and out-of-domain splits against common model pools |
| P0 | [AutoBench Router Benchmark](https://www.autobench.org/reports) | Independent cost-aware sanity audit on long, open-ended prompts and billed prices | Reproduce protocol/data where access permits; compare against best fixed model with paired resampling |
| P0 | [RouterEval](https://github.com/MilkThink-Lab/RouterEval) | Reproduce A3M's merged query-neighbour baseline as the first learned, common-pool router challenger | Implement/port the top-k embedding neighbour scorer using permitted training episodes only; evaluate on the same locked holdout and model/version manifest as legacy and memory policies |
| P1 | [MMR-Bench V2](https://github.com/Hunter-Wrynn/MMR-Bench) | Multimodal routing accuracy/cost/generalization | Re-run the merged A3M baseline against the current normalized release and report benchmark-native metrics |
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

12. Build a common benchmark result schema, model-pool manifest, price snapshot, runtime
    manifest and immutable experiment registry entry for every run.
13. Implement the RouterArena A3M adapter and a compliance/reproducibility check. RouterArena
    data is evaluation-only: never train, fit, calibrate or tune A3M on its prompts, labels or
    config/template metadata.
14. Implement LLMRouterBench ingestion/adapters and baseline comparisons. Enforce identical
    candidate pools for all compared routers wherever possible; surface missing candidates and
    per-prompt coverage rather than silently changing the denominator.
15. Reproduce the AutoBench cost-vs-quality protocol with actual billed spend and paired
    bootstrap intervals. Always include the best fixed-model baseline.
16. Add agent-work adapters in this order: BFCL V4, Terminal-Bench 3.0, SWE-Bench Pro V2,
    then tau-bench 2.0. Hold agent scaffolding, tools, context, turn budget and task
    environment constant while changing only routing policy.
17. Build a private, consented A3M/Pi workload evaluation set as a separate track. Keep private
    tasks out of public submissions and do not treat unverified Pi turns as successful tasks.
18. Add routing-learning experiments only after external and agent-work baseline harnesses are
    reproducible. Keep a locked test set and report sample-efficiency curves, drift response
    and cold-start performance.
19. Keep the production selector on legacy until benchmark and rollout gates pass on
    representative, independently verified tasks.

## Explicitly deferred

- Thompson sampling as the default policy.
- EXP3 or additional exploration layers.
- Ecology/pheromone influencing production decisions.
- Automatic ensemble/topology selection in the request path (the optional ensemble implementation remains available and must be evaluated separately).
- Full adaptive execution harness.
- Copying or embedding Sfoltire AGPL source.

These can return as challengers only when they show incremental value over the legacy
incumbent and memory policy on held-out customer-representative workloads.


## External benchmark implementation sequence

See [BENCHMARK_STRATEGY_V1.md](BENCHMARK_STRATEGY_V1.md) for benchmark selection and
[BENCHMARK_INTEGRATION_AUDIT.md](BENCHMARK_INTEGRATION_AUDIT.md) for the verified upstream
contracts, licensing caveats and code-level integration blockers.

The first external benchmark implementation is **RouterArena decision generation only**:
run the small `sub_10` split to generate and validate official model-selection predictions,
without calling model inference. A full score requires RouterArena's separate inference and
evaluation stages and must not be run until its API-spend estimate is approved.

Required sequence:

1. Define common benchmark run, source, candidate-pool, router-decision and verified-outcome contracts.
2. Refactor benchmark-mode routing so cost percentiles and diversity are scoped to the declared candidate pool; external catalogue entries must not influence a run.
3. Implement direct legacy and frozen-memory policy entry points. `A3M_DECISION_ENGINE=memory` currently records a challenger recommendation but `routeQuery` still returns the legacy decision.
4. Add an immutable, dated model-price manifest and explicit RouterArena-name to A3M-candidate mapping; fail closed on incomplete mappings or unavailable candidates.
5. [Implemented; local run validated] Implement the official RouterArena `BaseRouter` adapter, Node decision bridge, exact candidate-pool parity checks, profile inventory and pinned-price manifest builder. The adapter uses legacy stateless selection only. Keep the dataset evaluation-only: no training, tuning, calibration, labels or template/config-based routing. The local decision-only prediction run over the `sub_10`, full and robustness splits is recorded in [`ROUTERARENA_LOCAL_RUN.md`](ROUTERARENA_LOCAL_RUN.md); it involves no paid inference, produces no official score and no leaderboard placement.
6. [Done] Validated locally on `sub_10` (809 entries), `full` (8,400) and `robustness` (420) prediction files; all passed `check_config_prediction_files.py`. No provider inference was run. See `docs/ROUTERARENA_LOCAL_RUN.md`. Paid inference still requires the cost estimate and approval.
7. [Done] Implemented the LLMRouterBench offline outcome-table adapter (`src/benchmark/llmRouterBenchAdapter.ts`, `scripts/llmrouterbench_outcome_table.mjs`, `npm run eval:llmrouterbench`) reusing `src/benchmark/modelTournament.ts`; explicit score semantics and identical candidate coverage; no test scores enter memory or best-single selection. See `docs/LLMROUTERBENCH_ADAPTER.md`.
8. Reproduce AutoBench only if exact protocol/data access permits; otherwise label an independent replication.
9. Add BFCL V4 and Terminal-Bench 3.0; then SWE-Bench Pro V2 and tau-bench 2.0, keeping the agent harness fixed across routing policies.
10. Publish separate benchmark scorecards with common-pool coverage, official metrics, actual cost, paired confidence intervals and explicit limitations.

No external benchmark run, leaderboard submission or paid inference is activated by adding these adapters. Production routing remains legacy until all independent quality, cost, safety and rollout gates pass.
