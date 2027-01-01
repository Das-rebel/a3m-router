# A3M Router V4 Implementation Audit (Phase 0)

Date: 2026-12-21
Branch: `implementation/router-memory-phase-0-1` (based on `main`, architecture direction in PR #67 / branch `architecture/router-memory-direction`)
Repository: `Das-rebel/a3m-router`
Baseline commit: `4fca54b` (`chore(release): 2.18.0; Ships A3M Router V3 decision/harness/evaluation layers`)

This audit describes **what the runtime actually does**, verified by reading the source
and running the build/tests, not by trusting the documentation.

Architecture references:
- `docs/ROUTER_MEMORY_ARCHITECTURE.md` (on `origin/architecture/router-memory-direction`)
- `docs/IMPLEMENTATION_PLAN_V4.md` (on `origin/architecture/router-memory-direction`)
- `docs/decisions/ADR-001-experience-driven-router.md` (on `origin/architecture/router-memory-direction`)

---

## 1. Current production architecture

### 1.1 Request path (HTTP gateway)

Entry points registered in `src/server/proxyServer.ts` (`createProxyServer`, lines 1154–1155):

```
POST /v1/chat/completions -> handleChatCompletions   (src/server/handlers/chatHandler.ts:71)
POST /v1/completions      -> handleCompletions      (src/server/handlers/completionsHandler.ts:41)
```

For both handlers:

1. **Body read / validation** (`readBodyLimited`, `validateChatRequest` / `validateCompletionRequest`).
2. **Model resolution / routing**
   - `resolveModel(model, promptForRouting)` (`src/server/modelMapper.ts:64`) calls
     `routeQuery(query)` (`src/server/modelMapper.ts:72`).
   - `routeQuery` (`src/routing/advancedRouter.ts:1298`) is a wrapper around the
     heuristic `routeQueryLegacy` (`src/routing/advancedRouter.ts:974`). It always returns the
     legacy `RouteDecision`. When `A3M_DECISION_ENGINE=shadow`, it additionally records the
     adaptive policy recommendation (`recordShadow`, `src/decision/shadowRecorder.ts`).
   - `decisionEngineMode()` (`src/routing/shadowDecision.ts`) accepts `legacy|shadow|canary|adaptive`
     and fails safe to `legacy` for anything unknown. **Default is `legacy`.**
   - The adaptive policy is **never** allowed to change the returned decision: the wrapper
     returns `routeQueryLegacy(...)` untouched.
3. **Fallback chain**
   - Non-streaming: `callWithFallback` (`src/server/proxyServer.ts:1051`) -> `buildFallbackChain`
     (`src/server/proxyServer.ts:1005`).
   - Streaming: `streamProviderResponse` (`src/server/proxyServer.ts:828`) -> `buildFallbackChainFromSeed`
     (`src/server/proxyServer.ts:1034`).
   - Chain = router primary intent, then the router's fallback order (`routeQuery(prompt)` at
     `proxyServer.ts:1017`), then the remaining credentialed providers, filtered by
     `ProviderHealthManager` circuit state.
4. **Execution and retries**
   - `callProvider` (`src/server/proxyServer.ts:160`) performs the upstream provider call.
   - Per-provider retry uses `ProviderRetryHandler.executeWithRetry`: only transient
     failures are retried, with bounded backoff that honours `Retry-After`, under ONE overall
     deadline for the whole chain (`FallbackExecOptions.deadlineMs`).
   - Health is recorded against the provider/model pair that **actually served the attempt**
     (`ProviderHealthManager`), and the chain falls through on permanent failure.
   - The actual serving provider is reported in response metadata, the request log and the
     console log.
5. **Response**: non-streaming JSON or SSE stream; SSE terminal errors go through
   `sseErrorPayload` / `writeSseError` (`proxyServer.ts:522`, `proxyServer.ts:541`).

### 1.2 Where verification happens

