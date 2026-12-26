# A3M Router V4 Engineering Report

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
| `27be3dd` | Deterministic gateway contract verifier (`verification_completed` evidence), provider model-version metadata, deletion/retention hardening, propensity field |
| `c60bf85` | Streamed response assembly for deterministic verification (streamed JSON / tool calls / truncation) |
| `aa7fb5c` | Walk-forward evaluation over real durable memory episodes (selection bias explicit, unobserved != failure) |
| `358b1da` | Import V4 architecture direction docs from PR #67 branch (docs only; PR #67 not merged) |
| `3b96e22` | Export V4 memory foundation from package entry point + sync README status/eval commands |
| `17fb297` | Complete stream assembly return paths; add streamed JSON / truncation / tool-call verification tests |
| `47bb7cb` | docs: Phase 0-2 report |
| `3f09f4b` | docs: Phase 3 retrieval/evidence |
| `33fe943` | docs: Phase 4 memory challenger |
| `93bcd78` | docs: Phase 5 offline evaluation/gates/rollback |
| `952ca95` | docs: deterministic verifier, model versions, retention |
| `1b499b5` | docs: streamed deterministic verification |
| `4d95e87` | docs: walk-forward evaluation over durable memory |
| `208f488` | docs: note imported V4 architecture docs |
| `7509ea2` | docs: record streamed verification tests and fix |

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
npx vitest run tests/ test/  -> Test Files 41 passed (41); Tests 636 passed (636)
npm run eval:memory          -> exit 1: synthetic gate verdict 'fail' (hybrid_memory 0.6875 vs global_baseline 0.8100); report written to eval/results/memory_latest.json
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
| legacy | 0.6200 [0.6040, 0.6360] | 0.0266 | 0 |
| global_baseline | 0.8100 [0.7882, 0.8318] | 0.0417 | 0 |
| structured_memory | 0.6287 [0.6154, 0.6421] | 0.0253 | 160.0 |
| hybrid_memory | 0.6875 [0.6246, 0.7504] | 0.0279 | 44.2 |
| oracle (reference) | 0.8112 [0.7888, 0.8337] | 0.0414 | 0 |

Gate verdict: **`fail`** (`lift_over_global_baseline` = -0.1225 < 0.0).
All other criteria pass (holdout size 160, success rate 0.6875 >= 0.5, lift over legacy
+0.0675 >= 0.05, cost ratio 1.0523 <= 1.25, oracle gap 0.1238 <= 0.35).

Honest interpretation:
- This is a **synthetic** world, not evidence about real models.
- The memory challenger beats the legacy router on average, but a single global model
  wins in this world's quality distribution; so the gate correctly refuses activation.
- `structured_memory` backed off on all holdout tasks (too little repeated
  exact-structure evidence); `hybrid_memory` backed off on 44.2/160 tasks on average and
  its 95% CI is wide (0.6246-0.7504) because whether training evidence clears the
  strict Beta lower bounds varies by repeat seed.
- Shadow mode remains logging-only and does not establish counterfactual quality.

## Gateway verification, model versions and retention hardening (commit `27be3dd`)

- **Deterministic gateway verifier** (`src/evaluation/gatewayVerifiers.ts`): runs after a
  usable non-streaming response and emits `verification_completed` +
  `AttemptRecord.verification` when a deterministic contract applies:
  - `finish_reason` in `length`/`max_tokens` → failure (truncated), score 0.2;
  - `tool_calls` must name an offered tool and carry valid JSON arguments → success/failure;
  - JSON-looking content or `response_format` `json_object`/`json_schema` must parse as JSON.
  - Plain free-form text with a normal finish yields **no** verification evidence (never
    a fake “verified success”). Evidence stores contract ids only, never response text.
  - **Streaming**: `streamFromProvider` assembles streamed text, terminal `finish_reason` and
    tool calls (OpenAI-style deltas, Anthropic `tool_use`/`input_json_delta`, full-body
    fallback) strictly for verification, and `streamProviderResponse` runs the same checks.
    Truncated streams (`finish_reason=length`) and invalid JSON/tool-call payloads become
    verification failures; plain streamed text stays unverified; nothing is persisted.
    Covered by `test/gatewayHttpMemory.test.ts`: streamed JSON verification, streamed
    truncation failure and streamed tool-call delta verification.
  - Verifier identity: `gateway-contract-verifier@1`, kind `schema`, reliability prior 0.9,
    evidence status `validated`.
