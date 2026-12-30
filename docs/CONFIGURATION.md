# Configuration Guide

All runtime configuration is via environment variables (loaded per request by
`src/server/config.ts`) plus an optional provider config file. There is no
config file for gateway settings.

## Gateway settings

| Variable | Default | Description |
|----------|---------|-------------|
| `A3M_PORT` | `8787` | Listen port (legacy `PORT` is honored as a fallback) |
| `A3M_HOST` | `127.0.0.1` | Bind host. Non-loopback binds require `A3M_API_KEY` (see the startup guard below) |
| `A3M_API_KEY` | unset | Gateway auth key. When set, every route except `GET /health` requires it |
| `A3M_DEV_MODE` | unset | Development-only bypass of the insecure-startup guard and auth (`1`/`true`/`yes`) |
| `A3M_ALLOW_INSECURE` | unset | Alias of `A3M_DEV_MODE` |
| `A3M_REQUIRE_AUTH` | unset | Explicit override: `true`/`1` forces auth (refuses to start without a key); `false`/`0` disables auth entirely |
| `A3M_MAX_BODY_BYTES` | `10485760` (10 MiB) | Max request body size; larger bodies get `413` |
| `A3M_REQUEST_TIMEOUT_MS` | `120000` | Upstream provider call timeout |
| `A3M_TRUST_PROXY` | `false` | Loaded into config; not currently consulted by any handler |
| `A3M_CORS_ORIGINS` | none (cross-origin access off) | Comma-separated origin allowlist, or `*` for any origin (explicit opt-in). Disallowed cross-origin requests are rejected with `403` (`origin_not_allowed`); same-origin and non-browser clients (no `Origin` header) are allowed |

## Authentication

Enforced by `src/server/auth.ts` on every registered route except `GET /health`
(the only public route — it never triggers provider spend).

- With `A3M_API_KEY` set: requests must present the key via
  `Authorization: Bearer <key>` or the `x-api-key` header. Comparison is
  constant-time (SHA-256 digest + `timingSafeEqual`); error responses never
  echo key material.
- With no key configured: requests are allowed only on loopback binds or when
  dev mode is on — non-loopback requests are denied with `401`.
- With `A3M_REQUIRE_AUTH=true` but no key: every protected request gets `401`
  (and the server refuses to start; see below).
- `OPTIONS` preflight requests are always public.

## Startup guard

`src/server/bootstrap.ts` (CLI `serve`) and `src/server/proxyServer.ts` both
call `assertSecureStartup()` before listening. The server **refuses to start** when:

- binding a non-loopback `A3M_HOST` with no `A3M_API_KEY` and no dev-mode
  bypass, or
- `A3M_REQUIRE_AUTH=true` with no `A3M_API_KEY` configured.

Fix one of: set `A3M_API_KEY`, keep `A3M_HOST=127.0.0.1`, or explicitly set
`A3M_DEV_MODE=1` (development only).

## Provider credentials

Provider API keys are read from the environment by name, declared per provider
in `src/providers/providerConfig.ts` (`apiKeyEnv` field). Common examples:

| Variable | Provider |
|----------|----------|
| `OPENAI_API_KEY` | OpenAI |
| `ANTHROPIC_API_KEY` | Anthropic |
| `GOOGLE_API_KEY` | Google Gemini |
| `GROQ_API_KEY` | Groq |
| `CEREBRAS_API_KEY` | Cerebras |
| `DEEPSEEK_API_KEY` | DeepSeek |
| `MISTRAL_API_KEY` | Mistral |
| `OPENROUTER_API_KEY` | OpenRouter |
| `XAI_API_KEY` | xAI |
| `AZURE_OPENAI_API_KEY` | Azure OpenAI |
| `AWS_ACCESS_KEY_ID` | AWS Bedrock (with `GOOGLE_APPLICATION_CREDENTIALS`-style secrets for others) |

