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
- **Memory-driven challenger (Phase 4) IS implemented** (`src/learning/memoryChallenger.ts`)
  and can be evaluated in shadow mode (`A3M_DECISION_ENGINE=memory`, sink via
  `A3M_CHALLENGER_LOG`). **Offline evaluation gates (Phase 5) are NOT implemented.**

## Verified test commands and results

Run on 2026-12-21 in `~/a3m-router`:

```
npm run build                 -> BUILD_EXIT=0
npx vitest run tests/ test/  -> Test Files 37 passed (37); Tests 601 passed (601)
npx vitest run                -> fails only in pre-existing wall-clock benchmark test-council/3-performance-tests.test.ts
                                  ('CostTracker record' 3.1ms vs <1ms under load); no cost/test-council files changed by this branch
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

1. Phase 5: offline benchmark harness comparing legacy vs global-model baseline vs
   structured-memory challenger vs hybrid-memory challenger on locked holdouts with
   repeated runs and independently verified outcomes; account for selection bias
   (only selected candidates produce outcomes; use all-candidate offline evaluation
   and propensity logging for any randomized traffic).
2. Wire a deterministic production verifier into the gateway path so real attempts
   produce `verification_completed` evidence, not only transport/usability.
3. Expose real model-version metadata in provider profiles so candidate identities
   stop using the explicit `unknown` placeholder.
4. Add retention pruning on a periodic schedule (currently startup + explicit calls)
   and a PostgreSQL memory adapter when multiple gateway instances are deployed.
