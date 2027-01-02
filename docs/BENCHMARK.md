# A3M Router — Benchmark Scorecard and External Adoption

> **Provenance labels used in this document:**
> **[artifact]** — number is backed by a file committed in this repo; you can check it.
> **[external]** — number came from an outside evaluation; it is not reproducible from this
> repo and raw output is not committed here. Treat it as a claim, not a fact.
>
> **RouterArena correction (2026-12-27):** The historical proposal was not merged and
> is not an official result. Earlier publicity statements have been removed and are no
> longer claimed. The upstream public ranking table inspected on 2026-12-27 does not list
> A3M. [Review the historical proposal record](https://github.com/RouteWorks/RouterArena/pull/144).
> A fresh, compliant submission and official evaluation are required before A3M can report
> a leaderboard position.

A3M Router is evaluated on three dimensions:

1. **Latency** [external] — gateway overhead measured with the third-party
   `llm-gateway-bench` tool (methodology below; raw run output is not committed).
2. **Tier routing** [artifact] — the local 200-query artifact in
   [`benchmark-results.json`](../benchmark-results.json) (v2.14.26, 2026-06-03). This measures agreement with routing-tier labels, not the correctness of model answers. See section 2.
3. **External benchmark/adoption contributions** — A3M has merged baseline contributions to RouterEval and MMR-Bench, as well as community resource listings. These are integration milestones, not performance rankings; see [Ecosystem Adoption History](ECOSYSTEM_ADOPTION_HISTORY.md).
4. **RouterArena** [not currently established] — the previous proposals were closed without merge. Resubmission #204 is open as of 2026-12-31. No official A3M leaderboard position is claimed.

---

## 1. Latency Benchmark [external]

**The question everyone asks:** *"How much latency does a gateway add?"*

**The measured answer:** +96ms for passthrough, +236ms for full intelligent routing — on a 138ms baseline.

### The TL;DR

```
Direct call to Groq:          ──▸ 138ms  (baseline)
                              │
Through A3M forced route:     ──▸ 234ms  (+96ms = proxy overhead)
                              │
Through A3M auto (routed):    ──▸ 374ms  (+140ms = routing decision)
```

**+96ms** buys you: injection detection, PII redaction, cache lookup, cost tracking  
**+140ms** buys you: tier classification and model selection per query.

**Total overhead: 236ms.**

### The Details

| Scenario | Time | What's happening |
|:---------|:----:|:-----------------|
| **Direct to Groq** | **138ms** | One HTTP call. No protection. No routing. No cost tracking. Every query uses the same expensive model. |
| **Through A3M (forced route)** | **234ms** | Request hits A3M proxy. Guardrails scan for prompt injection (17 patterns) and PII. Cache checks for semantic duplicates. Cost tracker logs the call. Request forwarded to Groq. Response logged. |
| **Through A3M (auto route)** | **374ms** | Everything above, plus: A3M extracts query signals, scores candidate models and selects a route. |

**The extra 140ms for auto-routing buys tier classification and model selection.**

### The Trade-Off

```text
                        Without A3M                  With A3M
                        ───────────                  ────────
Response time:          138ms                        374ms
Security:               None                         Injection + PII scanning
Cache hits:             None                         Semantic cache
Provider failures:      Manual retry                 Health-aware fallback chain
Cost visibility:        End-of-month surprise        Per-query tracking + budget caps
```

**236ms of overhead is the trade-off for production routing.** These figures are historical,
machine/provider-specific external measurements, not a current guarantee.

### Reproduce This

```bash
pip install llm-gateway-bench
npx a3m-router serve
python3 -m llm_gateway_bench.cli run groq \
  --model llama-3.3-70b-versatile \
  --prompt "What is the capital of France?" \
  --requests 10
python3 -m llm_gateway_bench.cli run custom \
  --model auto \
  --base-url http://localhost:8787/v1 \
  --prompt "What is the capital of France?" \
  --requests 10
```

**Tool:** [llm-gateway-bench](https://github.com/taffy-owo/llm-gateway-bench) v0.2.0  
**Run date:** 2026-05-26  
**Provider:** Groq (llama-3.3-70b-versatile)  
**Methodology:** 3 prompts × 5 requests = 15 calls per scenario, real API calls

---

## 2. Tier-Routing Accuracy Benchmark

**The question everyone asks:** *"Does the complexity classifier actually pick the right tier?"*

**The answer [artifact]:** 62.9% cost savings vs always routing to premium-tier
models, on the committed 200-query run in
[`benchmark-results.json`](../benchmark-results.json) (v2.14.26, 2026-06-03).

Methodology: RouteLLM-inspired (arXiv:2404.06035), 4-tier classification.

### Results

| Metric | Score | Source |
|:-------|:-----:|:--------------|
| Exact-tier routing accuracy | **67.0% (134/200)** | benchmark-results.json |
| Within-one-tier accuracy | **96.0% (192/200)** | benchmark-results.json |
| Cost savings vs all-premium | **62.9%** | benchmark-results.json |
| Over-routing (waste) | 6.5% (13/200) | benchmark-results.json |
| Under-routing (risk) | 26.5% (53/200) | benchmark-results.json |
| Free tier recall | 96.0% (48/50) | benchmark-results.json |

The artifact stores `exact_accuracy: 67` and `adjacent_accuracy: 96` as percentages, not raw counts. The per-tier correct counts sum to 134/200; recomputing the confusion matrix for an exact or adjacent tier yields 192/200 within one tier. The old table incorrectly interpreted 67 and 96 as counts.

These are historical, locally measured routing-tier metrics. They are not answer accuracy, independently verified task success, an official RouterArena score or a comparison against current frontier routers. The 62.9% savings figure is based on the artifact's configured all-premium cost model, not billed spend from a controlled live trial.

---

## 3. External baseline contributions and RouterArena status

A3M's upstream contribution record is broader than RouterArena:

| Project | PR | Status | Meaning |
|---|---|---|---|
| RouterEval | [#4](https://github.com/MilkThink-Lab/RouterEval/pull/4) | Merged 2026-06-03 | Custom baseline router contribution; no rank implied. |
| MMR-Bench | [#4](https://github.com/Hunter-Wrynn/MMR-Bench/pull/4) | Merged 2026-06-28 | The PR body reported 67% accuracy, 63.5% savings and 0.86 robustness; no independent run artifact was attached, so treat these as author-reported submission figures, not a verified benchmark result. |
| Awesome LLM Robotics | [#117](https://github.com/GT-RIPL/Awesome-LLM-Robotics/pull/117) | Merged 2026-06-16 | Community listing, not a software integration. |
| Awesome LLM Gateways | [#1](https://github.com/wauputr4/awesome-llm-gateways/pull/1) | Merged 2026-06-06 | Community listing, not a benchmark. |

Browser Use/CrewAI/AutoGPT upstream integration proposals were closed without merge, despite adapter prototypes and fork-level code. LLMRouterBench #3 was closed without merge. The exact statuses are in [Ecosystem Adoption History](ECOSYSTEM_ADOPTION_HISTORY.md).

## 4. RouterArena: next official evaluation

### RouterArena automated evaluation history

| Submission | Automated full-track result | Review outcome |
|---|---|---|
| [PR #152](https://github.com/RouteWorks/RouterArena/pull/152) | **50.59% accuracy**, Arena score **0.5234**, about **$0.0381/1K**, robustness **0.0000**, 1 abnormal row / 8,400 | Main predictions were acknowledged by maintainers as genuine free-tier inference, but the robustness file was malformed and the PR was later closed as superseded/overlapping. A real measured result, not an accepted leaderboard entry. |
| [PR #189](https://github.com/RouteWorks/RouterArena/pull/189) | Evaluator returned **96.77% accuracy**, score **0.9404**, robustness **1.0000** | **Invalid/withdrawn.** Maintainers found 8,015/8,400 answers marked `routerarena_ground_truth_sync`, 260 placeholders, and fabricated token stubs. Do not use this number as A3M performance. |
| [PR #170](https://github.com/RouteWorks/RouterArena/pull/170) | 5.60% accuracy, score 0.0612, robustness 1.0000 | Free-tier experiment, closed unmerged; not a competitive result. |
| [PR #204](https://github.com/RouteWorks/RouterArena/pull/204) | No complete score established | Still open but incomplete in the latest maintainer review: full 8,400 prediction file, 420 robustness file, router config and actual model outputs/token usage were requested. |

The earlier 96.77% result was not merely "unmerged"; it was explicitly closed for an integrity-policy violation. The 50.59% result is the honest historical reference for real free-tier model calls. Neither is an accepted current leaderboard placement.

The current benchmark plan is in [BENCHMARK_STRATEGY_V1.md](BENCHMARK_STRATEGY_V1.md) and
the upstream integration audit is in [BENCHMARK_INTEGRATION_AUDIT.md](BENCHMARK_INTEGRATION_AUDIT.md).

The **decision-only adapter stage is complete**: the legacy-stateless A3M adapter generated
and schema-validated `sub_10` (809), `full` (8,400) and `robustness` (420) prediction files in a
local RouterArena worktree. This involved no model inference and produced no official score.

The remaining stage is a complete, integrity-compliant submission with real model-generated
responses, real token usage, a pinned candidate/pricing manifest and the correct 420-row
robustness file. PR #204 is still incomplete in the latest maintainer review. No paid inference
should start until the candidate pool, dated prices, expected API-call count and spend estimate
are reviewed and explicitly approved.