**Verification is not in the production request path.** The V3 verification/evaluation modules
(`src/evaluation/verifierRegistry.ts`, `outcomeEvaluator.ts`, `bootstrap.ts`, `calibration.ts`,
`marginalContribution.ts`, `pairwisePreference.ts`, `src/harness/*`) exist and are tested, but no
production handler calls them. The gateway records transport/health results only.

### 1.3 Where learning happens

The learning subsystem exists and is tested:

- `src/learning/eventLedger.ts` — append-only `LearningEvent` ledger (`InMemoryLedger`,
  `JsonlFileLedger`), privacy guard `assertPrivacySafe`, export/import/migration.
- `src/learning/posteriorUpdater.ts` — `applyLearningEvent` and `candidateKey`.
- `src/learning/replayEngine.ts` — deterministic `replay`.
- `src/learning/feedbackAttribution.ts` — maps user feedback to a candidate.
- `src/decision/posteriorStore.ts` — Beta quality posteriors + Gamma transport posteriors,
  per `candidate@version::niche` key.
- `src/ecology/ecologicalMemory.ts` + `pheromoneField.ts` — ecological signal.

**However, the production request path does not emit `LearningEvent`s and does not read or update
`PosteriorStore`.** A source-wide search for `LearningEvent` construction / `append` outside
`src/learning/` finds no production caller. The loop is therefore offline-only today: nothing in a
live HTTP request creates a durable request event, attempt event or posterior update.

### 1.4 What is recorded in production today

| Signal | Where | Durable? |
|---|---|---|
| Request log (`requestLogs`) | `src/server/state.ts`, `proxyServer.ts` | in-process ring buffer |
| Cost tracking (`costTracker`) | `src/server/state.ts` | in-process |
| Provider health / circuit state | `src/routing/providerHealth.ts` | in-process (persisted health file where configured) |
| Console request/provider logs | `proxyServer.ts` | stdout only |
| Shadow recommendations | `A3M_DECISION_ENGINE=shadow` + `A3M_SHADOW_LOG` -> `JsonlShadowSink` (`src/decision/shadowRecorder.ts`) | optional JSONL |
| Learning ledger events | `src/learning/eventLedger.ts` | only when explicitly driven offline |
| Verification results | none in production | — |

### 1.5 Candidate identity (before this change)

`candidateIdentity(provider, model, modelVersion) = provider/model@modelVersion` existed in
`src/decision/posteriorStore.ts`, while other modules formatted the same string inline
(`src/learning/feedbackAttribution.ts`, `src/ecology/pheromoneField.ts`). Shadow candidates used
`c.id` (the legacy `provider/model` or model key) with `modelVersion: 'unknown'`, so the shadow
selector and the posterior updater could name the same candidate differently. This is fixed in
Phase 1 (see §5).

---

## 2. Existing components worth preserving (classification)

