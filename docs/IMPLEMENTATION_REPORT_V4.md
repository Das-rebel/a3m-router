# A3M Router V4 Engineering Report (in progress)

Repository: `Das-rebel/a3m-router`
Branch: `implementation/router-memory-phase-0-1` (based on `main` at `4fca54b`)
Architecture reference: PR #67, branch `architecture/router-memory-direction`
(not merged).

## Commit history on this branch

| SHA | Summary |
|---|---|
| `65be8e9` | V4 Phase 0–1: audit, canonical candidate identity, versioned event schema/validation, request/attempt lifecycle separation, verifier reliability/provenance, evidence status handling, CI covers `tests/` and `test/` |
| `99e704e` | V4 Phase 2: durable episodic memory (SQLite via built-in `node:sqlite`, WAL, JSONL fallback), task signature, gateway lifecycle instrumentation, retention/deletion, multi-process tests |
| `85a5a09` | V4 Phase 3: progressive retrieval (exact/structured/lexical/fuzzy), temporal filtering, diversity-aware dedup, scoped evidence aggregation, contradiction/staleness/supersession handling |
| `0b8c277` | V4 Phase 4: memory-driven routing challenger (constraints, separate dimensional estimates, cost per verified success objective, capability projection, shadow-only `A3M_DECISION_ENGINE=memory`) |
| `bc184b1` | V4 Phase 5: offline memory benchmark, locked holdouts, repeated runs, rollout gates and rollback plan |

## Activation status (exact, no overclaiming)

- **Production routing remains the legacy heuristic router.** `A3M_DECISION_ENGINE`
  defaults to `legacy`; `routeQuery` returns the legacy decision untouched.
- **Memory-driven selection is NOT live.** The Phase 4 challenger
  (`selectWithMemoryChallenger`) exists and is tested, but it is only reachable
  through the logging-only `A3M_DECISION_ENGINE=memory` mode, which records its
  recommendation and still returns the legacy decision. `activated: false` is
  part of every challenger decision.
- **Durable request/attempt recording IS now wired into the HTTP gateway**
  (`proxyServer.ts` + chat/completions handlers). It records memory but never changes
  selection. It is enabled by default outside `NODE_ENV=test`, configurable via
  `A3M_MEMORY_ENABLED` / `A3M_MEMORY_DIR` / `A3M_MEMORY_BACKEND` /
  `A3M_MEMORY_RETENTION_DAYS`.
- **Retrieval and evidence aggregation (Phase 3) IS implemented as a library**
  (`src/learning/retrieval.ts`) with tests; it is **not** wired into production
  selection.
- **Offline evaluation gates (Phase 5) ARE implemented** (`src/benchmark/memoryBenchmark.ts`,
  `npm run eval:memory`). The harness is synthetic and explicitly labeled so; its
  gate verdict does not activate routing. `activationAllowed` is always `false`;
  a passing gate only allows starting a controlled canary.

## Verified test commands and results

Run on 2026-12-21 in `~/a3m-router`:

```
npm run build                 -> BUILD_EXIT=0
npx vitest run tests/ test/  -> Test Files 38 passed (38); Tests 612 passed (612)
npm run eval:memory          -> exit 1: synthetic gate verdict 'fail' (hybrid_memory 0.7564 vs global_baseline 0.8044); report written to eval/results/memory_latest.json
npm run eval:golden          -> Golden route check PASSED (16 cases)
git diff --check             -> clean
```

`tests/` = 18 files, `test/` = 10 files (plus new Phase 1/2 test files: `tests/identity`,
`test/routerMemoryFoundation`, `test/episodeStore`, `test/gatewayMemory`,
`test/gatewayHttpMemory`, `test/multiProcessStore`). CI now runs both `tests/` and `test/`.

## What Phase 1 established

- One canonical candidate identity: `src/identity/candidateIdentity.ts`
  (`provider/model@modelVersion`, schema `candidate-identity-v1`), used by
  posterior store/updater, replay, feedback attribution, ecology keys, shadow
  decision and event validation.
- Versioned memory events: `learning-event-v0` (legacy, still replayable) and
  `learning-event-v1` (current). Full validation; future versions rejected.