- **Model-version metadata**: `ProviderDefinition.modelVersions?: Record<string, string>`
  flows into `ModelMapping.modelVersion`, `ModelProfile.modelVersion` and the canonical
  candidate identity (`provider/model@version`). When not configured, the explicit
  `unknown` placeholder is used (no invented version, no cross-version reputation transfer).
- **Deletion / retention**: `deleteRequest` now also deletes linked ledger events in
  SQLite and JSONL stores; retention pruning runs on an `unref`’d timer
  (`A3M_MEMORY_PRUNE_INTERVAL_MS`, default 1 hour, `0` disables) in addition to startup;
  `JsonlFileLedger` re-reads before append (cross-process `eventId` idempotency) and fsyncs.
- **Propensity logging field**: optional `propensity` (0–1) on `RequestRecord` and
  `LearningEvent` (validated, forwarded to `request_created`) for future controlled
  randomized traffic. Not used by legacy selection.
- **Shared cross-process file lock**: `src/utils/fileLock.ts` used by both JSONL stores.
- **Tests**: `test/gatewayVerifiers.test.ts` (8 tests), plus additions in
  `test/gatewayHttpMemory.test.ts` (non-streaming and streamed JSON verification,
  streamed and non-streamed truncation, model version identity), `test/gatewayMemory.test.ts`,
  `test/episodeStore.test.ts` (propensity, request deletion, init-time pruning).

## Walk-forward evaluation over real durable memory (commit `aa7fb5c`)

- `evaluateObservedMemoryEpisodes` in `src/benchmark/memoryBenchmark.ts`:
  chronological train/holdout split of durable episodes with a locked holdout hash.
  Memory policies are evaluated using only training episodes; the holdout is never
  used to build memory.
- **Selection bias is explicit**: if a policy selects a candidate different from
  the recorded candidate, the outcome is unknown and is reported as
  `unobservedSelections` — never counted as a failure. If the policy backs off to
  legacy, the recorded outcome is inherited. `counterfactualAvailable` is always
  `false`.
- `npm run eval:memory -- --memory-dir <dir>` (or `A3M_MEMORY_EVAL_DIR`) runs
  this mode against a durable memory directory and writes
  `eval/results/memory_observed_latest.json`; the default remains the synthetic
  controlled comparison.
- Verified with `test/observedMemoryEval.test.ts` (4 tests): chronological split,
  stable holdout hash, observed/unobserved accounting, unverified tasks excluded
  from the verified rate, deterministic order independence, SQLite round-trip.

## Public API exports

`src/index.ts` now exports the V4 memory foundation: canonical candidate identity,
versioned learning events and validation, episode records/stores, durable memory
factory/`GatewayMemory`, task signatures, progressive retrieval/evidence aggregation,
the memory challenger and capability projection, deterministic gateway verifiers, and the
synthetic/observed evaluation helpers + rollout gates. Verified by
`test/v4PublicApi.test.ts` (including a record -> verify -> retrieve -> evidence ->
challenger round trip through the package entry point).

## Known remaining risks / gaps

1. Real-world verification is still limited: deterministic contracts (JSON/tool-call
   structure/truncation) are verified (non-streaming and streaming); free-form
   correctness needs an independent verifier (not yet wired).
2. Model version metadata is supported via `provider.modelVersions` but none of the default
   provider registrations configure it yet, so records still show `unknown` unless set.
3. The offline benchmark world is synthetic; it is not evidence about real model quality.
   The synthetic gate currently fails (`lift_over_global_baseline`).
4. Selection bias in production remains unmeasured until a controlled randomized canary with
   propensity logging is run; no canary exists.
5. JSONL fallback is for single-writer performance; SQLite is the production default.
   No PostgreSQL adapter yet for multiple gateway instances.
6. `node:sqlite` requires Node >= 22.5; on older runtimes the factory degrades to JSONL.
7. PR #67 remains unmerged; the implementation branch is pushed but the local `gh` token
   cannot open the draft PR.

## Next smallest steps

1. Run the memory benchmark against real gateway episodes (now that production
   requests record attempts and deterministic verification) and re-evaluate the gates.
2. Add an independent (non-model-only) verifier for free-form answers, and stream
   response verification by assembling the final streamed text.
3. Configure `modelVersions` in provider registrations (or derive it from provider
   model ids) so identities leave the `unknown` placeholder.
4. Add a PostgreSQL memory adapter for multiple gateway instances; keep SQLite for single
   node.
5. Only after offline gates pass on real evidence: a controlled low-risk canary with
   propensity logging, rollback verification and an explicit acceptance decision.