| Component | Location | Classification | Reason |
|---|---|---|---|
| Legacy heuristic router (`routeQueryLegacy`, `MODEL_PROFILES`, complexity/feature extraction) | `src/routing/advancedRouter.ts` | **preserve** | Production default; evaluation gate not passed. |
| Gateway fallback chain, retry handler, health manager, streaming | `src/server/proxyServer.ts`, `src/routing/providerHealth.ts` | **preserve** | Production request path; verified architecture (health keyed to actual serving provider/model, one chain deadline). |
| `PosteriorStore` (Beta quality, Gamma transport/latency/cost) | `src/decision/posteriorStore.ts` | **adapt** | Core of memory-driven routing; identity now canonical; needs durable backing in Phase 2. |
| Learning ledger + replay + updater | `src/learning/*` | **adapt** | Correct direction; schema/versioning/lifecycle/verification provenance added in Phase 1; not yet wired to production events. |
| `FeedbackAttributor` | `src/learning/feedbackAttribution.ts` | **adapt** | Uses canonical identity now; feedback path remains offline. |
| `verifierRegistry` | `src/evaluation/verifierRegistry.ts` | **adapt** | Verifier identity/kind/reliability model exists but is not in production path; Phase 1 event schema references its `VerifierKind`. |
| Shadow decision recording (`A3M_DECISION_ENGINE=shadow`) | `src/routing/shadowDecision.ts`, `src/decision/shadowRecorder.ts` | **preserve** | Validates integration/decision logging only; explicitly not counterfactual quality evidence. |
| Monte Carlo engine, Thompson sampler, VOI, utility estimator, budget controller | `src/decision/*` | **preserve (experimental)** | Not in production selection. Must stay behind gates (mandate item 10). |
| Ecological memory / pheromone field / niche thresholds | `src/ecology/*` | **preserve (experimental)** | Uses canonical identity for keys; not in production selection. |
| Task context derivation | `src/intelligence/taskContext.ts` | **adapt** | Basis for multidimensional task signature (Phase 3). |
| Evaluation/benchmark suite (`eval/`, `src/evaluation/*`, `src/benchmark/*`) | `eval/`, `src/evaluation/`, `src/benchmark/` | **preserve** | Offline comparison machinery; needs memory-challenger baselines (Phase 5). |
| Harness (planner/task loop/tools/checkpoints) | `src/harness/*` | **preserve (experimental)** | Not wired into gateway; verifier->harness adapter already exists (`verifierRegistry`). |
| `src/memory/*` (agentic memory, hybrid memory, reasoning bank) | `src/memory/*` | **deprecate for routing memory** | Separate agent-memory concept; not the router's durable episodic memory. Do not confuse with the V4 memory layer. |
| Legacy top-level test script `test.js` | `test.js` | **preserve** | Run by CI `legacy-tests`. |

---

## 3. Defects and integration gaps

Ordered by severity for the V4 mission.

1. **No production lifecycle instrumentation.** No request/attempt events are written for real
   gateway requests and no posterior is updated from them. The durable memory is not yet
   authoritative because nothing writes to it in production.
   - *Evidence*: no construction of `LearningEvent` or `PosteriorStore` mutation in
     `src/server/**` or `src/routing/advancedRouter.ts`.
   - *Phase*: 2 (durable episodic memory + event wiring).

2. **No verification in the production path.** HTTP success is the only outcome signal. A
   response may be empty, truncated or wrong and still count as `success` in `requestLogs`.
   - *Phase*: 2/4 (usability and verification alongside transport).

3. **CI did not run the `test/` suite.** `.github/workflows/ci.yml` ran
   `npx vitest run tests/` only. The V3 learning/decision/persistence/shadow suites
   (`test/*.test.ts`) were never executed in CI.
   - *Fixed in Phase 1* (added `npx vitest run test/` step, contract test asserts both).

4. **Duplicated candidate identity formatting.** `provider/model@modelVersion` was constructed
   inline in multiple modules, and shadow selection used the legacy id while the updater used the
   versioned id.
   - *Fixed in Phase 1* (`src/identity/candidateIdentity.ts` is the single implementation;
     posteriorStore re-exports it; feedback attribution, ecology keys and shadow decision use it).

5. **Event schema was not versioned and validation was shallow.** `LearningEvent` had no
   per-event schema version; `validateLearningEvent` only checked presence of six fields and that
   `taskNiche` was an object. Missing/extra/malformed lifecycle, identity, enum and provenance
   fields were accepted.
   - *Fixed in Phase 1* (see §5).

6. **Request and attempt were not separated at the contract level.** The event type list already
   contained request and attempt types, but nothing enforced that request-scoped events have no
   `attemptId` and attempt-scoped events have one.
   - *Fixed in Phase 1* (scope classification + validation).

7. **Verifier identity/reliability/provenance were missing from the event contract.**
   `LearningEvent` had `verifierId`/`verifierVersion`/`verifierScore` only; no `verifierKind`,
   `verifierReliability`, `evidenceType`, `evidenceStatus`, `evidenceProvenance`,
   `evidenceReferences`, `parentAttemptId`.
   - *Fixed in Phase 1*.

8. **Unknown transport outcome was counted as failure.** `applyLearningEvent` used
   `const success = transportOutcome === 'success'`, so `transportOutcome: 'unknown'` incremented
   the failure beta. That violates mandate constraint 4.
   - *Fixed in Phase 1* (`unknown` -> `not_learnable`, detail `unknown_transport_outcome`).