The full list (one per configured provider) is in `src/providers/providerConfig.ts`;
availability is checked at runtime, so a provider without a usable key is simply
not routed to. Local runtimes (Ollama, vLLM, LM Studio) need no key — only a
reachable endpoint. See [provider-catalogue.md](provider-catalogue.md) for the
per-provider breakdown.

## Provider config file

`loadConfig()` in `src/providers/providerConfig.ts` also merges, in order:

1. an explicit `configPath` argument (programmatic use),
2. `~/.config/a3m-router/providers.json`,
3. `./a3m-providers.json` (project-local).

Entries with a `providers` key override or add provider definitions:

```json
{
  "providers": {
    "groq": { "apiKey": "gsk_...", "models": ["llama-3.3-70b-versatile"] }
  }
}
```

## Optional routing flags

| Variable | Default | Description |
|----------|---------|-------------|
| `A3M_ECOSYSTEM_ROUTING` | off | `1` enables the flag-gated ecosystem router (`src/routing/ecosystemRouter.ts`: adaptive limiter control, pheromone memory, EXP3 mixing) |
| `A3M_DECISION_ENGINE` | `legacy` | Rollout mode: `legacy` \| `shadow` \| `memory` \| `canary` \| `adaptive`. Unknown values fail safe to `legacy`. In `shadow`, the Monte-Carlo adaptive policy is recorded but the legacy selection is returned unchanged (`src/routing/shadowDecision.ts`). In `memory`, the memory-driven challenger is evaluated and recorded while the legacy selection is still returned unchanged (`src/routing/memoryChallengerShadow.ts`). Both are logging-only and never change the selected model |
| `A3M_SHADOW_LOG` | unset | File path for shadow-decision JSONL records. Unset keeps them in memory only |
| `A3M_CHALLENGER_LOG` | unset | File path for memory-challenger shadow JSONL records (`A3M_DECISION_ENGINE=memory`). Unset keeps them in memory only |

### Memory challenger constraints (quality bar)

These variables tighten or relax the eligibility constraints the memory challenger applies when
`A3M_DECISION_ENGINE=memory` evaluates candidates. They affect the **shadow recommendation only** —
the legacy selection is unchanged until the memory challenger is promoted.

| Variable | Default | Meaning |
|----------|---------|---------|
| `A3M_MEMORY_MIN_VERIFIED_QUALITY` | `0.5` | Quality bar. A candidate is selectable only when the lower bound of its independently verified quality reaches this value (0..1). Raise it to demand stronger evidence; lower it to allow candidates with less verification history |
| `A3M_MEMORY_MIN_TRANSPORT_RELIABILITY` | `0.6` | Minimum lower-bound transport reliability (0..1) |
| `A3M_MEMORY_MIN_USABILITY_RATE` | `0.6` | Minimum lower-bound response usability rate (0..1) |
| `A3M_MEMORY_MIN_VERIFIED_VERDICTS` | `1` | Minimum number of scored verification verdicts before a candidate is selectable |
| `A3M_MEMORY_MAX_P95_LATENCY_MS` | unset | Hard ceiling on observed p95 latency, ms |
| `A3M_MEMORY_BUDGET_USD` | unset | Per-request budget ceiling against expected cost, USD |
| `A3M_MEMORY_MAX_AGE_MS` | unset | Maximum age of evidence considered current, ms |
| `A3M_MEMORY_OBJECTIVE` | `cost_per_verified_success` | Selection objective. `cost_per_verified_success` picks the eligible candidate with the lowest expected cost per verified success; `verified_success` picks the one with the highest verified-quality lower bound (ties broken on transport reliability, then usability, then lower cost) |

`A3M_MEMORY_OBJECTIVE` matters because the two objectives optimise different things. The default
optimises spend, and will happily accept a lower task-success rate. The benchmark rollout gates
measure success-rate lift, so a success-maximising challenger is the one that is comparable to a
training-best single model. Measured on the LLMRouterBench slices, switching the objective moved
the challenger from −0.1364 to `0.0000` lift on `humaneval/test` (see
`docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md`).

