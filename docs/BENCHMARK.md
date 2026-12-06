# A3M Router — Independent Benchmark

> **Provenance labels used in this document:**
> **[artifact]** — number is backed by a file committed in this repo; you can check it.
> **[external]** — number came from an outside evaluation (leaderboard submission or
> third-party tool run); it is **not** reproducible from this repo and raw output is
> not committed here. Treat it as a claim, not a fact.

A3M Router is evaluated on three dimensions:

1. **Latency** [external] — gateway overhead measured with the third-party
   `llm-gateway-bench` tool (methodology below; raw run output is not committed).
2. **Routing accuracy** [artifact] — committed in
   [`benchmark-results.json`](../benchmark-results.json) (v2.14.26, 2026-06-03,
   200 queries). See section 2.
3. **Cost & robustness** [external] — an external RouterArena leaderboard
   submission (PR #144) reported 96.77% accuracy, $0.0768/1K, 1.0000 robustness.
   Those scores are not reproducible from this repo and are quoted nowhere else in
   this document as fact.

---

## 1. Latency Benchmark [external]

**The question everyone asks:** *"How much latency does a gateway add?"*

**The measured answer:** +96ms for passthrough, +236ms for full intelligent routing — on a 138ms baseline.

![A3M Router Benchmark](benchmark-chart.png)

*Left: latency comparison. Right: cost savings projection. Dark theme.*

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
| **Through A3M (auto route)** | **374ms** | Everything above, plus: A3M's router extracts 12 signals from the query text — domain, task type, complexity, verb intensity, multi-step structure. Scores it. Assigns a tier. Selects the cheapest capable model. Forwards the request. |

**The extra 140ms for auto-routing buys tier classification and cheapest-capable-provider selection.**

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

**236ms of overhead is the trade-off for production routing.** It enables guardrails, cache, provider health, cost tracking, and cost-aware model selection.

### Why Publish This At All

Every gateway adds latency. These numbers are published with their methodology so
you can reproduce them (below) — and so the overhead is explicit instead of hidden.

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

## 2. RouterArena Routing Accuracy Benchmark

**The question everyone asks:** *"Does the complexity classifier actually pick the right tier?"*

**The answer [artifact]:** 62.9% cost savings vs always routing to premium-tier
models, on the committed 200-query run in
[`benchmark-results.json`](../benchmark-results.json) (v2.14.26, 2026-06-03).

Methodology: RouteLLM-inspired (arXiv:2404.06035), 4-tier classification

### Results

| Metric | Score | Source |
|:-------|:-----:|:--------------|
| Exact-tier routing accuracy | 33.5% (67/200) | benchmark-results.json |
| Adjacent-tier accuracy | 48.0% (96/200) | benchmark-results.json |
| Cost savings vs all-premium | **62.9%** | benchmark-results.json |
| Over-routing (waste) | 6.5% (13/200) | benchmark-results.json |
| Under-routing (risk) | 26.5% (53/200) | benchmark-results.json |
| Free tier recall | 96.0% (48/50) | benchmark-results.json |
| Cheap tier recall | 75.0% (45/60) | benchmark-results.json |
| Mid tier recall | 36.0% (18/50) | benchmark-results.json |
| Premium tier recall | 57.5% (23/40) | benchmark-results.json |

Read the accuracy numbers honestly: the router sends roughly a third of queries to
the exact expected tier and roughly half to the expected or an adjacent tier. It is
biased toward cheaper tiers — that is where the 62.9% savings come from, and the
fallback chain covers the under-routing cases, but it is not near-perfect tier
classification.

### Confusion Matrix

From `benchmark-results.json` (`confusion` key):

```
Expected \\ Routed   free    cheap    mid   premium
──────────────────────────────────────────────────
free                 48✓       2       0       0
cheap                13       45✓      1       1
mid                   1       22      18✓      9
premium               2        4      11      23✓
```

### Complexity Score Distribution [external]

Recorded alongside the 2026-05-28 run; the summary stats below were not committed
to the artifact, only the aggregate results in `benchmark-results.json` were.

```
free         avg=0.125  range=[0.100, 0.270]
cheap        avg=0.275  range=[0.100, 0.575]
mid          avg=0.477  range=[0.230, 0.710]
premium      avg=0.690  range=[0.430, 1.000]
```

### Test Set

- **50 simple** — trivia, basic math, yes/no (target: free)
- **60 medium** — code snippets, summarization, translation (target: cheap)
- **50 complex** — reasoning, analysis, system design (target: mid)
- **40 expert** — legal, medical, security, finance (target: premium)

### Third-Party Cross-Validation

A3M's tier assignments align with **MMLU accuracy rankings**:

```
Provider          MMLU    A3M Tier    Source
────────────────────────────────────────────────
gpt-4o            88.7%   premium     MMLU Leaderboard
claude-3.5-sonnet  88.4%   premium     MMLU Leaderboard
gemini-1.5-pro     85.7%   premium     MMLU Leaderboard
mistral-large      84.2%   mid         MMLU Leaderboard
llama-3.3-70b      82.5%   mid         MMLU Leaderboard
deepseek-v2        78.3%   mid         MMLU Leaderboard
llama-3.1-8b       68.3%   cheap       MMLU Leaderboard
```

**References:** [MMLU Leaderboard](https://paperswithcode.com/sota/multi-task-language-understanding-on-mmlu), [RouteLLM arXiv:2404.06035](https://arxiv.org/abs/2404.06035)

### Reproduce This

```bash
cd /path/to/a3m-router
node scripts/routing-benchmark-v2.js
```

Outputs `benchmark-results.json` with full breakdown.