- Request vs attempt lifecycle separation: `eventScope` classification,
  `attemptId` required for v1 attempt events, forbidden on request events,
  `parentAttemptId` for retries/fallbacks.
- Verifier provenance: `verifierId`, `verifierVersion`, `verifierKind`,
  `verifierReliability`, `verifierReliabilityReason`, `evidenceType`,
  `evidenceStatus`, `evidenceProvenance`, `evidenceReferences`.
- Evidence handling: `unknown` transport is not learnable (never counted as
  failure); `stale`/`superseded`/`contested` evidence is retained but withheld
  from posterior updates; verifier reliability weights posterior updates.
- CI runs both `tests/` and `test/`.

## What Phase 2 established

- Storage trade-offs documented in `docs/DURABLE_MEMORY_STORAGE.md`:
  JSONL vs SQLite (`node:sqlite`) vs PostgreSQL. Chosen: SQLite via built-in
  `node:sqlite` (WAL, ACID, cross-process safe, zero npm dependency), with a
  lock-protected JSONL fallback for runtimes without `node:sqlite`.
- Authoritative records:
  - `RequestRecord`: requestId, idempotencyKey, privacy-safe multidimensional
    `taskSignature` (SHA-256 fingerprint, no prompt), candidateSet, selectedCandidate,
    decisionPolicyVersion, routerVersion, decisionProvenance, executionContext,
    retentionClass, expiresAt, timestamp.
  - `AttemptRecord`: attemptId, requestId, attemptIndex, canonical candidateId,
    provider/model/modelVersion, parentAttemptId, fallbackUsed, transportOutcome,
    responseUsability, verification (outcome/verifier/reliability/evidence),
    latencyMs, actualCost, failureClassification, timestamps.
- Gateway wiring: `callWithFallback` and `streamProviderResponse` record requests,
  attempts, fallbacks and stream terminal state for real gateway requests; handlers
  pass the logical `requestId`.
- Idempotent ingestion and durability:
  - SQLite PRIMARY KEYs + `INSERT OR IGNORE`;
  - JSONL lock file + re-read + fsync;
  - verified with real OS child processes (4 processes writing overlapping data to
    the same store; exactly 1 request, 45 unique attempts, 1 event).
- Safe degradation: memory failures are logged once and never fail a request
  (`GatewayMemory.degrade`, `degradedWrites`).
- Retention: `expiresAt` on request records; `deleteExpired` at startup and
  callable; `deleteRequest` cascades to attempts.

## Files added / changed in Phase 2

- Added `docs/DURABLE_MEMORY_STORAGE.md`
- Added `src/learning/taskSignature.ts`
- Added `src/learning/episodeStore.ts`
- Added `src/learning/durableMemory.ts`
- Added `test/episodeStore.test.ts`
- Added `test/gatewayMemory.test.ts`
- Added `test/gatewayHttpMemory.test.ts`
- Added `test/multiProcessStore.test.ts`
- Modified `src/learning/eventLedger.ts` (decision provenance fields:
  `candidateSet`, `selectedCandidate`, `attemptIndex`, `failureClassification`;
  exported `assertPrivacySafeValue`)
- Modified `src/server/proxyServer.ts` (gateway memory instrumentation,
  `FallbackExecOptions.requestId` / `.endpoint`)
- Modified `src/server/handlers/chatHandler.ts` and `completionsHandler.ts`
  (pass logical requestId + endpoint to the execution path)
- Modified `docs/CONFIGURATION.md` (durable memory env vars)
- Modified `CHANGELOG.md`

## What Phase 3 established

`src/learning/retrieval.ts`, built progressively:

1. **Structured exact-match**: SHA-256 task fingerprint (identical prompt class), then
   structural key (intent, language, modality, output contract, execution mode, risk class,
   tools).
2. **Lexical/full-text**: Jaccard overlap over derived `TaskSignature` terms
   (`intent:*`, `lang:*`, `modality:*`, `contract:*`, `mode:*`, `risk:*`, `complexity:*`,
   `ctx:*`, `tool:*`, `niche:*`).
3. **Fuzzy**: character trigram Jaccard over the term bags.
4. **Semantic**: explicitly `semanticRetrieval: 'not_implemented'` — no embedding model is
   justified yet; this is reported, never silently faked.
