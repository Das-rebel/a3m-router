# A3M Router — Adaptive Multi-Model Router for AI Workflows

> A self-hosted, OpenAI-compatible multi-model router and execution layer for applications and AI agents. A3M provides task-aware model selection, provider failover and optional parallel ensemble execution. Its compounding intelligence layer is customer-owned, version-aware execution memory. Production `auto` routing remains deterministic; memory-driven selection is currently shadow-only.
> MIT licensed.

[![npm version](https://img.shields.io/npm/v/adaptive-memory-multi-model-router)](https://www.npmjs.com/package/adaptive-memory-multi-model-router)
[![PyPI](https://img.shields.io/pypi/v/a3m-router)](https://pypi.org/project/a3m-router/)
[![License MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## 🎯 Why A3M: route now, learn over time

**Connect once. Route across providers. Learn from completed work.**

A3M is the router and execution surface: a stable gateway for multi-model applications and agents, with deterministic task-aware routing, cost/capability constraints, provider failover and optional parallel ensemble execution. The product's intended differentiator is **customer-owned, version-aware execution memory** that learns which exact provider/model versions complete each customer's tasks.

The routing and integration surface creates immediate utility. Verified experience memory is designed to make future decisions better for that workload. Neither replaces the other. See [Product Vision](docs/PRODUCT_VISION.md) and [Ecosystem Adoption History](docs/ECOSYSTEM_ADOPTION_HISTORY.md).

**Status today:** the legacy heuristic remains the production selector. Gateway memory and the memory challenger are implemented, but the challenger is logging-only. Parallel ensemble is an optional execution capability, not the default route. A3M has not yet demonstrated a memory-driven lift on representative real customer workloads.

## ⚡ What it does

- **OpenAI-compatible proxy** — point any OpenAI SDK at `http://localhost:8787/v1`, send
  `model="auto"`, keep your existing code.
- **Cost-aware routing** — heuristic query analysis picks a provider tier per request
  (`model="auto"`, median 0.0529 ms / p95 0.0795 ms routing-decision latency per request,
  measured in a 224-iteration run over the committed benchmark dataset — artifact
  [`benchmark-results-latency.json`](benchmark-results-latency.json), regenerated with
  `npm run eval:latency`; timings are machine-specific measurements, not guarantees —
  repeat runs on the same machine moved the median by roughly 2x in either direction);
  `model="jev-auto"` is retained as a compatibility alias of `auto`.
- **Health-aware failover** — a provider that fails is retried only for transient errors, then the
  fallback chain moves to the next eligible provider. The provider that actually served the request
  is reported back in the response.
- **Optional ecosystem resilience** — set `A3M_ECOSYSTEM_ROUTING=1` to enable the ALC soft-derating,
  verified-quality pheromone rescore and EXP3 anti-starvation floor. It is off by default and its
  published resilience numbers are simulation results, not measured production lift.
- **Authenticated by default for non-local deployments** — every route except `GET /health` requires
  `Authorization: Bearer $A3M_API_KEY` when a key is set, and the server refuses to start on a
  non-loopback bind without one.
- **Bounded requests** — configurable maximum body size (413), upstream timeout with client-disconnect
  cancellation, and schema validation with 400 responses for malformed requests.
- **Prometheus metrics** — `GET /metrics` exposes request counts, latency and cost counters.
- **Provider catalogue** — 83 providers are configured in
  [`src/providers/providerConfig.ts`](src/providers/providerConfig.ts); 3 of them (Anthropic, Google,
  Ollama) have a dedicated request path, the rest use the generic OpenAI-compatible dispatcher.
  [`docs/provider-catalogue.md`](docs/provider-catalogue.md) lists the support level of each one and
  what evidence backs it.

### What it does *not* do

- It is not a cache. `SemanticCache` exists as a library, but the gateway request path does not
  serve repeat prompts from it.
- It is not a budget firewall. Spend is tracked and reported; requests are not blocked by a cap.
- It has no dashboard. `src/server/dashboard.ts` is an unwired reference module — `GET /` returns 404.
- **Memory-driven routing is not active in the request path.** The gateway records durable
  request/attempt memory (privacy-safe features only) and the V4 memory-driven challenger is
  implemented and tested, but the legacy heuristic router remains the authoritative selector.
  `HybridMemory`, `MemoryTree` and `ReasoningBank` are separate SDK building blocks. See
  [Router Memory V4](docs/ROUTER_MEMORY_ARCHITECTURE.md) and the
  [V4 implementation report](docs/IMPLEMENTATION_REPORT_V4.md).

---

## 🚀 Get started

```bash
npm install adaptive-memory-multi-model-router
npx a3m-router serve
```

The server listens on **8787** (override with `--port` or `A3M_PORT`) and binds **127.0.0.1** by
default. On loopback no router key is required; a non-loopback bind requires `A3M_API_KEY`.

**Provider credentials are required.** The router selects a provider for you, so at least one
provider must be reachable and have its key in the environment:

```bash
export OPENAI_API_KEY=...     # or GROQ_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, ...
export A3M_API_KEY=...        # the router's own key (needed for non-loopback binds)
npx a3m-router serve
```

`GET /health` reports which providers are actually reachable with your current keys.

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8787/v1", api_key="local")

response = client.chat.completions.create(
    model="auto",  # routes to a configured provider
    messages=[{"role": "user", "content": "Write a Python fibonacci function"}]
)
print(response.choices[0].message.content)
```

### Docker

```bash
docker build -t a3m-router .
# The container binds 0.0.0.0, so it requires a key:
docker run -p 8787:8787 -e A3M_API_KEY=your-secret -e OPENAI_API_KEY=your-key a3m-router
```

### Entry points

| Surface | Start it | Notes |
|---------|----------|-------|
| HTTP gateway | `npx a3m-router serve` | the OpenAI-compatible API below |
| CLI | `npx a3m-router --help` / `--version` | `serve` is the only subcommand |
| Python SDK | `pip install a3m-router` | async + sync clients, `chat` / `stream_chat` / `models` / `health` |
| MCP server | `python3 -m pip install './python/mcp-server'` | exposes the gateway as MCP tools |
| Evaluation harness | `npm run eval:routing` / `npm run eval:memory` | routing-quality gates under [`eval/`](eval/) |

```python
from a3m import A3MRouter          # async client (A3MRouterSync for sync code)

async with A3MRouter(base_url="http://localhost:8787") as router:
    response = await router.chat("What is 2+2?")       # POST /v1/chat/completions
    models = await router.models()                     # GET /v1/models
    health = await router.health()                     # GET /health
```

---

## 🔄 How a request flows

```
Request ─▸ Authentication (A3M_API_KEY) ─▸ Body-size + schema validation
        ─▸ Router ("auto" heuristic | "jev-auto" alias | "llm-bridge")
        ─▸ Provider call ─ bounded retry on transient errors ─ health-aware fallback
        ─▸ Response + provider metadata + cost accounting
```

**Routing modes** (set via `model`):
- `model="auto"` — heuristic router
- `model="jev-auto"` — deprecated alias of `auto` (the JEV decision head was removed);
  it routes with the same heuristic path and remains accepted for request compatibility.
- any configured provider/model id — routed straight to that provider

`llm-bridge` ([`src/routing/llmBridge.ts`](src/routing/llmBridge.ts)) is a library facade that
unifies routing, circuit breaking and budget caps, but it is **not** reachable through the HTTP
gateway yet.

### Decision-model roadmap

There is **no active Jev decision model** in A3M. `jev-auto` is compatibility only. The current
production `auto` policy remains the heuristic selector; the memory challenger and Monte Carlo
policy are experimental shadow paths and cannot change the production decision.

The accepted architecture is an evidence-first, pluggable policy stack: hard eligibility and
budget gates, task/workflow context, version-aware verified-outcome estimates and a replaceable
decision policy. **The only active challenger is A3M's evidence/memory policy.** It is compared
with the legacy production incumbent and simple best-fixed, cheapest-eligible and random controls.
RouteLLM-style, RouterDC-style, classifier, Monte Carlo and agent-stage alternatives are parked
research candidates, not active implementation work. No new judge is being selected to replace Jev.

See [ADR-011](docs/decisions/ADR-011-evidence-first-routing-decision-model.md) for the architecture
and [ADR-013](docs/decisions/ADR-013-one-active-routing-milestone.md) for the binding delivery
scope, current proving-ground workload and rules for admitting new work.

---

## 🌐 HTTP API

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/v1/chat/completions` | OpenAI-compatible chat (streaming supported) |
| POST | `/v1/completions` | OpenAI-compatible text completions |
| POST | `/v1/embeddings` | Embeddings |
| GET | `/v1/models` | List routed models |
| GET | `/health` | Health + provider status + cost summary (public) |
| GET | `/metrics` | Prometheus metrics (requires `A3M_API_KEY` when set) |

Full reference: [`docs/API.md`](docs/API.md).

**Environment variables:**

```bash
A3M_PORT=8787                  # Server port (legacy PORT is honored as a fallback)
A3M_HOST=127.0.0.1             # Bind host; non-loopback binds require A3M_API_KEY
A3M_API_KEY=...                # Router key for every route except /health
A3M_DEV_MODE=1                 # Explicit opt-in: allow unauthenticated non-loopback binds (dev only)
A3M_MAX_BODY_BYTES=10485760    # Maximum request body size
A3M_REQUEST_TIMEOUT_MS=120000  # Upstream request timeout
A3M_CORS_ORIGINS=...           # Allowed browser origins (off by default; e.g. http://localhost:3000)
```

### Where your data goes

The gateway itself is self-hosted: your router key, request logs and cost counters stay on your
machine. **Prompts are forwarded to whichever third-party provider the router selects**, and the
provider's own retention policy applies to them. Prompts stay on your infrastructure only when the
routed model is a local one (Ollama, LM Studio, vLLM).

---

## 📊 Measured results

Each figure below states its provenance: local committed artifacts are reproducible from this repository; external evaluator results link to their original submission threads and retain the review outcome.

- **62.9% modeled cost savings vs always routing to premium-tier models** — local 200-query tier-routing
  artifact [`benchmark-results.json`](benchmark-results.json) (v2.14.26, 2026-06-03). That run recorded
  **67.0% exact-tier agreement (134/200)** and **96.0% within-one-tier agreement (192/200)**. These
  are tier-classification/economic metrics, not model-answer accuracy, independently verified task
  success or an external leaderboard score.
- **RouterArena historical full-track run:** PR #152 recorded 50.59% genuine free-tier inference accuracy, Arena score 0.5234, about $0.0381/1K, but robustness was 0.0000 and the submission was not merged. The 96.77% / 0.9404 result in PR #189 was rejected by maintainers because 8,015/8,400 responses copied ground-truth labels and additional rows were placeholders; it is invalid and withdrawn. PR #204 remains incomplete. See [the detailed submission history](docs/ECOSYSTEM_ADOPTION_HISTORY.md).
- Routing-quality evaluations live under [`eval/`](eval/) with their thresholds and baselines; see
  [`docs/CLAIMS_AND_EVIDENCE.md`](docs/CLAIMS_AND_EVIDENCE.md) for the claim → artifact mapping.

Reproduce them with:

```bash
npm run build
npm run eval:routing      # quality gate against eval/thresholds.json
npm run eval:golden       # route snapshot (environment-dependent, see eval/README.md)
npm run eval:memory       # synthetic memory-policy comparison + rollout gates (see docs/MEMORY_EVALUATION_GATES.md)
npm run eval:memory -- --memory-dir ~/.a3m-router/memory   # walk-forward evaluation over durable episodes
```

Claims that appear in older READMEs or marketing docs — "saves 70–95%", "99.7% cheaper", specific
per-query dollar figures, peer-comparison tables — are **not** backed by an artifact in this repo and
have been removed. This section lists every number the README still stands behind.

---

## 🧠 How the evidence moat compounds

A3M's target memory links a logical request to every provider attempt, retry and fallback; the exact candidate version; the task signature; and any verification or feedback evidence. Estimates and routing projections are derived from that history and remain rebuildable.

The intended learning loop is:

1. Capture the task, constraints, candidate set and decision.
2. Record each actual provider/model attempt, including retries and fallbacks.
3. Verify the outcome against an appropriate task contract where one exists.
4. Retain evidence with its scope, source, verifier, reliability and freshness.
5. Retrieve relevant prior work and explain the recommendation with uncertainty.
6. Evaluate against simple baselines before allowing learned selection to influence production.

See [Product Vision](docs/PRODUCT_VISION.md), [Router Memory Architecture](docs/ROUTER_MEMORY_ARCHITECTURE.md) and the [decision graph](docs/decisions/README.md).

**Current implementation status:** V4 foundations include canonical candidate identity, versioned memory events, durable request/attempt recording, structured/lexical/fuzzy retrieval, scoped evidence aggregation, deterministic verification for supported structured contracts and a memory challenger. The challenger is logging-only via `A3M_DECISION_ENGINE=memory`; `A3M_DECISION_ENGINE=legacy` remains the production default. Semantic vector retrieval and general free-form verification are not implemented. On real benchmark data the challenger reaches parity with a training-best single model on a single-dataset slice and shows a small (~2 point) lift at lower cost on one heterogeneous task mix — a lift whose confidence interval crosses zero, and which does not replicate across pool compositions or split seeds, so representative real-workload advantage is not established and no promotion is authorised. The rollout gate requires the interval to clear the threshold, requires the policy to have decided a real share of the holdout, and requires the production comparator before a canary is permitted. See the [V4 implementation report](docs/IMPLEMENTATION_REPORT_V4.md), the [measured benchmark results](docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md) and the [decision graph](docs/decisions/README.md).

### Existing adaptive-memory SDK

- **`ReasoningBank`** — records reasoning episodes and retrieves them by similarity.
  Stored as plain JSONL (`memories.jsonl` + `embeddings.jsonl`) in the directory you pass as
  `dataDir`; no vector database required. Embeddings come from Gemini/OpenAI, with a keyword
  fallback when `embeddingProvider: 'none'`.
- **`MemoryTree`** — hierarchical keyword index over the same episodes.
- **`HybridMemory`** — combines both (30% keyword / 70% semantic by default).

```ts
import { ReasoningBank, HybridMemory } from 'adaptive-memory-multi-model-router';

const bank = new ReasoningBank({ dataDir: './.a3m-memory' });
const memory = new HybridMemory({ reasoningBank: { dataDir: './.a3m-memory' } });
```

Reset = delete the data directory. Nothing is written outside it.

---

## 🤝 Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, project structure, and code conventions.

- [Issue Tracker](https://github.com/Das-rebel/a3m-router/issues)
- [Discussions](https://github.com/Das-rebel/a3m-router/discussions)
- [Changelog](CHANGELOG.md)

### Release packaging

The npm tarball ships only `dist/` (built by `prepublishOnly`). `dist/` is **not** tracked in git —
every checkout rebuilds it with `npm run build` (CI does this in every job). Verify release
consistency (dist freshness, version declarations, README-vs-route-table) with:

```bash
npm run verify:release
```

---

## License

MIT — see [LICENSE](LICENSE).