Invalid values are **ignored, not clamped**, and logged as a warning at request time — an invalid
value leaves the built-in default in force rather than silently applying a different policy than
the operator configured.

## Durable memory (V4 Phase 2)

The gateway records a logical request and every provider attempt (retry/fallback) in durable
memory without changing routing. Selection stays on the legacy policy. Records contain derived
features and a SHA-256 task fingerprint only — never the raw prompt or completion.
See `docs/DURABLE_MEMORY_STORAGE.md` for the storage trade-offs.

| Variable | Default | Description |
|----------|---------|-------------|
| `A3M_MEMORY_ENABLED` | enabled in production, disabled when `NODE_ENV=test` | `0`/`false` disables durable memory recording; `1` forces it on |
| `A3M_MEMORY_DIR` | `~/.a3m-router/memory` | Directory for `memory.sqlite` (or `episodes.jsonl` + `events.jsonl`) |
| `A3M_MEMORY_BACKEND` | `auto` | `auto` \| `sqlite` \| `jsonl` \| `memory`. `auto` uses built-in `node:sqlite` (Node >= 22.5, WAL) and falls back to lock-protected JSONL |
| `A3M_MEMORY_RETENTION_DAYS` | `30` | Request record expiry in days (`0` = no automatic expiry). Expired records are pruned at startup and periodically |
| `A3M_MEMORY_PRUNE_INTERVAL_MS` | `3600000` (1h) | Interval between retention pruning runs (`0` disables the timer; startup pruning still runs) |
| `A3M_MEMORY_PROJECTION` | `1` | Maintain the derived posterior/ecology projection from durable gateway events (rebuilt from the event log at startup, updated as real outcomes are recorded). `0` disables it. It never affects production selection |
| `A3M_ROUTER_VERSION` | `2.18.0` | Router version stored in request records (override) |
| `A3M_DECISION_POLICY_VERSION` | `legacy-policy-v1` | Decision policy label stored in request records and events |

Providers may declare `modelVersions` (model name -> version) in their provider configuration.
The gateway uses that value in the canonical candidate identity (`provider/model@version`).
When absent, A3M falls back in this order (see ADR-008):
1. an exact version reported by the provider (metadata / documented response), if any;
2. `provider.modelVersions[model]` -> `configured_version`;
3. an immutable dated model identifier (`...-YYYY-MM-DD` or `...-YYYYMMDD`) ->
   `exact_version`, e.g. `gpt-4o-2024-08-06` -> `2024-08-06`;
4. otherwise a `mutable_alias` (the alias is recorded, but the version stays the explicit
   `unknown` placeholder) or, when nothing is known at all, `unknown_version`.

A version is never inferred from a marketing name or a mutable alias, and evidence for one
exact version cannot contaminate another version's estimate: different exact versions have
different canonical identities.

Inspect the provenance distribution of the stored memory:

```bash
npx a3m-router memory inspect --versions
npx a3m-router memory inspect --versions --json
npx a3m-router memory inspect --versions --dir ~/.a3m-router/memory
```

The report counts each attempt record as `exact_version`, `configured_version`, `mutable_alias`
or `unknown_version`. `concrete-version fraction` counts only `exact_version + configured_version`
— unknown and mutable alias are **not** counted. Deterministic response verification
(JSON / tool-call structure / truncation) runs on usable non-streaming responses and records
`verification_completed` events with verifier identity `gateway-contract-verifier@1`; free-form
text yields no verification evidence rather than a fake success.

## Starting the server

```bash
npm start                     # node dist/cli.js serve
npx a3m-router serve          # same, via the npm bin
```

The CLI implements exactly `serve [--port N] [--host H]`, `--version`, and
`--help`. See [API.md](API.md) for the route table and
[QUICKSTART.md](QUICKSTART.md) for a minimal walkthrough.
