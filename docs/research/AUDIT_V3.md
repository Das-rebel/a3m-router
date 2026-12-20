# A3M Router V3 — Stage A Audit

- Date: 2026-02-19
- Repository: `~/a3m-router` (clone of `Das-rebel/a3m-router`)
- Branch: `fix/gateway-integrity-p0`
- Starting commit: `fcce8ef` (== `origin/main`)
- Working tree at start: **dirty** (14 files). Preserved verbatim in checkpoint commit `47745d0`
  ("chore: checkpoint working tree before A3M Router V3 work"). No reset, stash, clean or
  checkout-over was performed.
- Toolchain: Node 24, npm 11.

> A second clone `~/a3m-router-local` (v2.18.1, 3 unpushed commits, 89 dirty files) exists.
> `~/a3m-router` was chosen as the authoritative working copy for this effort.

## 1. Baseline checks (before any source change)

| Command | Result |
|---|---|
| `npm run build` | **PASS** (exit 0) |
| `npx vitest run` | **591 passed, 2 skipped, 1 failed suite** (exit 1) |
| `npx eslint src/` | **FAILS TO START** (exit 2) |

Both failures are pre-existing and unrelated to V3 work:

- **vitest**: the failing suite is a stale generated artifact under `dist.bak-2026-12-04/`.
  `vitest.config.ts` excludes `**/dist/**` but not `dist.bak-*`, so compiled copies of tests
  are collected. This directory is tracked in git.
- **eslint**: no config file (`eslint.config.*` absent; only a legacy `.eslintrc`), and
  `eslint` is not a dependency. The `lint` script therefore cannot run as-is.

Neither was "fixed" silently; both are recorded here.

## 2. Plausible causes / risks (7), narrowed to 2

1. **Split-brain ecosystem state** — selection and learning operate on different objects.
2. **Transport success conflated with task quality** — the only feedback is `health.recordSuccess`.
3. **MC-dropout is not Monte Carlo model selection** — `computeLogits()` returns the masked weights.
4. **JEV entanglement** across source, weights, tools, tests, docs and a build hook.
5. **Retry/fallback attribution** and update idempotency.
6. **Streaming terminal states** rely on error-message string matching.
7. **No durable persistence** — all learning state is in-memory.

**Narrowed to (1) and (2)** for Stage B: they compound. Feedback may be written to a duplicate
instance *and* be the wrong kind of signal, so any posterior learned from it is doubly invalid.

## 3. Request lifecycle trace (answers to the 10 questions)

1. **Which router selects candidates?** `routeQuery` in `src/routing/advancedRouter.ts:973`.
   Ecosystem availability filtering uses the module singleton `globalEcosystemRouter`
   (`advancedRouter.ts:18`, `:1027-1029`, rescore at `:1170-1172`).
2. **Which ecosystem instance receives success/failure?** `ProviderHealthManager`'s private
   `this.eco` (`src/routing/providerHealth.ts:139`, constructed `:158`, fed at `:218` and `:255`),
   through `globalHealthManager` (`providerHealth.ts:709`).
3. **Same instance?** **No.** `globalEcosystemRouter = new EcosystemRouter()`
   (`ecosystemRouter.ts:231`) is read by the router; `this.eco = new EcosystemRouter(...)`
   (`providerHealth.ts:158`) is written by the health manager. These are two distinct objects
   with independent `AlcBreaker` and `PheromoneField` state. This is the split-brain path.
4. **What constitutes provider success?** A transport-level outcome: in streaming,
   `attempt.ok` after retry commits (`proxyServer.ts:878`); in non-streaming, a returned result
   with usage (`:1088`). `empty_response` is recorded as failure (`:1096`). Nothing records
   whether the answer was correct or useful.
5. **Where are model/provider/version and actual fallback provider recorded?**
   `providerHealthKey(candidate)` (`proxyServer.ts:935`) is derived from the candidate that was
   actually tried. The streaming path returns the mapping that actually served
   (`streamProviderResponse` → `usedMapping`), and `chatHandler.ts:161` uses it for cost. There is
   **no model-version component** in the key.
6. **Streaming terminal states** are represented by the `StreamAttemptResult`
   (`ok` / `committed` / `error`), a separate `timeoutError`, and detection of client disconnect by
   matching the string `"Client disconnected"` in error messages (`proxyServer.ts:869`, `:898`).
   Partial streams are not explicitly modelled.
7. **Can a retry/fallback update learning more than once?** Yes, in the sense that each candidate in
   the chain records independently, and retries are invisible to the learning layer (only the final
   pre-commit failure is recorded). There is no idempotency key on updates.
8. **Does cost accounting use the actual provider after fallback?** Yes for the streaming path
   (`usedMapping`, `chatHandler.ts:161`).
9. **What state is in-memory vs persisted?** All of it is in-memory: health metrics, ecosystem
   effort/pheromone maps, request logs (`src/server/state.ts`, capped at 1000). Nothing is persisted
   or reconstructed on restart.
10. **Concurrency safety?** Within one Node process updates are serialized by the event loop, but
    there is no cross-process coordination and no persistence, so multi-process deployment cannot
    share learning state.

## 4. JEV audit

`rg` finds JEV references in **48 files**, including:

- `src/routing/jev/` (`jevRouter`, `optionAttention`, `remote`, `types`, `weights`, tokenizer)
- model weights and a tokenizer asset
- `tools/train_jev.py`, `tools/distill.mjs`, `tools/calibrate_temp.py`
- tests, docs, and a `build` script hook that copies the weights into `dist/`

No removal was performed in Stage A. Dependencies must be mapped first (Stage C).

## 5. MC-dropout finding

`src/ensemble/mcDropout.ts`: stochastic passes mask the supplied weight vector and
`computeLogits()` returns those masked weights. It does not evaluate a predictive model, uses
unseeded `Math.random()`, and therefore is not Bayesian model-selection uncertainty. It must not
be presented as such.

## 6. Existing docs

There is no `docs/research/` directory and no existing V3 decision/ledger documents, so the V3
doc set will be created fresh rather than consolidated. `docs/design/ECOSYSTEM_ROUTING.md` remains
the canonical description of the current P1 ecosystem machinery and will be referenced, not
duplicated.