9. **Stale/superseded/contested evidence was not distinguished** and could move a posterior.
   - *Fixed in Phase 1* (withheld from posterior updates, retained in ledger).

10. **Verifier reliability was not weighted.** `verifierScore` was applied at full weight
    regardless of who judged.
    - *Fixed in Phase 1* (`verifierReliability` in [0,1] drives `updateQualityScore` weight;
    absent = 1 for historical compatibility; 0 -> not learnable).

11. **JSONL ledger is not multi-process safe.** `JsonlFileLedger` caches seen ids at first read
    and appends one line per write. Two processes appending concurrently can both accept the
    same eventId and interleave lines.
    - *Phase 2*: compare storage options and implement durable multi-process storage behind the
      `LedgerStore` interface before production wiring.

12. **No durable storage backend beyond JSONL.** The architecture requires PostgreSQL for
    multi-instance deployments; `package.json` has no DB dependency today.
    - *Phase 2*.

13. **Shadow is the only adaptive path and it is in-memory per process.** `shadowPosterior` in
    `src/routing/shadowDecision.ts` is process-wide and never updated from real outcomes.
    - *Phase 2/4*.

14. **`modelVersion` is not known by the gateway.** Legacy profiles only carry `provider` +
    model key; shadow records `modelVersion: 'unknown'` explicitly.
    - *Phase 2/4*: add real version metadata to model profiles/providers.

15. **No production verifier is registered/wired.** `verifierRegistry` exists but no HTTP path
    invokes it.
    - *Phase 2/4*.

16. **`test-council` has both `.test.ts` and a compiled `.test.js`**; the default vitest glob
    picks up both. Not a correctness bug, but it inflates the run and may drift.
    - *Documented; not changed in Phase 1 (out of scope).*

17. **Two pre-existing type diagnostics in `advancedRouter.ts` under the non-build tsconfig**
    (diagnostics mapping). `npm run build` (`tsc -p tsconfig.build.json`) passes. Not touched in
    Phase 1.

---

## 4. Event lifecycle map

### 4.1 Event types in the ledger contract (`src/learning/eventLedger.ts`)

| Event type | Scope | Producer today | Missing in production |
|---|---|---|---|
| `request_created` | request | none | needs wiring at handler entry (requestId, canonical candidate set, policy/router versions, privacy-safe task signature) |
| `routing_decision` | request | none | needs wiring after `resolveModel`/`routeQuery` (decision provenance, selected candidate) |
| `fallback_selected` | request | none | needs wiring in fallback chain |
| `attempt_started` | attempt | none | needs wiring around `callProvider` (attemptId, parentAttemptId on retry/fallback) |
| `attempt_finished` | attempt | none | needs transport outcome, latency, actual cost, failure classification |
| `response_received` | attempt | none | needs usability classification (usable/empty/malformed/tool_call) |
| `stream_completed` / `stream_aborted` | attempt | none | needs streaming terminal state |
| `verification_completed` | attempt | none | needs verifier identity/version/kind/reliability, score, evidence status/provenance |
| `feedback_received` | request | none | needs feedback ingestion (explicit, not raw content) |
| `learning_applied` | request | replay/updater only (`replay` returns statuses) | needs production append |

### 4.2 Lifecycle rules enforced in Phase 1

- Request-scoped event types: `request_created`, `routing_decision`, `fallback_selected`,
  `feedback_received`, `learning_applied`.
  - Must **not** carry `attemptId`.
- Attempt-scoped event types: `attempt_started`, `attempt_finished`, `response_received`,
  `stream_completed`, `stream_aborted`, `verification_completed`.
  - v1 events must carry `attemptId`; `requestId` is the parent logical request.
  - Retries/fallbacks are separate attempt events referencing `parentAttemptId`, not extra
    fields on one attempt.
- `eventSchemaVersion`:
  - absent or `learning-event-v0` = legacy event: structurally validated, v1 lifecycle rules
    not imposed retroactively, replayable.
  - `learning-event-v1` = current schema: identity + lifecycle + provenance rules enforced.
  - any other value = rejected (never partially read).