5. **Temporal/current-state**: `maxAgeMs` excludes stale episodes from selection/evidence.
6. **Diversity-aware selection**: near-duplicates (same fingerprint, or same structural key and
   similarity >= threshold) are collapsed to one representative and reported as duplicates.
   Duplicates never count as independent evidence.
7. **Scoped evidence aggregation** (`aggregateScopedEvidence` / `evidenceForTask`): per canonical
   candidate (version-isolated), with **separate** dimensions:
   - transport: attempts, success/failure/timeout/rate-limited/cancelled/unknown, success rate,
     latency samples/mean/p50/p95;
   - usability: usable/empty/malformed/tool_call/unrated + rate;
   - verification: verdicts, success/partial/failure/unverified, meanScore,
     weightedMeanScore, verifierIds;
   - cost: samples, totalUsd, meanUsd;
   - withheld evidence counts for stale/superseded/contested;
   - contradictions: conflicting verdicts with success/failure counts;
   - provenance: requestIds, verifierIds, evidenceStatuses.
   There is deliberately **no single aggregate utility score**.
8. **Contradiction / staleness / supersession**: explicit handling; withheld evidence is retained
   with provenance but excluded from current estimates.

`TaskSignature` now includes deterministic `intent` and `language` buckets.

## Files added / changed in Phase 3

- Added `src/learning/retrieval.ts`
- Added `test/retrieval.test.ts`
- Modified `src/learning/taskSignature.ts` (intent/language detection)
- Modified `src/learning/episodeStore.ts` (validate optional intent/language)
- Modified `CHANGELOG.md`, `docs/IMPLEMENTATION_REPORT_V4.md`

## What Phase 4 established

`src/learning/memoryChallenger.ts` + `src/routing/memoryChallengerShadow.ts`:

- **Hard eligibility / safety constraints**: candidate identity validity,
  availability, required tool support, multimodal support, context window,
  high-risk unresolved contradictions, budget ceiling, optional known-cost
  requirement.
- **Derive task signature** and **retrieve episodes + evidence** through Phase 3
  (`evidenceForTask`).
- **Separate dimensional estimates** with uncertainty (Beta(1,1) prior,
  approximate 90% bounds via `betaEstimate`):
  - verified quality (weighted by verifier reliability),
  - transport reliability,
  - response usability,
  - cost (observed mean or catalog estimate from per-1k pricing,
    otherwise explicitly unknown),
  - latency (samples, mean, p50, p95).
- **Selection objective**: lowest expected
  `cost per independently verified successful task` =
  `expectedCostUsd / (transportPoint * usabilityPoint * qualityPoint)`,
  subject to the hard constraints. Deterministic tie-break on lower-bound
  quality, transport reliability and candidate id.
- **Decision explanation**: plain-language reasons per candidate, exclusion
  reasons, fallback order, `semantic retrieval: not_implemented`,
  `production activation: false`.
- **Backoff**: when no candidate is eligible (including empty memory), returns
  `selectedCandidate: null`, `backoff.shouldUseLegacy: true`.
- **Derived capability projection** (`buildCapabilityProjection`): rebuildable
  from episodes, deterministic regardless of episode order, includes provenance.
- **Shadow-only rollout**: `A3M_DECISION_ENGINE=memory` computes the challenger
  and records it via `recordMemoryChallengerShadow` (in-memory or
  `A3M_CHALLENGER_LOG` JSONL) while `routeQuery` returns the legacy decision
  unchanged. Unknown mode values still fail safe to `legacy`.

## Files added / changed in Phase 4

- Added `src/learning/memoryChallenger.ts`
- Added `src/routing/memoryChallengerShadow.ts`
- Added `test/memoryChallenger.test.ts`
- Added `test/memoryChallengerShadow.test.ts`
- Modified `src/routing/shadowDecision.ts` (`memory` engine mode,
  `shadowCandidateModel` export, optional cost fields)
- Modified `src/routing/advancedRouter.ts` (memory-mode shadow branch; legacy
  decision always returned)
