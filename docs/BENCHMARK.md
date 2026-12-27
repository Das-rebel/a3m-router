# A3M Router — Independent Benchmark

> **Provenance labels used in this document:**
> **[artifact]** — number is backed by a file committed in this repo; you can check it.
> **[external]** — number came from an outside evaluation; it is not reproducible from this
> repo and raw output is not committed here. Treat it as a claim, not a fact.
>
> **RouterArena correction (2026-12-27):** A3M's historical RouterArena PR #144 was closed
> without being merged. The submission PR described expected performance around 76% accuracy;
> it did not provide an accepted official evaluation result. The later A3M marketing drafts
> that called 0.9404 / 96.77% an official RouterArena result are withdrawn and must not be
> quoted. The current RouterArena public leaderboard inspected on 2026-12-27 does not list
> A3M. See [PR #144](https://github.com/RouteWorks/RouterArena/pull/144). A fresh,
> compliant submission and official evaluation are required before A3M can claim a rank.

A3M Router is evaluated on three dimensions:

1. **Latency** [external] — gateway overhead measured with the third-party
   `llm-gateway-bench` tool (methodology below; raw run output is not committed).
2. **Routing accuracy** [artifact] — committed in
   [`benchmark-results.json`](../benchmark-results.json) (v2.14.26, 2026-06-03,
   200 queries). See section 2.
3. **RouterArena** [not currently established] — a historical submission was attempted in
   PR #144 but was closed unmerged. No current A3M leaderboard position is claimed.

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
| Exact-tier routing accuracy | 33.5% (67/200) | benchmark-results.json |
| Adjacent-tier accuracy | 48.0% (96/200) | benchmark-results.json |
| Cost savings vs all-premium | **62.9%** | benchmark-results.json |
| Over-routing (waste) | 6.5% (13/200) | benchmark-results.json |
| Under-routing (risk) | 26.5% (53/200) | benchmark-results.json |
| Free tier recall | 96.0% (48/50) | benchmark-results.json |

These are historical routing-tier metrics, not a RouterArena ranking and not verified task-success
measurements.

---

## 3. RouterArena: next official evaluation

The current benchmark plan is in [BENCHMARK_STRATEGY_V1.md](BENCHMARK_STRATEGY_V1.md) and
the upstream integration audit is in [BENCHMARK_INTEGRATION_AUDIT.md](BENCHMARK_INTEGRATION_AUDIT.md).

The first step is to create and validate official RouterArena `sub_10` route predictions
without model inference. A full result requires the official inference and scoring stages.
No paid inference should start until the candidate pool, dated prices, expected API-call count
and spend estimate are reviewed and explicitly approved.