---

## 5. Test coverage gaps and Phase 1 changes

### 5.1 Baseline (before Phase 1)

Commands and results at `4fca54b`:

```
npm run build                      -> exit 0
npx vitest run                     -> 34 test files, 714 passed, 2 skipped
npx vitest run tests/             -> 18 files (CI ran this only)
npx vitest run test/              -> 10 files (NOT run in CI)
```

Gaps:
- **CI did not execute `test/`** (V3 learning, posterior lifecycle, shadow decision, persistence,
  harness, evaluation, decision suite).
- No tests for canonical identity (there was no canonical module).
- No tests for event schema validation/versioning, lifecycle separation, verifier
  reliability/provenance, unknown-transport treatment, stale/superseded evidence handling, or
  migration of legacy unversioned events.
- `test-council/3-performance-tests.test.ts` contains wall-clock benchmarks (e.g.
  `CostTracker.record` avg < 1ms, `routeBatch` scaling) that intermittently fail on a loaded
  machine. These are pre-existing timing tests, unrelated to this work, and CI does not run
  `test-council/`. When `npx vitest run` fails, check whether the failure is in
  `test-council/3-performance-tests.test.ts`.

### 5.2 Added in Phase 1

- `tests/identity/candidateIdentity.test.ts` — canonical identity contract, parsing,
  validation, version isolation, re-export identity, backward-compatible ecology keys.
- `test/routerMemoryFoundation.test.ts` — event schema versioning/validation, request/attempt
  lifecycle separation, idempotent ingestion, future-version rejection, legacy compatibility,
  verifier reliability weighting and provenance, withheld evidence statuses, unknown transport
  non-failure, deterministic/order-independent replay and replay idempotence.
- `.github/workflows/ci.yml` — `vitest-tests` job now runs `npx vitest run tests/` **and**
  `npx vitest run test/`.
- `tests/ci/ciContract.test.ts` — asserts CI runs both trees.

---

## 6. Phase 1 implementation summary (this branch)

| Item (mandate) | Implementation | File(s) |
|---|---|---|
| 1. One canonical identity function incl. provider, model, version | `candidateIdentity(provider, model, modelVersion)` with validation; canonical form `provider/model@modelVersion`; schema tag `candidate-identity-v1` | `src/identity/candidateIdentity.ts` |
| 2. Single identity contract across selector, updater, replay, events | posteriorStore re-exports the canonical function (no second implementation); feedback attribution, ecology keys and shadow decision use it; event validation enforces identity shape | `src/decision/posteriorStore.ts`, `src/learning/feedbackAttribution.ts`, `src/ecology/pheromoneField.ts`, `src/routing/shadowDecision.ts`, `src/routing/advancedRouter.ts`, `src/learning/eventLedger.ts` |
| 3. Schema validation and versioning for memory events | per-event `eventSchemaVersion` (`learning-event-v0` legacy / `learning-event-v1`), full validation (required fields, enums, ranges, identity, timestamps, taskNiche weights), future versions rejected | `src/learning/eventLedger.ts` |
| 4. Idempotent event ingestion | ledger dedupes by `eventId`, `append` validates and throws `InvalidLearningEventError` on invalid events, `importLedger` counts imported/duplicates/skipped with reasons; replay dedupes | `src/learning/eventLedger.ts`, `src/learning/replayEngine.ts` |
| 5. Request/attempt lifecycle separation | `eventScope`, `isRequestScopedEvent`, `isAttemptScopedEvent`; request events cannot carry `attemptId`; v1 attempt events require `attemptId`; `parentAttemptId` for retry/fallback | `src/learning/eventLedger.ts` |
| 6. Explicit verifier identity, reliability, evidence provenance | `verifierKind`, `verifierReliability` (0–1, applied as posterior weight), `verifierReliabilityReason`, `evidenceType`, `evidenceStatus`, `evidenceProvenance`, `evidenceReferences`; verifier identity `@version` recorded as `evidenceSource` | `src/learning/eventLedger.ts`, `src/learning/posteriorUpdater.ts` |
| 7. Unknown / unverified / failed / stale / superseded evidence | `unknown` transport is not learnable (never counted as failure); unverified is not learnable; failed verification with a score is learnable negative evidence; stale/superseded/contested are withheld from posteriors but retained in the ledger | `src/learning/posteriorUpdater.ts`, `src/learning/eventLedger.ts` |
| 8. CI coverage for both `tests/` and `test/` | added `npx vitest run test/` step to the `vitest-tests` job and a CI contract test | `.github/workflows/ci.yml`, `tests/ci/ciContract.test.ts` |
| Migration / compatibility | legacy unversioned events without `attemptId` remain valid and replayable; `migrateLearningEvent` labels legacy as v0 without rewriting evidence; future schema versions rejected | `src/learning/eventLedger.ts`, `test/routerMemoryFoundation.test.ts` |