- Modified `src/learning/retrieval.ts` (verification weight/score sums for the
  challenger's uncertainty estimates; sorted provenance for determinism)
- Modified `docs/CONFIGURATION.md`, `CHANGELOG.md`, this report

## What Phase 5 established

`src/benchmark/memoryBenchmark.ts` + `eval/run_memory_eval.js` +
`docs/MEMORY_EVALUATION_GATES.md`:

- Synthetic deterministic world (`synthetic: true`) with 4 canonical candidates
  and 400 tasks across intents/niches/tool sets/context lengths; every task goes
  through the real `deriveTaskSignature`.
- Latent outcomes drawn separately for transport, usability and verification;
  only a verifier `outcome === 'success'` counts as a verified success.
- Locked holdout (160 of 400 tasks, SHA-256 `holdoutHash`); training memories
  are built only from the training split; holdout outcomes never leak into memory.
- Ten repeated runs over the same holdout with fresh outcome seeds, reporting
  mean and 95% CI.
- Policies compared: `legacy` (real `routeQuery` constrained to the benchmark
  pool), `global_baseline`, `structured_memory` (exact/structured only),
  `hybrid_memory` (full retrieval), `oracle` (reference).
- Separate metrics (verified success, verified score, transport success,
  usability, cost, cost per verified success, oracle gap, backoff, selection
  counts); no single aggregate utility score.
- Explicit gates (`DEFAULT_ROLLOUT_GATES`) and verdicts
  `pass`/`fail`/`insufficient_evidence`. `canaryAllowed` only on `pass`;
  `activationAllowed` is always `false`. Rollback = `A3M_DECISION_ENGINE=legacy`
  (+ `A3M_MEMORY_ENABLED=0`), no state migration required.

### Measured result (`npm run eval:memory`, 10 repeats, 400 tasks)

| Policy | Verified success rate (95% CI) | Cost / verified success | Backoff |
|---|---|---|---|
| legacy | 0.6213 [0.6116, 0.6310] | 0.01034 | 0 |
| global_baseline | 0.8044 [0.7981, 0.8107] | 0.00843 | 0 |
| structured_memory | 0.6213 [0.6116, 0.6310] | 0.01034 | 160.0 |
| hybrid_memory | 0.7564 [0.7495, 0.7633] | 0.01215 | 7.7 |
| oracle (reference) | 0.8522 [0.8427, 0.8617] | 0.00761 | 0 |

Gate verdict: **`fail`** (`lift_over_global_baseline` = -0.048 < 0.0).
All other criteria pass (holdout size, success rate, lift over legacy +0.1351, cost ratio
1.1747 <= 1.25, oracle gap 0.0958 <= 0.35).

Honest interpretation:
- This is a **synthetic** world, not evidence about real models.
- The memory challenger beats the legacy router, but a single global model wins in
  this world's quality distribution; so the gate correctly refuses activation.
- `structured_memory` backed off on all holdout tasks (too little repeated
  exact-structure evidence), while `hybrid_memory` could select on 152/160 tasks.
- Shadow mode remains logging-only and does not establish counterfactual quality.

## Known remaining risks / gaps

1. Model version metadata is not exposed by the gateway yet: attempts record
   `modelVersion: 'unknown'` explicitly.
2. No production verifier is wired: `verification_completed` events are supported
   and validated, but the gateway only emits transport/usability observations.
3. Selection bias and evaluation gates (Phase 5) are not built; no memory-driven
   selection exists.
4. JSONL fallback is for single-writer performance; SQLite is the production default.
5. `node:sqlite` requires Node >= 22.5; on older runtimes the factory degrades to JSONL.

## Next smallest steps

1. Replace the synthetic benchmark world with real observed episodes (from gateway
   memory) and rerun the same gates before any canary.
2. Wire a deterministic production verifier into the gateway path so real attempts
   produce `verification_completed` evidence, not only transport/usability.
3. Expose real model-version metadata in provider profiles so candidate identities
   stop using the explicit `unknown` placeholder.
4. Add retention pruning on a periodic schedule (currently startup + explicit calls)
   and a PostgreSQL memory adapter when multiple gateway instances are deployed.
5. If a canary is ever started: controlled low-risk randomized traffic with
   propensity logging, rollback verification, and an explicit canary acceptance
   decision before any adaptive selection.
