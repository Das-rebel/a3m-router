# A3M Router — Self-Hosted LLM Routing Gateway

![Biosemiotic Routing](assets/biosemiotic.svg)

> An OpenAI-compatible proxy that routes each request to the cheapest configured
> provider that can handle it — with failover, budget caps, and a semantic cache.
> Self-hosted. MIT licensed.

[![npm version](https://img.shields.io/npm/v/adaptive-memory-multi-model-router)](https://www.npmjs.com/package/adaptive-memory-multi-model-router)
[![PyPI](https://img.shields.io/pypi/v/a3m-router)](https://pypi.org/project/a3m-router/)
[![License MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## ⚡ What it does

- **OpenAI-compatible proxy** — point any OpenAI SDK at `http://localhost:8787/v1`, set `model="auto"`, keep your existing code.
- **Cost-aware routing** — heuristic query analysis picks a provider tier per request (`model="auto"`, ~0.4ms overhead), with an ML decision head option (`model="jev-auto"`).
- **Failover** — health-aware fallback chain with bounded retries when a provider fails.
- **Semantic cache** — repeated prompts are served locally instead of hitting a provider.
- **Budget enforcement** — hard per-query and aggregate cost caps.
- **83 provider integrations** across free / cheap / mid / premium / enterprise tiers, defined in [`src/providers/providerConfig.ts`](src/providers/providerConfig.ts). Availability is checked at runtime; nothing is hardcoded as "up".
- **Dashboard** — live request/provider/cost view served at `GET /`.

---

## 🚀 Get started

```bash
npm install adaptive-memory-multi-model-router
npx a3m-router serve
```

The server listens on port **8787** (override with `--port` or `A3M_PORT`). On the
default loopback host no API key is required; non-loopback binds require `A3M_API_KEY`.

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8787/v1", api_key="not-needed")

response = client.chat.completions.create(
    model="auto",  # routes to a configured provider
    messages=[{"role": "user", "content": "Write a Python fibonacci function"}]
)
print(response.choices[0].message.content)
```

### Docker

```bash
docker build -t a3m-router .
# The container binds 0.0.0.0, so it requires an API key:
docker run -p 8787:8787 -e A3M_API_KEY=your-secret a3m-router
```

### Python SDK

```bash
pip install a3m-router
```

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
Request ─▸ Semantic cache ─▸ Security middleware ─▸ Cost/budget check
        ─▸ Router ("auto" heuristic or "jev-auto" ML head)
        ─▸ Provider call with health-aware fallback + bounded retries
```

**Routing modes** (set via `model`):
- `model="auto"` — heuristic router
- `model="jev-auto"` — ML decision head, calibrated probabilities, ~2ms warm
- `model="llm-bridge"` — unified facade with circuit breaking + cost budget caps

---

## 🌐 HTTP API

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/v1/chat/completions` | OpenAI-compatible chat (streaming supported) |
| POST | `/v1/completions` | OpenAI-compatible text completions |
| POST | `/v1/embeddings` | Embeddings |
| GET | `/v1/models` | List routed models |
| GET | `/health` | Health + provider status + cost summary |
| GET | `/metrics` | Prometheus metrics (requires `A3M_API_KEY` when set) |
| GET | `/` | HTML dashboard |
| GET | `/api/stats`, `/api/providers`, `/api/requests` | Dashboard data |
| POST | `/api/clear` | Reset dashboard counters |

Full reference: [`docs/API.md`](docs/API.md).

**Environment variables:**
```bash
A3M_PORT=8787          # Server port (legacy PORT is honored as a fallback)
A3M_HOST=127.0.0.1     # Bind host; non-loopback binds require A3M_API_KEY
A3M_API_KEY=...        # API key for the router itself (required for non-loopback binds)
A3M_DEV_MODE=1         # Explicit opt-in: allow unauthenticated non-loopback binds (dev only)
A3M_LOG_LEVEL=debug    # Debug logging
```

---

## 📊 Measured results

Numbers stated here come from artifacts committed in this repo, so you can reproduce
or contest them:

- **62.9% cost savings vs always routing to premium-tier models** — 200-query routing
  benchmark, artifact [`benchmark-results.json`](benchmark-results.json) (v2.14.26,
  2026-06-03). The same run measured 33.5% exact-tier routing accuracy and 48%
  adjacent-tier accuracy, i.e. the router sometimes picks a neighbouring tier.
- Routing-quality evaluations live under [`eval/`](eval/) with their thresholds and
  baselines; see [`docs/CLAIMS_AND_EVIDENCE.md`](docs/CLAIMS_AND_EVIDENCE.md) for the
  claim → artifact mapping.

Claims that appear in older READMEs or marketing docs — "saves 70–95%", "99.7%
cheaper", specific per-query dollar figures, peer-comparison tables — are **not**
backed by an artifact in this repo and have been removed. This section lists every
number this README still stands behind.

---

## 🤝 Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, project structure, and code conventions.

- [Issue Tracker](https://github.com/Das-rebel/a3m-router/issues)
- [Discussions](https://github.com/Das-rebel/a3m-router/discussions)
- [Changelog](CHANGELOG.md)

### Release packaging

The npm tarball ships only `dist/` (built by `prepublishOnly`). `dist/` is **not**
tracked in git — every checkout rebuilds it with `npm run build` (CI does this in
every job). Verify release consistency (dist freshness, version declarations,
README-vs-route-table) with:

```bash
npm run verify:release
```

---

## License

MIT — see [LICENSE](LICENSE).