Production behaviour remains unchanged: `A3M_DECISION_ENGINE` defaults to `legacy` and the
wrapper returns the legacy decision untouched.

---

## 7. Proposed implementation sequence (next steps)

1. **Phase 2a — durable storage decision & interface hardening.** Compare JSONL vs
   SQLite (sqlite3/better-sqlite3) vs PostgreSQL given the dependency footprint; document
   trade-offs; implement crash-safe, concurrency-safe ledger + request/attempt record store
   behind the existing interface; retention/deletion policy; safe degradation.
2. **Phase 2b — production lifecycle wiring.** Emit `request_created`, `routing_decision`,
   `attempt_started`, `attempt_finished`, `response_received`/`stream_*` from the gateway
   without changing selection; preserve `legacy` default; add end-to-end test with a fake
   provider. Add usability classification separate from transport success.
3. **Phase 2c — verification and provenance wiring.** Register at least one deterministic
   verifier in the gateway path (opt-in), emit `verification_completed` with verifier identity,
   kind, reliability and evidence provenance. Never treat model judge as sole authority.
4. **Phase 3 — retrieval and evidence aggregation.** Multidimensional task signature;
   exact-match first, then lexical, then fuzzy; diversity-aware dedup; scoped evidence with
   provenance/uncertainty; stale/superseded handling from ledger statuses.
5. **Phase 4 — memory-driven challenger.** Selector alongside legacy policy, still default
   off; separate estimates for verified quality, transport reliability, usability, cost,
   latency; decision explanations recorded.
6. **Phase 5 — offline evaluation & gates.** Compare legacy vs global model vs
   structured-memory vs hybrid-memory challengers on locked holdouts with repeated runs and
   verified outcomes; selection-bias accounting; propensity logging for any randomized traffic.
   Only then consider canary/adaptive.

**Smallest next step:** implement Phase 2a storage trade-off doc + durable store tests, then
wire `request_created` / `attempt_started` / `attempt_finished` emission behind the existing
ledger interface in the gateway without touching selection.

---

## 8. Completion report (Phase 0/1)

- **Starting commit:** `4fca54b` (`chore(release): 2.18.0; Ships A3M Router V3
  decision/harness/evaluation layers`)
- **Ending commit:** see final engineering report after commit (this file is committed on
  `implementation/router-memory-phase-0-1`).
- **Files changed:**
  - Added `src/identity/candidateIdentity.ts`
  - Added `tests/identity/candidateIdentity.test.ts`
  - Added `test/routerMemoryFoundation.test.ts`
  - Added `docs/IMPLEMENTATION_AUDIT_V4.md`
  - Modified `src/learning/eventLedger.ts` (schema versioning, validation, lifecycle,
    provenance, idempotent ingestion)
  - Modified `src/learning/posteriorUpdater.ts` (verifier reliability weight, withheld
    evidence, unknown transport non-failure)
  - Modified `src/decision/posteriorStore.ts` (canonical identity re-export, single implementation)
  - Modified `src/learning/feedbackAttribution.ts` (canonical identity)
  - Modified `src/ecology/pheromoneField.ts` (canonical identity, same historical key format)
  - Modified `src/routing/shadowDecision.ts` + `src/routing/advancedRouter.ts` (canonical
    candidate identity in shadow selection, legacy id converted through the same function)
  - Modified `.github/workflows/ci.yml` (run both `tests/` and `test/`)
  - Modified `tests/ci/ciContract.test.ts` (assert both test trees)
  - Modified `test/shadowDecision.test.ts` (canonical legacyCandidateId assertion)
