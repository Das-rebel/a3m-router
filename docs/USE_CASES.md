# When to Use A3M Router

## Startup (unpredictable API bills)

**Problem:** One busy feature routed entirely to a premium model can spike the monthly bill.

**Solution:** Auto-route simple queries to cheaper tiers, self-host the gateway, and track
per-request cost in the response's `usage` field and in `GET /health`'s cost summary.

**Measured routing effect:** the committed 200-query benchmark
([benchmark-results.json](../benchmark-results.json)) measured 62.9% cost savings vs
always routing to premium-tier models — with honest caveats (see
[BENCHMARK.md](BENCHMARK.md) for the full, provenance-labeled numbers).

```bash
npx a3m-router serve
```

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Summarize this"}]}'
```

---

## Multi-provider resilience

**Problem:** A single provider's outage or rate limit takes your feature down.

**Solution:** Health-aware fallback chain with bounded retries — when the primary provider
fails, the gateway tries the next provider in the fallback chain. Reliability thresholds
and fault-injection scenarios live under [eval/](../eval/) (see
[CLAIMS_AND_EVIDENCE.md](CLAIMS_AND_EVIDENCE.md)).

---

## Cost-Sensitive (High volume, low budget)

**Problem:** Everything routed to GPT-4o = broke by Tuesday.

**Solution:** Intelligent routing to cheapest capable model. Trivial → Groq/DeepSeek. Complex → GPT-4o.

---

## Self-Hosted / Privacy-First

**Problem:** Can't send user data to third-party API gateways (SOC2, HIPAA, GDPR).

**Solution:** Self-hosted MIT proxy. All data stays on your infra. Zero external dependencies.

---

## Observability

**Problem:** No visibility into which providers served traffic or what it cost.

**Solution:** Prometheus metrics at `GET /metrics` (auth-required when `A3M_API_KEY` is
set) and provider health/cost status at `GET /health`.
