# A3M Router — Self-Hosted LLM Routing Gateway

> An OpenAI-compatible proxy evolving into an experience-driven model router: it learns from
> the workloads it serves and exposes the evidence behind routing decisions. The gateway
> currently uses heuristic routing; durable memory-driven routing is the accepted V4 direction.
> Self-hosted. MIT licensed.

[![npm version](https://img.shields.io/npm/v/adaptive-memory-multi-model-router)](https://www.npmjs.com/package/adaptive-memory-multi-model-router)
[![PyPI](https://img.shields.io/pypi/v/a3m-router)](https://pypi.org/project/a3m-router/)
[![License MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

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
A3M_CORS_ORIGINS=...           # Allowed browser origins
```

### Where your data goes

The gateway itself is self-hosted: your router key, request logs and cost counters stay on your
machine. **Prompts are forwarded to whichever third-party provider the router selects**, and the
provider's own retention policy applies to them. Prompts stay on your infrastructure only when the
routed model is a local one (Ollama, LM Studio, vLLM).

---

## 📊 Measured results

Numbers stated here come from artifacts committed in this repo, so you can reproduce or contest them:

- **62.9% cost savings vs always routing to premium-tier models** — 200-query routing benchmark,
  artifact [`benchmark-results.json`](benchmark-results.json) (v2.14.26, 2026-06-03). The same run
  measured 33.5% exact-tier routing accuracy and 48% adjacent-tier accuracy, i.e. the router sometimes
  picks a neighbouring tier.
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

## 🧠 Router Memory: accepted direction

A3M is moving toward an experience-driven router. Durable episodes and typed evidence will be
its source of truth; semantic retrieval and a capability graph will connect related tasks,
models, versions and outcomes. Any fast task-to-model projection will be generated from that
memory and remain rebuildable. See the [accepted architecture](docs/ROUTER_MEMORY_ARCHITECTURE.md)
and [ADR-001](docs/decisions/ADR-001-experience-driven-router.md).

**Current status:** the legacy heuristic remains the production selector
(`A3M_DECISION_ENGINE=legacy` by default). V4 Phases 0-5 are implemented and documented in the
[V4 implementation report](docs/IMPLEMENTATION_REPORT_V4.md): canonical candidate identity,
versioned memory events, durable request/attempt memory recorded by the gateway, progressive
retrieval and evidence aggregation, the memory-driven challenger (logging-only shadow mode via
`A3M_DECISION_ENGINE=memory`), and offline evaluation gates with a documented rollback plan.
The offline gates currently do **not** pass on the synthetic benchmark
(`canaryAllowed=false`, `activationAllowed=false`), so memory-driven selection is not active.
The separate memory components below remain standalone SDK building blocks.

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