- **Tests run (exact commands and results):** see the final run in the engineering report
  (re-run after all edits).

---

## Addendum: status refresh (2026-12-31)

This audit was written on 2026-12-21 against `implementation/router-memory-phase-0-1`. Several of
its findings are now outdated. This addendum records what changed, so the audit is not read as
a current description of the runtime.

### Outdated findings

- **"No live lifecycle learning path / no learning projection."** Outdated. `GatewayMemory` now
  builds and incrementally updates a `LearningProjection`
  (`src/learning/learningProjection.ts`) from the durable ledger, and can rebuild it from scratch
  on startup. Opt out with `A3M_MEMORY_PROJECTION`.
- **"`routeQuery` is a wrapper around `routeQueryLegacy`."** Outdated in structure. `routeQuery`
  now evaluates the decision-policy registry and selects through it. `routeQueryLegacy` is the
  exported legacy implementation that the `legacy_heuristic` policy wraps. `legacy_heuristic`
  remains the only production-influencing policy; every other policy is shadow-only.
- **"Shadow mode has no complete learning loop."** Partly outdated. Authenticated workload
  evidence now flows into the durable posterior through
  `src/learning/authenticatedOutcomeLearning.ts`, and shadow decisions are recorded by
  `src/routing/decisionPolicyShadow.ts`.

### Findings that remain open

- **Runtime decision input was impoverished.** Fixed on 2026-12-31: `buildDecisionInput()` now
  uses the authoritative legacy eligibility gate (`computeLegacyEligibility`), and carries the
  task signature plus the customer memory (durable episodes and the derived query-neighbour
  index). The token estimates, session affinity and cache state are still not supplied.
- **Four loosely coordinated systems** (registry, legacy Monte Carlo shadow path, legacy
  memory-challenger shadow path, durable projection) are still separate implementations.
- **Storage ownership.** `GatewayMemory` (durable infrastructure) and `WorkloadEvidenceLedger`
  (JSONL-oriented) remain two stores with different concurrency, retention and replay
  behaviour.
- **Pricing reproducibility.** The routing decision input still does not carry a price-source
  snapshot, verified-at timestamp, currency/units or manifest hash.
- **Benchmark split protocol.** Now implemented (`src/benchmark/groupedHoldoutSplit.ts`) and wired
  into the decision-policy tournament, but no evaluation has yet been run under it, so no
  published result rests on the new protocol.

### Findings that were defects and are now fixed

| Finding | Fix | Reference |
|---|---|---|
| Schema validity could update task-quality posteriors | Typed evidence types; non-quality evidence cannot move the quality posterior | ADR-013, `src/learning/eventLedger.ts` |
| One trajectory could produce several quality observations | Trajectory-level grouping in the learning bridge | ADR-013, `src/learning/authenticatedOutcomeLearning.ts` |
| Verifier reliability was hardcoded to 1 on an authenticated receipt | Reliability is now a separate, scoped, configurable attribute | ADR-013 |
| Transport reliability was penalised twice in the utility function | Transport enters exactly once, via the delivery probability | `src/decision/utilityEstimator.ts` |
| The legacy pheromone field decayed the successful provider twice | Decay is applied once per event to every trail | `src/routing/ecosystemRouter.ts` |
| Verifier commands ran with the operator's full authority | Sandbox interface, container backend, fail-closed `sandboxed` profile | ADR-014, `src/evaluation/verifierSandbox.ts` |
| No identity level for multi-model workflows | `taskRunId` / `strategyRunId` / `decisionId` with strategy-level attribution | ADR-013, `src/learning/executionIdentity.ts` |
