# Changelog

## [Unreleased]

### Added (typed evidence, trajectory-level learning, execution identity, verifier sandbox)

- **ADR-015 — typed evidence and trajectory-level learning.**
  - `src/learning/eventLedger.ts`: `EVIDENCE_TYPES` gains `'schema'` and
    `'tool_execution'`; new `NON_QUALITY_EVIDENCE_TYPES` and
    `isQualityBearingEvidenceType()`. Transport, usability, schema and
    tool-execution evidence can no longer update the task-quality posterior.
  - `src/learning/posteriorUpdater.ts`: the `verification_completed` branch
    refuses non-quality evidence types.
  - `src/evaluation/gatewayVerifiers.ts`: contract verifiers tag their
    verification with `evidenceType: 'schema'`, so response-contract validity
    is never read as task completion.
  - `src/learning/durableMemory.ts`: the persisted evidence type comes from the
    verification when present.
  - `src/learning/authenticatedOutcomeLearning.ts`: authenticated workload
    evidence is grouped by trajectory (`taskId` + `trajectoryId`) and produces
    exactly ONE quality observation per verified trajectory; trajectories that
    mix candidates or contradict themselves are rejected.
  - `AuthenticatedOutcomeLearningOptions.verifierReliability`: measurement
    reliability is now separate from receipt authenticity and is configurable
    (default 1 for the deterministic coding contract).
  - `src/learning/executionIdentity.ts`: `taskRunId` / `strategyRunId` /
    `decisionId` identity, `summarizeStrategyRun()` and `strategyAttribution()`.
    A multi-model strategy is credited per candidate trajectory, never to the
    final verifier alone, and a provider call is never counted as a completed
    task.
  - `src/learning/eventLedger.ts`: `LearningEvent` gains `taskRunId`,
    `strategyRunId` and `decisionId`.
  - `src/benchmark/groupedHoldoutSplit.ts`: grouped and chronological holdout
    splits that never separate a source/family/trajectory group and, in
    chronological mode, take the holdout as the newest time suffix. Wired into
    the decision-policy tournament (`splitMode: 'grouped' | 'chronological_grouped'`).
- **ADR-014 — isolated and reproducible verifier execution.**
  - `src/evaluation/verifierSandbox.ts`: the `VerifierSandboxBackend` interface
    and a docker/podman container backend (no network, read-only root
    filesystem, non-root user, memory/cpu/pids limits, tmpfs HOME).
  - The `sandboxed` profile FAILS CLOSED when no container backend is
    available; it never falls back to unsandboxed execution.
  - `src/evaluation/verifierPolicy.ts`: the manifest declares its `isolation`
    profile and sandbox limits, and the profile is bound into the locked policy
    digest so a locked policy cannot be silently downgraded.
  - `src/evaluation/verifierReceipt.ts` and `src/evaluation/codingVerifier.ts`:
    the receipt records the isolation profile, backend, image, image digest and
    resource limits.
  - `A3M_VERIFIER_REQUIRE_SANDBOX=1` forces the sandboxed profile regardless of
    the manifest.
- `src/routing/advancedRouter.ts`: `computeLegacyEligibility()` is now a pure,
  exported function shared by the production router and the decision-policy
  registry, so the registry receives the SAME eligible set the production
  router uses. `buildDecisionInput()` marks candidates with that authoritative
  availability and now carries the task signature, the durable episodes and the
  derived query-neighbour index.
- `src/decision/utilityEstimator.ts`: transport reliability is charged exactly
  once, as the delivery probability `quality * transport`. The risk term is now
  the task's risk severity (`riskSeverityForClass()`), not `1 - transport`.
- `src/routing/ecosystemRouter.ts`: `PheromoneField.record()` no longer decays
  the successful provider twice.
- Tests: `tests/benchmark/groupedHoldoutSplit.test.ts`,
  `tests/learning/executionIdentity.test.ts`,
  `tests/evaluation/verifierSandbox.test.ts`,
  `tests/decision/transportAndDecayAudit.test.ts`, plus trajectory-grouping
  regression tests in `tests/learning/authenticatedOutcomeLearning.test.ts` and
  runtime-input tests in `tests/routing/routeQueryPolicyIntegration.test.ts`.

### Added (pinned price snapshots, durable decision receipts, attempt economics)

- `src/routing/priceSnapshot.ts`: a deterministic, hashable snapshot of the prices in force for
  a decision — per-model input/output/cache prices, the price source, the verification timestamp
  when known, the currency, and a SHA-256 content hash. Attached to every decision as
  `DecisionInput.priceSnapshot`. An unknown price is recorded as unknown, never as zero, and a
  cost computed against an unknown price is `null`.
- `src/routing/decisionReceipt.ts`: a durable, outcome-linkable decision receipt per decision
  (`decisionId`, candidate, task key, task fingerprint, price-snapshot id). `linkDecisionOutcomes()`
  links receipts to verified outcomes by the caller's correlation key AND the candidate; a
  receipt whose key never receives an outcome stays pending rather than being closed or failed.
  In-memory and JSONL sinks.
- `src/learning/episodeStore.ts` and `src/learning/durableMemory.ts`: `AttemptEconomics` —
  observed session id, previous model, model-switch flag, prompt/completion/reasoning tokens,
  cache read/write/miss tokens, cold-cache rebuild flag, and the price snapshot id and source
  that priced the attempt. Unknown values are null, never zero.
- `src/routing/advancedRouter.ts`: `ModelProfile` now carries the price source, the price
  verification timestamp and the per-1K cache read/write prices.
- The verifier policy's `isolation` profile is now **mandatory**: `createVerifierPolicyManifest`
  throws when it is missing, `a3m-router workload policy lock` refuses to lock a manifest without
  an explicit `--trust-profile trusted_local|sandboxed`, and the profile is bound into the locked
  digest. There is no implicit default (ADR-014).
- The container sandbox backend is verified end-to-end against real Docker (exit-code
  propagation, image-digest resolution); the integration test skips when no backend is present.

### Documentation
- New decision records `ADR-015` (typed evidence and trajectory-level learning)
  and `ADR-014` (isolated and reproducible verifier execution), added to the
  decision graph index.
- `ADR-005` reconciled with ADR-011's quality-constrained lexicographic
  objective; `ADR-006` updated for npm Trusted Publishing (OIDC);
  `ADR-009` amended for typed evidence and one quality update per trajectory;
  `ADR-011` updated for registry status, runtime-input limitations, holdout
  protocol and benchmark-snapshot reporting; `ADR-012` updated to make clear
  that topology proposals are not orchestration.
- `docs/IMPLEMENTATION_AUDIT_V4.md`: dated status refresh recording which
  findings are outdated, which remain open, and which have been fixed.

### Added (decision-policy shadow recorder and scoreboard)
- `src/routing/decisionPolicyShadow.ts`:
  - `recordDecisionPolicyShadow()` evaluates the shadow-only policy named by
    `A3M_DECISION_POLICY` side by side with the production (legacy) choice and
    records `agreement`, topology, reason codes, evidence ids and estimated
    probability/cost. No prompt/completion text is stored.
  - `InMemoryDecisionPolicyShadowSink` (default) and `JsonlDecisionPolicyShadowSink`
    (via `A3M_POLICY_SHADOW_LOG`); `setDecisionPolicyShadowSink()` /
    `resetDecisionPolicyShadowSinkForTests()`.
  - `summarizeDecisionPolicyShadow()`: per-policy decisions, agreements,
    agreement rate, candidate counts, topology counts, reason-code counts.
  - Wired into `routeQuery()` (shadow policy never changes the returned decision);
    `legacy_heuristic` is not recorded as a shadow, and a throwing policy is
    swallowed and logged once.
- `tests/routing/decisionPolicyShadow.test.ts` (12 tests).

### Added (decision-policy tournament, ADR-011/ADR-012)
- `src/benchmark/decisionPolicyTournament.ts`: `runDecisionPolicyTournament()` compares
  any set of `DecisionPolicy` implementations on the same candidate pool and the same
  locked holdout.
  - Training tasks are the only evidence policies see (success estimates, neighbour tasks,
    episodes, best fixed model); holdout outcomes never leak into selections.
  - unverified (`null`) outcomes are excluded from the denominator; missing cost is null;
    a throwing policy is counted in `errorTrials` without affecting the others.
  - Reports per policy: verified successes/failures/rate, total and per-success cost,
    selection counts, distinct/effective number of models, and paired 95% bootstrap
    `liftVsBestFixed` / `liftVsLegacy` with task counts.
  - Exported from `src/index.ts`; 12 tests in
    `tests/benchmark/decisionPolicyTournament.test.ts`.

### Added (coding-agent stage controller and success-estimate bridge, ADR-011/ADR-012)
- `DecisionPolicy` `stage_controller` (shadow-only): routes by coding-agent stage —
  `plan`/`repair` choose the highest estimated verified-success probability,
  `act`/`unknown` minimise full-workflow cost per estimated verified completion,
  `observe` picks the cheapest request above a floor, `verify` prefers a candidate
  different from the previous session model (independent cross-model verification);
  proposes the execution topology per stage.
- `successEstimatesFromWorkloadEvidence(records, {receiptSecret, candidates?,
  taskFamily?, priorWeight?})` bridges authenticated workload evidence to
  `DecisionInput.successEstimates`: validates receipts, drops unverified/partial
  outcomes, rejects forged receipts, returns the conservative 90% lower bound per
  candidate (null for candidates with only a broad prior or no evidence).
- Registry now has 7 policies (`legacy_heuristic` is still the only non-shadow one).
- Tests: `tests/routing/decisionPolicy.test.ts` (stage controller cases),
  `tests/learning/taskSuccessEstimator.test.ts` (bridge cases); docs updated.

### Added (session and cache economics, ADR-011 P1)
- `src/routing/sessionEconomics.ts`: `estimateSessionEconomics()` estimates the full
  workflow cost of one candidate for one request: prompt tokens, completion + reasoning
  tokens, cached context at a configurable `cacheReadMultiplier` (default 1.0, no
  assumed discount), expected retries and repair attempts (each priced as one extra
  request), and the model-switch penalty (lost prompt cache -> cached context at full
  input price, reported once as `modelSwitchCostUsd`).
  - Unknown prices / token estimates return `costKnown: false` and `null` costs.
  - `costPerVerifiedCompletionUsd(economics, probability)` returns full-workflow cost
    per verified completion or `null`.
- `DecisionInput.costAssumptions` (`reasoningTokens`, `cacheReadMultiplier`,
  `expectedRetries`, `expectedRepairAttempts`) wired into the shadow-only `stage_aware`
  policy, which now ranks by full workflow cost per estimated verified completion.
- `tests/routing/sessionEconomics.test.ts` (14 tests); `docs/DECISION_POLICY_INTERFACE.md`
  updated.

### Added (evidence calibration on chronological holdouts, ADR-011)
- `src/learning/evidenceCalibration.ts`:
  - `calibrateEvidence(observations)` splits by time (earliest = calibration,
    latest = holdout), fits a linear confidence recalibration by minimising Brier
    score on the calibration period, builds an empirical retrieval-relevance table
    over similarity bins (weak matches get less than full weight), and reports
    Brier / log loss / ECE before and after calibration on the holdout.
  - `applyEvidenceCalibration(model, predicted, {similarity, ageMs})` returns the
    calibrated probability plus retrieval and freshness weights; unknown similarity
    yields retrieval weight 0.
  - `retrievalRelevanceWeight()` (0 at/below 0.1, 1 at/above 0.6, linear between)
    and `freshnessWeight()` (exponential half-life, default 30 days).
  - `tests/learning/evidenceCalibration.test.ts` (20 tests).

### Added (execution topology and stage-aware policy, ADR-012)
- `src/routing/executionTopology.ts`: `decideExecutionTopology()` returns a
  deterministic `ExecutionTopologyDecision` — `single`, `sequential_fallback` or
  `bounded_parallel_ensemble` — with `maxCalls`, the ordered candidate ids, reason
  codes and reasoning. Rules: single by default; sequential fallback when a fallback
  exists and the provider is degraded, risk is high, or the coding stage is
  `repair`/`verify`; bounded parallel ensemble only when >= 2 viable candidates,
  cap >= 2, expected ensemble benefit >= 0.6, and known call cost + budget afford
  >= 2 calls. Unknown budget/cost never authorizes an ensemble. `maxParallelCalls`
  is clamped to [1, 5].
- `DecisionOutput.executionTopology` is always present (computed by `finalize()` if
  the policy did not set one). `DecisionInput` gained `successEstimates`,
  `expectedEnsembleBenefit` and `maxParallelCalls`.
- New shadow-only `stage_aware` decision policy: filters by estimated verified-success
  probability, selects the lowest cost per estimated verified completion including
  the cached-context re-read cost on a model switch, and proposes the execution
  topology from stage/risk/budget.
- `tests/routing/executionTopology.test.ts` (18 tests) and stage-aware cases in
  `tests/routing/decisionPolicy.test.ts`; `docs/DECISION_POLICY_INTERFACE.md` updated.

### Added (policy registry is the routeQuery decision path; RouterEval-style neighbour challenger)
- `src/routing/advancedRouter.ts`: `routeQuery()` now goes through the pluggable
  `DecisionPolicyRegistry`. `legacy_heuristic` is the sole production policy (wrapping
  `routeQueryLegacy`); any non-legacy `A3M_DECISION_POLICY` is reported and ignored.
  `getDecisionPolicyRegistry()` / `setDecisionPolicyRegistry()` /
  `productionDecisionPolicyId()` are exported. The policy's raw `legacyDecision` is returned
  unchanged, so parity with the previous path is exact and diversity state updates once; a
  failing policy falls back to `routeQueryLegacy`.
- `src/learning/queryNeighbourChallenger.ts`: RouterEval-style query-neighbour challenger
  (ADR-012) — top-k similar historical tasks by privacy-safe signature terms, similarity-
  weighted verified-success rate, explicit support threshold and backoff. Registered as the
  shadow-only `query_neighbour` policy.
- `tests/routing/routeQueryPolicyIntegration.test.ts` (10 parity/integration tests) and
  `tests/learning/queryNeighbourChallenger.test.ts` (10 tests); decision policy tests updated
  (34).
- `docs/DECISION_POLICY_INTERFACE.md` updated.

### Added (direct task-success estimation with hierarchical shrinkage, ADR-011)
- `src/learning/taskSuccessEstimator.ts`:
  - `observationsFromWorkloadEvidence()` turns only receipt-authenticated workload evidence
    into success/failure observations (unverified/partial excluded).
  - `estimateTaskSuccess()` returns a Beta posterior point estimate and 90% bounds plus the
    evidence level: `exact` (candidate + task family, shrunk toward the family prior with
    `priorWeight` pseudo-counts, default 4), `candidate` (all families), `broad_prior`
    (family across other candidates, explicitly labelled and not customer-specific proof), or
    `unavailable` (null).
  - Exact candidate versions are separate keys, so `@unknown` never inherits a known
    version's evidence.
  - Dimensions stay separate: transport usability, cost and latency are not inputs and are
    never multiplied into the success probability.
- `estimateCandidateSuccess()` single-candidate helper.
- `docs/DECISION_POLICY_INTERFACE.md` documents the estimator; 13 tests in
  `tests/learning/taskSuccessEstimator.test.ts`.

### Changed (router/execution product alignment, ADR-012)
- Reaffirmed A3M as a self-hosted multi-model router and execution layer; customer-owned
  verified execution memory is the compounding intelligence layer, not a passive-only product.
- Recorded accepted upstream baseline contributions in RouterEval (#4) and MMR-Bench (#4),
  plus community resource listings, separately from leaderboard/performance claims.
- Corrected the historical 200-query tier-routing scorecard: 67.0% exact tier agreement
  (134/200), 96.0% within one tier (192/200), and 62.9% modeled savings. These are local
  routing-tier metrics, not answer accuracy or independent task success.
- Clarified that Browser Use/CrewAI/AutoGPT proposals were not merged upstream; A3M-owned
  adapters and fork-level prototypes remain distinct from official framework adoption.
- Clarified that the decision-policy registry is exported and test-covered but is not yet
  the central `routeQuery()` request path; candidate selection and execution topology remain
  separate integration seams.
- Added ADR-012, the ecosystem adoption ledger and updated product, architecture and benchmark
  strategy documentation. No production routing policy was activated.

### Added (durable posterior learning from authenticated outcomes, ADR-011)
- `src/learning/authenticatedOutcomeLearning.ts`:
  - `learningEventsFromWorkloadEvidence()` turns signed workload evidence records into
    deterministic `verification_completed` LearningEvents (validated receipts only,
    `unverified` skipped, verifier id/version from the receipt, no prompt/completion
    content).
  - `applyAuthenticatedOutcomeLearning()` applies them to a `LearningProjection`;
    deterministic and idempotent (re-applying reports duplicates and changes no posterior).
  - `exportLearningProjectionState()` / `restoreLearningProjectionState()` snapshot and
    restore posterior state.
- `PosteriorStore.importState()` added (validates schema version, deep-copies values);
  `PosteriorStore.exportState()` now returns copies so callers cannot mutate the store
  through a snapshot.
- `docs/DECISION_POLICY_INTERFACE.md` documents the bridge; 16 tests in
  `tests/learning/authenticatedOutcomeLearning.test.ts`.

### Added (pluggable evidence-first decision-policy interface, ADR-011)
- `src/routing/decisionPolicy.ts`: common `DecisionInput` / `DecisionOutput` /
  `DecisionPolicy` contracts, a shared eligibility gate (`evaluateDecisionEligibility`),
  a `DecisionPolicyRegistry`, and built-in policies:
  - `legacy_heuristic` (production default, non-shadow) wrapping `routeQueryLegacy`
    (now exported);
  - `memory_challenger` (shadow-only) wrapping `selectWithMemoryChallenger`;
  - `cheapest_eligible` and `random_eligible` (shadow-only stateless baselines).
- Shared gate enforces: explicit candidate pool, availability, required capabilities
  (unknown capability is ineligible), minimum context window, known-price cost estimate,
  per-request budget ceiling (unknown price never satisfies a budget).
- Every decision reports policy id/version/config hash, selected candidate, ranked
  candidates, reason codes, reasoning, estimated cost (null when unknown), evidence ids,
  shadow-only flag, fell-back-to-legacy flag, eligibility table and latency.
- The registry enforces the safety invariant: a policy can never select a candidate the
  shared gate marked ineligible (cleared with `eligibility_gate_rejected_selection`).
- `docs/DECISION_POLICY_INTERFACE.md` documents the contracts and how to add RouteLLM,
  RouterDC or a stage-aware policy.
- 22 tests in `tests/routing/decisionPolicy.test.ts`.

### Fixed (batch fail-closed reasoning wording)
- `src/routing/advancedRouter.ts`: the batch cost-ceiling fail-closed reasoning now says
  "known-price estimate", matching the tested wording (this was the only failing test on
  the branch head).

### Added / Changed (ADR-011 evidence-first routing architecture)
- Added `docs/decisions/ADR-011-evidence-first-routing-decision-model.md`: confirms that Jev is
  not an active A3M decision head (`jev-auto` remains a deprecated compatibility alias), and
  defines a pluggable evidence-first routing stack. No replacement decision model is promoted.
- The `auto` production route remains legacy-authoritative. Memory and Monte Carlo policies
  remain shadow-only pending independent, powered, matched-task evidence.
- Shadow and memory challengers now receive only candidates that passed the legacy selector's
  eligibility diagnostics; unsupported tool/streaming capability is no longer asserted.
- Provider price provenance is explicit: a default `{0,0}` placeholder is not treated as proof
  of free service. Unknown price receives no free-tier advantage and cannot satisfy an explicit
  batch cost ceiling. Built-in and user-configured prices remain estimates unless verified.
- `routeBatch` now supports an explicit shared candidate pool, intersects per-prompt eligibility
  for `same_model`, and fails closed when an explicit price ceiling has no eligible candidate
  with a configured price estimate.
- Added routing regression tests for shadow candidate-pool parity, unknown pricing, batch limits
  and same-model pool intersection. CI validation for the latest branch head is pending.
- Deprecated unverified quality-rating updates in `updateModelProfile()`; the compatibility helper retains latency EWMA only. Routing quality priors must come from audited workload evidence, not unauthenticated caller ratings.

### Added (benchmark attestation CLI and completed RouterArena tracks)
- `a3m-router benchmark report --file PATH [--json]` validates and aggregates official
  benchmark verifier attestations (one JSON per line), using
  `A3M_BENCHMARK_ATTESTATION_SECRET` from the environment only. Counts one outcome per
  candidate-task trajectory and exits 1 when any attestation is rejected.
- RouterArena selection-only runs completed for all three tracks (`sub_10`, `full`,
  `robustness`): 809 / 8400 / 420 predictions, top-model share 0.943 / 0.952 / 0.933,
  effective number of models 1.293 / 1.254 / 1.323. All three passed the official
  selection-only checks. Not an official score; the adapter is legacy-stateless only.
- `docs/BENCHMARK_STRATEGY_V1.md` §10.5 updated; `comparison-table.md` and the
  RouterArena selection report regenerated; 5 CLI tests in
  `tests/tools/benchmarkCli.test.ts`.

### Added (benchmark programme and official-verifier attestation)
- `src/evaluation/benchmarkAttestation.ts`: the signed attestation that a trusted
  benchmark controller (outside the agent/candidate container) emits for an official
  benchmark verifier result, plus validation and trajectory-level aggregation.
  - Binds benchmark name and release, official task id, candidate identity,
    `trajectoryId`, exact `attemptIds`, result commit/patch digest, official verifier
    id/version/verified property, official result, agent/verifier timestamps,
    request-level token and cost records, retries/fallback/model-switch info.
  - Rejects forged, incomplete, mismatched and modified attestations; rejects raw
    prompt/completion fields; counts one outcome per candidate-task trajectory;
    treats missing cost as `null` (never zero).
  - `requiredSharedTasksForNonInferiority()` provides a sample-size planning estimate
    (documented as an approximation, not a power guarantee).
- `src/benchmark/modelTournament.ts`: added the stateless `random_eligible` and
  `cheapest_eligible` baseline policies, `selectedSelectionCounts`,
  `comparisonVsRandomEligible` / `comparisonVsCheapestEligible`, and a
  `bootstrapSamples` option.
- `eval/run_llmrouterbench_eval.js`: `--split-seed` and `--bootstrap-samples` flags.
- `scripts/run_llmrouterbench_benchmark.mjs`: offline LLMRouterBench scorecard over every
  adequately covered slice, writing JSON + Markdown reports.
- `docs/BENCHMARK_STRATEGY_V1.md` section 10 records the actual executed benchmarks,
  commands, artifact SHA-256 hashes, real outcome tables and limitations.
- `.gitignore`: ignores `artifacts/` (local benchmark artifacts are never committed).
- 27 attestation tests in `tests/evaluation/benchmarkAttestation.test.ts`.

### Fixed (coding audit trust boundary and accounting, ADR-009 updated)
- **Verifier policy**: new `src/evaluation/verifierPolicy.ts` — a versioned
  `VerifierPolicyManifest` fixing the verifier id/version, the exact approved argv
  for build/test/acceptance/regression, the acceptance/regression suite identities
  and digests, required artifact paths and expected digests, environment
  constraints and a digest. The policy must be locked before use; the receipt
  embeds `policyDigest`.
- **Trusted runner**: `runCodingVerifier()` no longer accepts caller-supplied
  commands. It enforces `HEAD == resultSha`, `baseSha` ancestry and a clean
  working tree, runs the policy commands in an isolated temporary git worktree at
  `resultSha`, uses a restricted child environment (allowlist only — the HMAC
  secret and provider API keys are excluded), verifies suite/artifact digests and
  signs the receipt in the parent process. CLI `workload verify` takes `--policy`
  and no longer accepts `--build/--test/--acceptance/--regression`.
- **Receipt binding**: receipts now bind `trajectoryId` and the exact `attemptIds`.
- **CLI secret handling**: the verifier receipt secret is read only from
  `A3M_VERIFIER_RECEIPT_SECRET`; `--receipt-secret` was removed from every
  workload command.
- **Trajectory-level accounting**: the report groups request records into
  candidate-task trajectories (one successful trajectory = one completed task),
  sums trajectory costs across requests, ignores duplicate records, and excludes
  contradictory trajectories.
- **Explicit pre-registration** for the report: `createWorkloadReportPreregistration`
  with incumbent, primary challenger, registration timestamp and hash. Quality and
  cost are compared on the same matched task ids; other candidates are exploratory
  only; missing cost yields no positive recommendation; sample-size planning is
  reported as a floor, not a power guarantee.
- **Honest timing and telemetry**: agent completion time from
  `agentStartedAt`/`agentCompletedAt` only; cache misses / cold-cache rebuilds
  remain `null` until instrumented; caller-supplied `verifierConfidence` is
  rejected.
- **Coding-only pilot**: the report rejects the structured-tool contract and the
  unconditional contract filter was removed.
- New `workload policy lock|validate` CLI commands and new `workload report`
  subcommand.
- Dogfood runner requires `A3M_VERIFIER_RECEIPT_SECRET` and locks a policy for
  the run; the public fallback secret was removed.
- Tests: `tests/evaluation/verifierReceipt.test.ts` (44),
  `tests/benchmark/workloadReport.test.ts` (29),
  `tests/tools/workloadCli.test.ts` (22),
  `tests/python/test_litellm_evidence.py` (39).

### Added (AI coding model audit report)
- `src/benchmark/workloadReport.ts`: `buildWorkloadReport()` and
  `formatWorkloadReportMarkdown()` turn authenticated workload evidence into a
  reproducible report that answers: which model completed each task, which
  passed the acceptance and regression checks, cost per passing task, the cost
  drivers (retries, model switches, fallbacks, cache tokens/misses/rebuilds),
  the cheaper-model quality/time trade-off, and whether the evidence supports
  recommending a different model.
  - Records that fail validation or receipt authentication are excluded and
    listed.
  - Missing cost/cache data is reported as `null` (unavailable), never zero,
    and the report lists its own limitations.
  - Recommendations require a baseline incumbent (`baselineCandidateId`, CLI
    `--baseline`; defaults to the most-observed candidate), at least
    `minSharedTasks` (default 20) shared verified tasks, a paired 95% CI lower
    bound above zero, and a cost ratio at most `maxCostRatio` (default 1.25).
- New CLI: `a3m-router workload report --file PATH [--receipt-secret S]
  [--json] [--baseline ID] [--min-shared-tasks N] [--max-cost-ratio X]`.
- 16 new report tests (`tests/benchmark/workloadReport.test.ts`) and 4 new CLI
  tests (`tests/tools/workloadCli.test.ts`).

### Added (dogfood pilot runner)
- `a3m-router workload verify` runs the trusted coding verifier for one task/candidate,
  signs the receipt, derives the verification from the receipt's exit codes, writes
  `<out-dir>/receipts/<receiptId>.json`, and appends the evidence record to
  `<out-dir>/workload-evidence.jsonl`. Accepts commands as whitespace-separated argv or a
  JSON array and executes them without a shell.
- `examples/coding-pilot/run_dogfood.mjs` dogfoods the pilot against this repository: verifies
  HEAD against its parent with build (`npm run build`), test (`npx vitest run tests/`),
  acceptance (`node eval/check_golden_routes.js`) and regression (`npx vitest run test/`),
  then audits the ledger and prints the scorecard.
- 6 new CLI tests for `workload verify` (receipt + evidence written and audited, failed command
  records a failure outcome, missing options, malformed base SHA, malformed command argv,
  secret from environment).

### Added (optional LiteLLM evidence-layer integration, ADR-010)
- `python/a3m/litellm_evidence.py`: `A3MLiteLLMEvidenceLogger`, a passive LiteLLM
  callback that records execution evidence for A3M without replacing LiteLLM's
  routing or gateway.
  - Hooks: `log_success_event`, `log_failure_event`, `async_log_success_event`,
    `async_log_failure_event`; every hook is failure-isolated (errors counted in
    `logger.errors()`, never raised into LiteLLM).
  - Identity normalisation mirrors ADR-008 (`exact_version` / `configured_version` /
    `mutable_alias` / `unknown_version`).
  - Attempts link to one logical task via `metadata["a3m_task_id"]`; retries and
    fallbacks from `metadata["a3m_retries"]` / `metadata["a3m_fallback"]`.
  - A successful HTTP request is never task success: records stay `unverified` until
    `record_task_outcome` attaches an externally verified outcome derived from the
    contract's required criteria, preserving verifier id/version and
    `verifierConfidence`.
  - Raw prompts/completions are never read or stored; no network calls; atomic JSONL
    persistence; `recommend()` is disabled by default and cannot alter routing.
  - `export_evidence`, `delete_task`, `clear_evidence` for customer control.
- New CLI subcommands: `a3m-router workload audit --file PATH` (validate + replay)
  and `a3m-router workload import --file PATH --dir PATH` (import into
  `<dir>/workload-evidence.jsonl`).
- `examples/litellm/evidence_logger_example.py` and
  `docs/LITELLM_EVIDENCE_INTEGRATION.md` documenting deployment, configuration,
  failure isolation and rollback.
- 33 new tests: 26 Python tests (`tests/python/test_litellm_evidence.py`, including
  cross-language interoperability with the Node CLI) and 7 TS CLI tests
  (`tests/tools/workloadCli.test.ts`).

### Fixed (the rollout gate contradicted ADR-003)
- `lift_over_historical_model` was a **blocking** criterion and historical-baseline availability
  counted towards `insufficient_evidence`, while ADR-003 states the historical baseline is a
  reference, not a promotion target. It is now non-blocking (`blocking: false`), has no
  threshold, and cannot make a run insufficient. `minLiftOverHistoricalModel` is removed from the
  gate configuration.
- `lift_over_global_baseline` was decided by a **point estimate**. It is now decided by the lower
  bound of the seeded paired bootstrap interval: a positive point estimate whose interval crosses
  the threshold no longer passes, and missing confidence evidence yields `insufficient_evidence`.
- `memory_verified_success_rate` fell back to the backoff-inflated overall rate when the
  selected-only rate was unavailable. The fallback is gone: a policy that decides nothing cannot
  pass.
- The oracle gap compared the oracle's full-holdout rate against the memory policy's selected-only
  rate. Both sides are now measured on the same matched task set
  (`oracleGapOnMatchedTasks`), and the cost criterion uses same-task costs on both sides.
### Added (selection coverage and total policy impact)
- `uniqueSelectedTasks`, `uniqueSelectedTasksWithVerifiedOutcome` and `selectionCoverage`: distinct
  decided tasks and their coverage of the complete holdout. Repeated trials of one task cannot
  inflate task coverage.
- `gates.minSelectedTasks` (20) and `gates.minSelectedTaskCoverage` (0.5): structural floors for
  the size of a rollout decision, documented as design choices rather than measured thresholds.
  Falling below either yields `insufficient_evidence`.
- `comparisonVsLegacyFullWorkload`: the memory policy **including its fallbacks** against the
  legacy A3M selector over the same complete holdout, reported separately from the selected-only
  efficacy diagnostic. `lift_vs_legacy_a3m_full_workload` blocks when a legacy selector was
  supplied; a canary requires it to have been evaluated and to have passed.
- 12 new regression tests covering: a missing historical baseline not blocking, the historical
  baseline not failing a gate on its own, an interval crossing zero not passing, a lower bound
  above the threshold passing, a zero-selection policy not passing, a tiny selected subset not
  passing, repeated trials not inflating coverage, the full-workload legacy comparison, the
  matched-task oracle gap, and insufficient evidence for missing confidence or a small holdout.
### Measured (the gate is now stricter, and the pooled result does not replicate)
- Under the corrected gate the five-slice pool returns **fail** (lift +0.0184, interval
  [-0.0103, 0.0460]) rather than passing on the point estimate, and `emorynlp/test` returns
  **insufficient_evidence** (0 of 279 tasks decided).
- Sweeping all 26 pool compositions at two split seeds: 8 of 26 separate from zero at each seed
  (about 1.3 expected by chance), but only **2 of 26 replicate with the same sign across seeds**.
  Recombining the same five slices is not evidence; the next confirmation needs an independent
  workload and a pre-registered primary composition.
### Fixed (workload evaluation trust boundary, ADR-009 updated)
- The workload evaluator no longer accepts caller-supplied `taskOutcome` labels.
  `evaluateWorkload()` consumes evidence records only (`evidence: WorkloadEvidenceRecord[]`
  or a `WorkloadEvidenceLedger`) and validates each one against its contract before use.
  Invalid records are listed in `rejectedRecords` and cannot enter training episodes.
- **Verifier receipts**: a verifier identity string is not evidence that a verifier ran.
  New `src/evaluation/verifierReceipt.ts` and `src/evaluation/codingVerifier.ts`:
  `runCodingVerifier()` actually executes the declared build, test, acceptance and
  regression commands (argv, no shell), hashes named test artifacts (SHA-256), records
  repository base/result commit SHA and environment identity, and signs the receipt with
  HMAC-SHA256. `validateVerifierReceipt()` rejects forged, incomplete, mismatched and
  modified receipts.
- `WorkloadEvidenceRecord.receipt` is required for any verified outcome; the verification
  carries `receiptId` and `receiptDigest`. `replayWorkloadRecord()` and
  `auditWorkloadLedger()` now require the receipt secret and verify the receipt binding as
  well as the criteria-to-outcome derivation.
- Pre-registration: no default pre-registration. `createWorkloadPreregistration()` records a
  real timestamp and a SHA-256 hash of the payload; missing, epoch-dated or hash-mismatched
  pre-registration yields `insufficient_evidence`.
- Session-aware cost: records carry `cacheReadTokens`, `cacheWriteTokens`, `cacheMisses`,
  `coldCacheRebuilds`, `sessionId`, `modelChangedInSession`, `fallbackUsed`. A missing cost
  is never treated as zero (`costMeasurementComplete: false`, cost gate = `insufficient_evidence`);
  missing cache telemetry is reported as `null`.
- Coding-only pilot: the evaluator rejects records whose contract profile is not `coding`.
- Duplicate `(task, candidate)` records are ignored (`duplicateRecords`) so a task cannot
  inflate sample counts.
- Tests: `tests/evaluation/verifierReceipt.test.ts` (19 tests), updated
  `tests/learning/workloadLedger.test.ts` and `tests/benchmark/workloadEvaluation.test.ts`
  including the adversarial cases.

### Added (verified workload evaluation track, ADR-009)
- `src/evaluation/workloadContract.ts`: task outcome contract abstraction with two
  profiles — `coding` (build, tests, independent acceptance, no regression;
  verified property `build_and_tests_pass`) and `structured_tool` (tool selection,
  argument schema validity, tool execution, postconditions; verified property
  `tool_call_schema_and_postconditions`).
  - Outcomes are derived from criteria: any required criterion failed -> `failure`;
    all required passed -> `success`; otherwise `unverified` (missing is never a pass
    and never a failure).
  - Verifier identity and version are recorded and validated; a verification for a
    different contract id, verifier id/version or verified property is rejected.
  - An LLM judge is never ground truth by default (`allowLlmJudge: false`).
- `src/learning/workloadLedger.ts`: `WorkloadEvidenceLedger` with per-attempt records
  (provider, model, version + version source, transport, usability, task outcome,
  verification, cost, retries, latency, time-to-success). Raw prompt/completion fields
  are rejected by default; supports JSONL persistence, customer-controlled export and
  deletion, `replayWorkloadRecord` and `auditWorkloadLedger`.
- `src/benchmark/workloadEvaluation.ts`: `evaluateWorkload()` compares legacy A3M,
  best fixed model, memory challenger (selected-only), memory-plus-fallback and oracle
  on a locked seeded holdout with paired bootstrap intervals and pre-registered
  thresholds (`WorkloadPreregistration`). Unverified outcomes are excluded from the
  verified-success denominator; transport failures are never task failures.
  `activationAllowed` is always false and a canary requires the production comparator.
  `estimateWorkloadCost()` reports expected spend before any inference.
- 58 new tests across `tests/evaluation/workloadContract.test.ts`,
  `tests/learning/workloadLedger.test.ts` and
  `tests/benchmark/workloadEvaluation.test.ts`.
- `docs/WORKLOAD_EVALUATION.md` and `docs/decisions/ADR-009-verified-workload-evaluation.md`.

### Added (model-version provenance, ADR-008)
- `src/identity/modelVersionProvenance.ts`: resolves a candidate's model version and
  its provenance with four explicit classes — `exact_version` (provider metadata, an immutable
  dated model identifier, or a documented provider response), `configured_version`
  (`provider.modelVersions`), `mutable_alias`, and `unknown_version`.
  - Immutable dated identifiers (`...-YYYY-MM-DD`, `...-YYYYMMDD`, including provider-prefixed
    forms) are recognised as exact versions. A year alone, a `-latest`/`-preview` alias and a
    marketing name are never treated as a version.
  - Unknown stays unknown: a mutable alias keeps the explicit `unknown` placeholder in the
    identity and is labelled `mutable_alias`; no version is invented.
  - Different exact versions produce different candidate identities, so evidence for one exact
    version cannot contaminate another's capability estimate.
  - `ModelVersionSource`, `ModelVersionProvenance`, `ModelVersionInput`,
    `VersionProvenanceCounts` and helpers are exported from the package root.
- `modelVersionSource` is recorded on `LearningEvent` and `AttemptRecord`, is validated, and
  is optional for backwards compatibility (old records are classified on read by
  `classifyExistingModelVersion`).
- `modelMapper` and `advancedRouter` now derive `modelVersion` through the provenance
  resolver (configured version -> immutable identifier -> explicit unknown).
- New CLI diagnostic: `a3m-router memory inspect [--versions] [--dir PATH] [--json]` reports raw
  request/attempt counts and the provenance distribution. The `concrete-version fraction`
  counts only `exact_version + configured_version` and the CLI prints that definition.
- 22 unit/integration tests in `tests/identity/modelVersionProvenance.test.ts` plus 4 CLI tests
  in `tests/tools/memoryInspectCli.test.ts` covering version drift, unknown versions, alias
  changes, migration, candidate identity isolation, and invalid sources.

### Added (workload policy tournament CLI)

- `src/benchmark/workloadPolicyTournament.ts`: `runWorkloadPolicyTournament()`
  adapts workload evidence records into decision-policy tournament tasks
  (ADR-013 step 6, ADR-015): trajectories are grouped (one observation per
  completed trajectory), costs are summed across requests, unverified or
  partial trajectories are excluded, and challenger policies are compared
  against the fixed controls (legacy, cheapest_eligible, random_eligible) on
  a locked holdout split (`grouped` or `chronological_grouped`).
- New CLI: `a3m-router workload policy-tournament --file PATH [--json]
  [--holdout-fraction N] [--split-mode grouped|chronological_grouped]
  [--seed N] [--bootstrap-samples N]`. Records are validated against their
  verifier contracts first; records that fail validation are reported as
  issues (exit code 1). Unverified or partial trajectories are excluded from
  the tournament by design.
- Tests: `tests/benchmark/workloadPolicyTournament.test.ts`,
  `tests/tools/workloadCli.test.ts` (policy-tournament cases).

## [2.19.0] - 2026-12-27

### Added (LLMRouterBench multi-slice measurement programme)
- `scripts/llmrouterbench_outcome_table.mjs`: extract the run timestamp from each benchmark result
  filename, and accept a comma-separated `--dataset` list so one streaming pass over the release
  tarball can emit several slices.
- `buildLlmRouterBenchHistoricalBaseline()` in `src/benchmark/llmRouterBenchAdapter.ts`: builds a
  historical-model baseline from the run timestamps — for each task, the model that had already
  solved it in an earlier run than the slice's evaluation moment. Runs without a timestamp are
  never eligible. This is a time-ordered reference, not the oracle.
- `A3M_MEMORY_OBJECTIVE` (`src/learning/memoryChallenger.ts`): the challenger can now optimise
  `verified_success` (highest verified-quality lower bound) instead of only
  `cost_per_verified_success`. The default objective optimises spend, while the rollout gates
  measure success-rate lift; the two were misaligned.
- `docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md`: measured results across five slices.

### Fixed (a policy that never decided could pass the rollout gate)
- Backoff trials reuse another policy's choice, so a memory policy that always backed off
  inherited the fallback's score. On `emorynlp/test` this produced a `pass` verdict for a policy
  that made no selection at all.
- `TournamentPolicyMetrics` now reports `selectedTrials`, `selectedVerifiedSuccesses`,
  `selectedVerifiedFailures`, `selectedVerifiedSuccessRate`, `selectedTotalCostUsd` and
  `selectedCostPerVerifiedSuccessUsd`, excluding backoff trials.
- Policies are compared on the **same task subset** (`comparisonVsGlobalBaseline`,
  `comparisonVsHistoricalModel`), so a policy is never credited for tasks it declined to answer.
- The gate cannot pass a memory policy with no selection of its own.

### Fixed (near-duplicate collapsing merged distinct requests)
- The near-duplicate test was `sameFingerprint || (sameStructure && lexicalSimilarity >= 0.92)`.
  The second clause compares only coarse signature fields, so in a homogeneous corpus every task
  shared a structural key and distinct requests were collapsed into one representative: 118
  training episodes became 11. With 11 observations the challenger's quality estimate stopped
  discriminating (five different models ended up with an identical verified-quality lower bound),
  so the ranking fell through to the cost tie-break and the challenger became "pick the cheapest
  model that happened to succeed on the retrieved window".
- The fingerprint is the request identity. When both requests carry one, distinct requests are now
  distinct observations; the structural + lexical heuristic remains only as a fallback for legacy
  episodes without a fingerprint. Pinned by `test/retrieval.test.ts` stages 6c and 6d.
- Effect on the success objective (same-task lift over the training-best single model):
  `bbh/test` -0.2546 -> -0.0046, `gpqa/test` -0.1625 -> -0.0625.

### Added (heterogeneous pool support)
- `combineLlmRouterBenchSlices()` in `src/benchmark/llmRouterBenchAdapter.ts`: merges several
  slices into one heterogeneous pool, re-indexing tasks so indices cannot collide and preserving
  task signatures so evidence retrieval can still tell the slices apart.
- `RunLlmRouterBenchTournamentInput.combineSlices` wires it into the tournament.

### Added (uncertainty reporting)
- `bootstrapPairedCI()` in `src/evaluation/bootstrap.ts`: paired bootstrap for a difference of
  means. The pair is the resampling unit, so a shared task's difficulty cancels instead of adding
  variance.
- `PolicySubsetComparison.liftConfidence`: every reported lift now carries a seeded 95% interval
  (seed 1337, 2000 samples) alongside the point estimate, and the rollout gate prints it in the
  criterion note.

### Measured (the heterogeneous-pool lift is NOT statistically established, recorded as measured)
- Re-measured with intervals: the five-slice pool's lift of +0.0184 has a 95% CI of
  [-0.0103, 0.0460], which **crosses zero**. Only one of four pool compositions tried separates
  from zero (+0.0213, CI [0.0047, 0.0367]), and with four compositions tried that is roughly what
  multiple comparisons produce by chance.
- The earlier wording that called this "the first measured evidence that memory-driven routing
  beats static model selection" was too strong and is corrected in the results document and
  ADR-002. The honest statement is *suggestive, not established*.
- Reporting the interval is what surfaced this: a bare +0.0184 reads as a win.

### Measured (heterogeneous pool: a small lift, not yet established, recorded as measured)
- Combining slices into one pool makes the corpus heterogeneous, which is what production traffic
  looks like. On the five-slice pool (2199 tasks, 20 models) the memory challenger scores
  **0.6777 vs 0.6523** against the training-best single model — lift +0.0184 at 0.86x the cost per
  verified success — and selects 7 distinct candidates instead of the 1-2 it collapses to on a
  homogeneous slice. On four slices: +0.0213 at 0.78x.
- **The lift's confidence interval crosses zero** (see the uncertainty section above), so this is
  *suggestive, not established*. The earlier negative result was, to a large part, a property of
  measuring on homogeneous data.
- The gate still returns `fail` on `lift_over_historical_model`: that baseline is a time-restricted
  per-task oracle reaching ~1.0000 by construction, so it is a reference, not a target.

### Measured (negative result on homogeneous slices, recorded as measured)
- Across `aime/hybrid`, `bbh/test`, `emorynlp/test`, `gpqa/test` and `humaneval/test`, the memory
  challenger **never beats** a training-best single model. After the retrieval fix it reaches
  parity on two slices (`0.0000`, `0.0000`) and comes close on a third (`-0.0046`); on
  `gpqa/test` it trails by 0.0625 (95% CI [-0.1500, 0.0250]). No homogeneous slice shows a
  difference that separates from zero.
- Corpus headroom: routing by the best model per intent bucket (chosen on training only) beats the
  single global best model by at most +0.0151 and is *worse* on `gpqa/test`. Task-discriminative
  routing has almost no headroom on these corpora, so the remaining gap is largely a property of
  the data. Production routing stays legacy-authoritative and the challenger stays shadow-only.

## [2.19.0] - 2026-12-27

### Added (memory challenger quality bar is now operator-configurable)
- `parseChallengerConstraintOverrides()` in `src/learning/memoryChallenger.ts`: pure, validated
  parsing of challenger constraint overrides from the environment. Invalid values are ignored
  (never clamped) and reported, so a misconfiguration cannot silently apply a different policy
  than the operator asked for.
- Environment variables (documented in `docs/CONFIGURATION.md`):
  `A3M_MEMORY_MIN_VERIFIED_QUALITY` (quality bar, default `0.5`),
  `A3M_MEMORY_MIN_TRANSPORT_RELIABILITY`, `A3M_MEMORY_MIN_USABILITY_RATE`,
  `A3M_MEMORY_MIN_VERIFIED_VERDICTS`, `A3M_MEMORY_MAX_P95_LATENCY_MS`,
  `A3M_MEMORY_BUDGET_USD`, `A3M_MEMORY_MAX_AGE_MS`.
- `resolveChallengerConstraintsFromEnv()` in `src/routing/memoryChallengerShadow.ts`: memoised
  resolution used by the routing path so the hot path does not re-parse per request.
- `test/memoryChallengerConfig.test.ts` covers parsing, validation, boundaries, blank values and
  memoisation.

These constraints affect the **shadow recommendation only**; the legacy selection is unchanged.

### Fixed (CodeQL findings introduced by the benchmark PR)
- `src/benchmark/llmRouterBenchAdapter.ts`: the regex-based model-name sanitiser is replaced by an
  explicit character scanner, removing the super-linear matching surface on pathological inputs.
- `src/providers/providerConfig.ts`: the CLI health probe calls `execFileSync('which', [cmd])`
  without a shell instead of string-concatenated `execSync`.
- `src/server/proxyServer.ts`: unhandled-error responses no longer return raw internal error
  messages to clients; the detail is still logged server-side.

### Added (LLMRouterBench offline outcome-table adapter)
- `scripts/llmrouterbench_outcome_table.mjs` (`npm run bench:llmrouterbench:outcomes`): streams the
  LLMRouterBench release tarball and emits a privacy-safe outcome table (dataset, split, model,
  task index, score, cost, token counts) + task signatures.
Never writes or prints prompts,
  predictions, raw outputs, origin_query or ground_truth.
Full local release: 700 files, 548,059
  outcome rows, 27,203 tasks, 27 dataset/split groups, 40 models.
- `src/benchmark/llmRouterBenchAdapter.ts`: complete-coverage slice selection (incomplete models
  dropped, never imputed), explicit score semantics (1 = verified success, 0 = verified failure,
  partial/missing = unverified), slice summary (accuracy, cost per verified success, random
  expectation, best single model, oracle gap), `BenchmarkRun` envelope builder, and a bridge into
  `src/benchmark/modelTournament.ts`.
- `eval/run_llmrouterbench_eval.js` (`npm run eval:llmrouterbench`) plus
  `test/llmRouterBenchAdapter.test.ts` and `tests/tools/llmRouterBenchEvalCli.test.ts`.
- Measured `aime/hybrid` slice: 60 tasks × 38 complete models; random 0.4640, best single `gpt-5`
  0.8833, oracle 0.9667; tournament holdout 24 tasks: global baseline 0.8750, hybrid memory 0.8750
  (cost/verified success 0.00814 vs 0.00733), gate `insufficient_evidence`.
No benchmark improvement
  is claimed.
- `docs/LLMROUTERBENCH_ADAPTER.md` added.

### Fixed (benchmark licence/provenance metadata)
- `BenchmarkSourceManifest` now has separate `repositoryLicense` and `datasetLicense` fields
  (replacing the ambiguous `license`).
RouterArena records Apache-2.0 (repo) and CC-BY-4.0
  (dataset), with an original-source-terms caveat; LLMRouterBench records MIT (repo) and
  per-dataset terms.
- `BenchmarkRun` now has optional `selectorCommit` and `envelopeCommit` fields so the commit that
  produced routing decisions is distinct from the commit that generated the metadata envelope.
  The RouterArena run CLI records both.


### Added (RouterArena BenchmarkRun CLI)
- `scripts/routerarena_benchmark_run.mjs` (`npm run bench:routerarena:run-manifest`): reads a
  RouterArena manifest, validates it against the live A3M `MODEL_PROFILES`, and writes a
  validated `BenchmarkRun` JSON (embedded `BenchmarkSourceManifest` +
  `CandidatePoolManifest`). Exits non-zero on price drift or missing inputs.
- Generated envelopes for local `sub_10`, `full` and `robustness` runs under
  `~/RouterArena/a3m_submission/<split>/benchmark-run.json`; recorded dataset/pool hashes
  in `docs/ROUTERARENA_LOCAL_RUN.md`.
- Tests: `tests/tools/routerArenaBenchmarkRunCli.test.ts` (2 tests).


### Added (RouterArena -> shared benchmark envelope)
- `src/benchmark/routerArenaRun.ts`: `buildRouterArenaBenchmarkRun()` converts a validated
  RouterArena manifest into the shared reproducibility envelope (`BenchmarkSourceManifest`,
  `CandidatePoolManifest`, `BenchmarkRun`), extracting the RouterArena source commit from the
  pinned price-manifest URL, using canonical candidate identities and pinned prices, and
  recording A3M commit/policy/adapter versions, seed, repeats, runtime and verifier identity.
  Rejects price drift and missing reproducibility inputs.
- Exported from `src/index.ts`; tests in `test/routerArenaRun.test.ts` (4 tests).
- Updated `docs/BENCHMARK_INTEGRATION_AUDIT.md` checklist (local integration and output
  inspection marked done; inference stage still requires approval, with estimates).


### Added (benchmark contracts from BENCHMARK_STRATEGY_V1 §4.4)
- `src/benchmark/benchmarkContracts.ts`:
  - `BenchmarkSourceManifest`, `CandidatePoolManifest`, `BenchmarkRun` and
    `TaskOutcome` schemas (versioned) with validators, deterministic
    canonical-JSON SHA-256 hashing, and factory helpers.
  - Candidate pools enforce canonical candidate identities
    (`provider/model@version`), version consistency, uniqueness, availability
    and non-negative pinned prices with source/provenance.
  - `BenchmarkRun` captures A3M commit, policy/adapter versions, source
    manifest, candidate pool manifest, price manifest, seed, repeats, system
    prompt hash, harness, tool definitions, context limits, runtime and verifier
    identity.
  - `TaskOutcome` keeps `verified_success` / `verified_failure` / `unverified` /
    `unknown` distinct and rejects withheld (stale/superseded/contested)
    evidence on verified outcomes.
  - Common `RoutingPolicy` interface with `BestSingleModelPolicy`,
    `SeededRandomPolicy` and `chooseBestSingleModel` baseline helper.
  - Exported from `src/index.ts`; tests in `test/benchmarkContracts.test.ts`.
- Corrected RouterArena docs: `sub_10`/`full`/`robustness` prediction files were
  generated and validated locally (see `docs/ROUTERARENA_LOCAL_RUN.md`); no paid
  inference or official score exists.


### Fixed (CORS header consolidation + unsupported TUI claim)
- Removed every hardcoded `Access-Control-Allow-Origin: *` (and related
  Allow-Methods/Allow-Headers) from `src/server/proxyServer.ts`,
  `src/server/dashboard.ts` and all handlers (`chatHandler`, `completionsHandler`,
  `embeddingsHandler`, `healthHandler`, `modelsHandler`, `metricsHandler`). The
  router (`src/server/router.ts`) is now the single place that emits CORS
  headers according to `A3M_CORS_ORIGINS`.
- `src/tui/dashboard.ts` banner no longer shows an unsupported static savings
  percentage; it now reads "Evidence-Driven".
- `tests/security/gatewaySecurity.test.ts`: added dashboard-handler CORS tests
  (no wildcard on GET, no headers on OPTIONS).

### Fixed (CodeQL js/insufficient-password-hash in API key comparison)
- `src/server/auth.ts`: `constantTimeEqual` no longer hashes API keys with
  SHA-256. It compares UTF-8 buffers with `crypto.timingSafeEqual`; when lengths
  differ it performs one dummy comparison on the presented buffer (work depends
  only on the presented value's length) and returns `false`.


### Added (live learning projection from real gateway outcomes)
- `src/learning/learningProjection.ts`: derived, rebuildable `LearningProjection`
  (PosteriorStore + EcologicalMemory) that replays durable ledger events using the
  same deterministic `applyLearningEvent` as offline `replay()` and then applies
  each newly recorded event, so real transport/usability/verification outcomes
  update the learning models. Never used by production selection.
- `GatewayMemory` rebuilds the projection from the durable event log on startup
  and updates it on every newly stored event; exposes `getProjection()`,
  `projectionStats()` and `projectionState()`. Configurable via
  `A3M_MEMORY_PROJECTION` (default on; `0` disables).
- `src/index.ts` exports `LearningProjection` and `LearningProjectionStats`.
- `test/liveLearningProjection.test.ts`: verifies live updates equal offline
  `replay(events)`, restart rebuild from SQLite, idempotency/continuation,
  opt-out, and that transport failures train transport but never quality.


### Fixed (quality gates: full type check + lint)
- Full-project `tsc --noEmit -p tsconfig.json` is now clean (was 37 errors in CLI/TUI/setup-wizard/integrations/service files).
  - `src/cli/setupWizard.ts`: typed `API_KEY_ENV_MAP`, `PROVIDER_INFO`, `DetectedKey`, readline interface, config objects and sets.
  - `src/cli/tui.ts`: top-level returns wrapped in `main()`.
  - `src/tui/index.ts`: dynamic dashboard import no longer resolves `dist/` at type-check time.
  - `src/tui/dashboard.ts`: blessed cursor/border typings fixed.
  - `src/integrations/langchainAdapter.ts` + `src/providers/registry.d.ts`: typed `ProviderRegistry` facade for the JS registry.
  - `src/routing/advancedRouter.ts`: explicit `CandidateDiagnostic` predicate typing.
- Added `npm run typecheck` (`tsc --noEmit -p tsconfig.json`) and wired both `npm run typecheck` and `npm run lint` into the CI `build` job; `tests/ci/ciContract.test.ts` asserts both.
- Added ESLint flat config (`eslint.config.mjs`, ESLint 10 + typescript-eslint 8) and devDependencies; cleaned all 87 lint errors (unused variables/imports, unused expressions, `@ts-ignore`, declaration-merging in `.d.ts`, prefer-const).


### Fixed (security: cross-origin access)
- **CORS is now disabled by default.** Previously `A3M_CORS_ORIGINS` defaulted to `*`
  for loopback/dev binds, so any website could call a local gateway (and read replies) when
  no API key was configured. Now an explicit `A3M_CORS_ORIGINS` (allowlist or `*`) is
  required to enable cross-origin access.
- Cross-origin requests whose `Origin` is not allowed are rejected with HTTP 403
  (`origin_not_allowed`) *before* routing/provider spend, not merely stripped of CORS
  headers. Same-origin requests (`Origin` matching `Host`) and non-browser clients
  (no `Origin` header) are unaffected.
- `tests/security/gatewaySecurity.test.ts` CORS policy tests updated/expanded (default
  rejection, non-browser allowed, same-origin allowed, allowlist, explicit `*`, preflight).


### Added (PWE-1: corpus -> tournament bridge, and Pi timestamp fix)
- `src/benchmark/corpusTournament.ts` + `scripts/pi_corpus_to_tournament.mjs`:
  converts the privacy-safe Pi replay corpus into a `modelTournament` bundle (tasks,
  candidate fleet from observed models or an explicit catalog, locked-holdout plan).
  Never copies prompt/content fields; extra fields are dropped.
- Fixed numeric epoch-ms Pi timestamps: `pi_history_adapter.mjs`, `pi_replay_corpus.mjs`
  and the bridge now normalise numbers or ISO strings to ISO timestamps (previously
  `Date.parse(number)` fell back to `Date.now()`).
- Measured on the full local corpus: 7,556 records -> 315 reproducible tasks x 71
  observed candidates x 3 repeats = 67,095 planned runs (189 train / 126 holdout,
  holdout hash `9f8bd922...`); estimated cost null (no candidate pricing supplied).
- Tests: `test/corpusTournament.test.ts` (5), plus numeric-timestamp coverage in
  `tests/tools/piHistoryAdapter.test.ts` and `tests/tools/piReplayCorpus.test.ts`.


### Added (PWE-1 deliverable 7: incremental Pi -> A3M feedback loop)
- `scripts/pi_feedback_import.mjs` (`npm run pi:import`): watermark-based incremental import of
  Pi sessions into A3M durable memory via the privacy-safe adapter. Requires an explicit
  `--memory-dir` (or `A3M_MEMORY_DIR`); records one request/attempt + versioned events per
  assistant turn grouped by `workflowId`; skips unchanged sessions using
  `<memory-dir>/pi-feedback-watermark.json` (size + mtime); remains idempotent without the
  watermark or with `--force`; never stores prompts/responses/tool args/results/errors.
- `scripts/pi_history_adapter.mjs`: added `--watermark <file>` and `--force` flags plus
  `sessionsSkippedUnchanged` in its summary.
- `tests/tools/piFeedbackImport.test.ts`: explicit memory dir requirement, watermark skip,
  incremental modification import, `--force` idempotency, content-leak checks.


### Added (PWE-1 deliverables 5-6: all-candidate model tournament)
- `src/benchmark/modelTournament.ts` + `test/modelTournament.test.ts` (12 tests):
  - `planModelTournament`: matrix size, frozen holdout manifest/hash, candidate manifest, cost estimate
    (or explicit unknown pricing), never executes.
  - `runModelTournament`: executes every task x candidate x repeat through an injected executor (no
    provider calls in the module), builds training memory from training episodes only (one episode per
    task x repeat with attempts for every candidate), and evaluates historical model, global baseline,
    optional legacy A3M selector, structured-memory and hybrid-memory challengers, and an oracle reference.
  - Explicit outcome semantics: transport failure = observed failure; unverified transport success =
    unobserved, never failure.
  - `evaluateTournamentGates` with `pass` / `fail` / `insufficient_evidence`; `canaryAllowed` only on
    pass; `activationAllowed` always false; documented rollback plan.
  - Exported from `src/index.ts`; documented in `docs/PI_WORKLOAD_INVENTORY.md`.


### Fixed (V4 stabilisation & validation)
- Routing: replaced the polynomial multimodal-detection regex
  (`generate.*picture|generate.*image`) with the linear, behaviour-equivalent
  `isMultimodalPrompt()` helper, resolving the CodeQL
  `js/polynomial-redos` annotation on `src/routing/advancedRouter.ts`.
- CI: `test/multiProcessStore.test.ts` now allows only Node's known
  `ExperimentalWarning: SQLite is an experimental feature ...` (plus its
  `--trace-warnings` hint) in child-process stderr; any other stderr still
  fails. No `--no-warnings`; exit-code and persistence assertions preserved.
- Bounded streamed verification assembly (`MAX_GATEWAY_VERIFICATION_CHARS =
  1,000,000`): exceeding the cap never interrupts or alters the provider
  response and records an explicit `unverified` outcome
  (`gateway://contract/skipped:size_limit`).
- Transport retries inside one attempt are recorded (`retryCount` on
  `AttemptRecord` and `attempt_finished` events).
- A `request_created` event is recorded even when no provider is available.
- JSONL ledger re-reads before append (cross-process eventId idempotency),
  fsyncs writes and supports `deleteByRequestId`; shared lock in
  `src/utils/fileLock.ts`.

### Added (V4 diagnostics)
- `src/benchmark/memoryDiagnostics.ts`, `npm run eval:memory:diagnose` and
  `docs/MEMORY_EVALUATION_DIAGNOSTICS.md`: diagnosis of the memory evaluation
  gap on the locked holdout (family contributions, retrieval relevance, backoff
  reasons, signature coarseness, uncertainty calibration, gap decomposition).
  No thresholds or world parameters were tuned.
- Anthropic non-streaming `tool_use` extraction in the no-body fallback.


### Added (V4 Phase 5b: walk-forward evaluation over real durable memory)
- `evaluateObservedMemoryEpisodes` / `formatObservedMemoryReport` in
  `src/benchmark/memoryBenchmark.ts`: chronological train/holdout split of
  durable episodes with a locked holdout hash, evaluates structured/hybrid
  memory policies from training episodes only, and accounts for selection bias:
  a selection of a different candidate than recorded is reported as
  `unobservedSelections` (never counted as a failure), while a backoff to legacy
  inherits the recorded outcome. `counterfactualAvailable` is always false.
- `npm run eval:memory -- --memory-dir <dir>` (or `A3M_MEMORY_EVAL_DIR`) runs the
  real-memory mode and writes `eval/results/memory_observed_latest.json`; the
  default remains the synthetic controlled comparison.
- `test/observedMemoryEval.test.ts`: chronological split, holdout hash,
  observed/unobserved accounting, unverified tasks excluded from the verified
  rate, deterministic order independence, SQLite round-trip.

### Added (V4 Phase 2c: deterministic gateway verification + identity/retention hardening)
- `src/evaluation/gatewayVerifiers.ts`: deterministic contract verification
  for gateway responses — `finish_reason` length/max_tokens = truncated
  failure; tool calls must name an offered tool and carry valid JSON
  arguments; JSON-looking or `response_format` JSON must parse. Plain
  free-form text yields no verification evidence (never a fake verified
  success). Evidence stores only contract ids, never response text.
- `callWithFallback` now attaches verification to the attempt record and emits
  `verification_completed` when a deterministic contract applies.
- `ProviderDefinition.modelVersions` -> `ModelMapping.modelVersion` /
  `ModelProfile.modelVersion` -> canonical candidate identity
  `provider/model@version` (explicit `unknown` placeholder when absent).
- Deletion/retention: `deleteRequest` also removes linked ledger events (SQLite
  and JSONL); periodic unref'd retention pruning via
  `A3M_MEMORY_PRUNE_INTERVAL_MS` (default 1h); `JsonlFileLedger` re-reads
  before append (cross-process `eventId` idempotency) and fsyncs.
- Shared cross-process file lock at `src/utils/fileLock.ts`.
- Optional validated `propensity` field (0–1) on request records and events for
  future controlled randomized traffic logging (not used by legacy selection).
- Streamed responses are assembled (OpenAI deltas, Anthropic tool_use/input_json_delta,
  full-body fallback) strictly for verification, so streamed JSON, tool calls and
  truncation are verified too; nothing is persisted.
- Tests for gateway verifiers, JSON verification events (non-streaming + streaming),
  truncation, model version identity, deletion, propensity and init-time pruning.

### Added (A3M Router V4, Phase 5: offline evaluation and rollout gates)
- `src/benchmark/memoryBenchmark.ts`: deterministic synthetic benchmark world
  (tasks pass through the real `TaskSignature`), independent latent
  verification outcomes with transport/usability/verification separated, a
  locked holdout with a stable SHA-256 hash, repeated runs, and comparison of
  `legacy` (real `routeQuery`), `global_baseline`, `structured_memory`,
  `hybrid_memory` and `oracle` (reference only).
- Separate metrics: verified success rate, mean verified score, transport
  success rate, usability rate, mean cost, cost per verified success, oracle
  gap, backoff count and selection counts (selection-bias visibility).
- Explicit rollout gates (`DEFAULT_ROLLOUT_GATES`, `evaluateRolloutGates`)
  with `pass` / `fail` / `insufficient_evidence` verdicts. Passing only sets
  `canaryAllowed`; `activationAllowed` is always `false`.
- `npm run eval:memory` (`eval/run_memory_eval.js`) writes the full suite to
  `eval/results/memory_latest.json` and exits non-zero unless gates pass.
- `docs/MEMORY_EVALUATION_GATES.md`: metrics, thresholds, honesty rules and
  rollback plan.
- `test/memoryBenchmark.test.ts`: 11 tests covering world determinism, locked
  holdout, latent outcome separation, policy evaluation, repeat stability,
  gate verdicts and report formatting.

### Added (A3M Router V4, Phase 4: memory-driven routing challenger)
- `src/learning/memoryChallenger.ts`: pure, deterministic memory-driven
  challenger (`selectWithMemoryChallenger`) implementing the request flow:
  hard eligibility/safety constraints (availability, tools, context window,
  high-risk contradictions, budget, known-cost requirement), task signature,
  retrieval + evidence aggregation, separate estimates for verified quality,
  transport reliability, usability, cost and latency (Beta(1,1)-prior means with
  approximate 90% lower/upper bounds), and selection by lowest expected cost per
  independently verified successful task. No single aggregate utility score.
- `buildCapabilityProjection`: derived, rebuildable capability projection from
  durable episodes, with provenance.
- `src/routing/memoryChallengerShadow.ts` + `A3M_DECISION_ENGINE=memory`:
  logs the challenger recommendation while `routeQuery` still returns the
  legacy decision untouched. `A3M_CHALLENGER_LOG` selects a JSONL sink.
- `test/memoryChallenger.test.ts` and `test/memoryChallengerShadow.test.ts`:
  16 tests for eligibility, selection objective, dimensional separation,
  version isolation, unknown cost, capability projection and shadow mode.

### Added (A3M Router V4, Phase 3: evidence and retrieval)
- `src/learning/retrieval.ts`: progressive retrieval over durable episodes:
  1) structured exact match on task fingerprint, then on structural task
  fields; 2) lexical/full-text similarity over derived signature terms;
  3) fuzzy character-trigram similarity; 4) semantic retrieval explicitly
  `not_implemented` (reported, never faked); 5) temporal/current-state
  filtering (`maxAgeMs`); 6) diversity-aware episode selection that collapses
  near-duplicate episodes so they never count as independent evidence;
  7) scoped evidence aggregation per canonical candidate (version isolated)
  with separate transport, usability, verified-quality, cost and latency
  dimensions — no single aggregate utility score; 8) contradiction,
  staleness and supersession handling (`stale`/`superseded`/`contested`
  withheld from current estimates but retained with provenance).
- `TaskSignature` now carries deterministic `intent` and `language` buckets
  (privacy-safe derivations, no prompt text).
- `test/retrieval.test.ts`: 16 tests covering each retrieval stage,
  deduplication, version isolation, dimensional separation, contradictions,
  staleness/supersession and end-to-end `evidenceForTask`.

### Added (A3M Router V4, Phase 2: durable episodic memory + lifecycle instrumentation)
- `docs/DURABLE_MEMORY_STORAGE.md`: comparison of JSONL, SQLite and PostgreSQL
  and the chosen design.
- `src/learning/episodeStore.ts`: authoritative RequestRecord / AttemptRecord
  contracts with validation (canonical identity consistency, enum/range checks,
  privacy rejection), `InMemoryEpisodeStore`, lock-protected `JsonlEpisodeStore`
  and the `EpisodeStore` interface.
- `src/learning/durableMemory.ts`: `SqliteMemoryStore` (built-in `node:sqlite`,
  WAL, PRIMARY KEY idempotency, transactions) as the durable default,
  `JsonlMemoryStore` fallback, `createMemoryStore` factory, env config, and the
  `GatewayMemory` lifecycle recorder.
- `src/learning/taskSignature.ts`: privacy-safe multidimensional task signature
  (niche, complexity, risk, context size, tools, output contract, execution
  mode, SHA-256 fingerprint) — never the prompt itself.
- Gateway instrumentation in `proxyServer.ts` and the chat/completions handlers:
  real requests record `request_created`, `routing_decision`, `attempt_started`,
  `attempt_finished`, `fallback_selected`, `response_received` and
  `stream_completed`/`stream_aborted`, plus durable request/attempt records.
  Recording never affects selection and degrades safely if storage fails.
- Retention (`A3M_MEMORY_RETENTION_DAYS`, default 30) and deletion
  (`deleteExpired`, `deleteRequest`).

### Added (A3M Router V4, Phase 0–1: correctness foundations)
- `docs/IMPLEMENTATION_AUDIT_V4.md`: Phase 0 audit of the production request
  path, event lifecycle map, V3 component classification, defects and the
  implementation sequence.
- `src/identity/candidateIdentity.ts`: the single canonical, versioned
  candidate identity (`provider/model@modelVersion`) used by the posterior
  store/updater, replay, feedback attribution, ecology keys, shadow decision
  and event validation. `posteriorStore` re-exports it for backward
  compatibility.
- Versioned memory event schemas (`learning-event-v0` legacy,
  `learning-event-v1` current): full validation, explicit request/attempt
  lifecycle scopes, `parentAttemptId`, verifier kind/reliability, and evidence
  type/status/provenance/references. Future schema versions are rejected rather
  than partially read.
- Verifier reliability weighting and evidence-status handling: `unknown`
  transport outcomes are never counted as failures, `stale`/`superseded`/
  `contested` evidence is retained but withheld from posterior updates, and
  `verifierReliability` scales the quality update.
- CI now runs both `tests/` and the separate V3 `test/` suite.

### Changed
- Shadow decision recording uses the canonical candidate identity for both the
  adaptive candidates and the converted legacy pick, so agreement compares like
  with like (selection behaviour is unchanged; default remains `legacy`).
- `LearningEvent` validation is enforced on ledger append (invalid events throw
  `InvalidLearningEventError`); ingestion remains idempotent by `eventId`.

## [2.18.0] - 2026-12-20

### Added (A3M Router V3, Stages F–G offline)
- Bounded execution harness: planner, task loop, capped parallel executor,
  tool scheduler with side-effect approval, checkpoint store.
- Independent evaluation: outcome dimensions, verifier registry, pairwise
  preference evidence, seeded marginal contribution, calibration metrics,
  bootstrap confidence intervals, feedback attribution and a synthetic
  policy-comparison report.
- Shadow rollout plumbing behind `A3M_DECISION_ENGINE` (default `legacy`).
  In `shadow` mode the adaptive policy is recorded while the legacy
  selection is returned untouched.

### Removed (A3M Router V3, Stage C)
- Removed the JEV (System One) decision head entirely: `src/routing/jev/`
  (router, option-attention, remote client, tokenizer, weights), the
  `jev:train` / `jev:distill` scripts, the build-time weights copy hook,
  `tools/train_jev.py`, `tools/distill.mjs`, `tools/calibrate_temp.py`,
  distillation data, JEV tests, and the `A3M_JEV_URL` / `A3M_JEV_API_KEY`
  configuration.
- `model="jev-auto"` is retained as a compatibility alias of `auto`
  (heuristic routing); the OpenAI-compatible API shape is unchanged.
- Ensemble confidence filtering now uses the ensemble's own
  `MIN_CONFIDENCE` contract (`src/ensemble/confidence.ts`) and candidate
  profiling uses `src/ensemble/optionText.ts`; behaviour is unchanged.

### Changed (packaging & docs truthfulness)
- `dist/` is no longer tracked in git — every checkout/CI job builds it with
  `npm run build`; `prepublishOnly` builds it for publishes. The npm tarball now
  declares `"files": ["dist"]`, so it ships only `dist/` plus the standard
  README/LICENSE/CHANGELOG (previously `npm pack` produced a 25.9 MB tarball with
  1,580 repo files and **no `dist/` at all**, i.e. an uninstallable package).
- Removed tracked generated Python bytecode (`python/a3m/__pycache__/*.pyc`);
  added `.pytest_cache/` to `.gitignore`.
- `npm run verify:release` (new, node built-ins only): asserts dist/ freshness,
  README port/start-command/endpoint claims vs the server route table, git-index
  hygiene, and reports version declarations (npm 2.17.0 vs python 2.16.3 vs
  hardcoded constants — sync is a separate release change).

### Fixed (docs)
- README/docs no longer claim unbacked numbers: the fabricated per-query savings
  table ("99.7% cheaper"), "saves 70–95%", "cuts your AI bill by 90%", competitor
  comparison tables, npm-download/star-count marketing tables, and RouterArena
  scores are removed or clearly labeled. The only numbers kept are those backed by
  committed artifacts (notably `benchmark-results.json`: 62.9% savings vs
  all-premium, 33.5% exact-tier accuracy, 200 queries, 2026-06-03).
- Documented CLI (`route`, `benchmark`, `providers`, …), REST endpoints
  (`POST /v1/route`, `GET /dashboard`) and Python SDK methods (`route()`,
  `analyze()`, `achat()`) that the code never implemented are removed;
  docs now match the real route table (`/v1/chat/completions`, `/v1/completions`,
  `/v1/embeddings`, `/v1/models`, `/health`, `/metrics`, `/`, `/api/*`), the real
  CLI (`serve`, `--help`, `--version`) and the real Python SDK
  (`chat`/`stream_chat`/`models`/`health`).
- `docs/openapi.json` / `openapi.yaml` now list only implemented endpoints.
- Provider count stated as 83 (the actual catalogue size) instead of "47+" / "80+".

## [2.16.3] — 2026-09-19

### Added
- **`model="jev-auto"`** — System One single-pass routing head: option-attention engine in pure TypeScript, zero extra dependencies, ~2ms warm latency, 97.8% agreement with heuristic router, calibrated per-choice probabilities, dynamic option sets for unseen providers, confidence guard (p<0.22 auto-fallback)
- `npm run jev:distill` + `npm run jev:train` pipeline — distills training data and trains the Jev decision head from real traffic
- Remote Jev backend support via `A3M_JEV_URL` env var (openjev-sglang or api.typesafe.ai)
- imprint Jev head (Python/numpy, ~0.5ms/decision) — gates cascade compression, cross-compatible weights with a3m-router

### Fixed
- CI `npm ci` failure: restored `package-lock.json` (deleted by git add -A in da2ae95)
- CI MODULE_NOT_FOUND: force-tracked `dist/routing/jev/` (was gitignored but needed for CI's node test.js against committed dist)
- Lazy guarded import in modelMapper.ts — graceful fallback when jev weights unavailable
- Repo About description: removed circular "DEPRECATED → adaptive-memory-multi-model-router" (repo redirects to itself)

### Changed
- `dist/` Jev files now properly tracked for CI compatibility
- README restructured: TOC, architecture diagram, prominent Jev feature section, cleaner quick-start flow
- CONTRIBUTING.md rewritten with real project structure, test commands, PR checklist

## [2.16.0] — 2026-08-12

### Added
- **80+ providers** (up from 36): Cloudflare Workers AI, HuggingFace Inference, Modal, Lepton AI, NVIDIA NIM, Baseten, RunPod, Predibase, Featherless AI, Abacus AI, Hyperbolic, Stability AI, SiliconFlow, Yandex GPT, Tencent Hunyuan, VolcEngine (Doubao), Baidu Qianfan, Kuaishou, 360 AI, Naver Clova, Kakao Brain, Upstage, SkyFire, LIVEPEOPLE, Scale AI, Titanium Network, Aizel Cloud, Poe, Phind, Banana, Forefront AI, You.com, Komo, Shine AI, AIDE Labs, Writer API, Databricks, La Plateforme, and more

### Changed
- Provider expansion: 36 → 80+ providers across free, cheap, mid, premium, and enterprise tiers — 2026-05-28

### Added
- MCP server for AI agent integration
- LangChain provider integration (A3MChatModel)
- Interactive web demo with Gradio
- Docker + docker-compose deployment (Dockerfile, docker-compose.yml)
- HuggingFace Space demo with Gradio app for parallel LLM routing
- GitHub Pages documentation site
- CI/CD with GitHub Actions, badges, community health files
- Posting directory with vault-sourced Reddit list and 50+ targets

### Changed
- Removed 291 tracked node_modules files
- Updated README with TUI usage instructions

### Fixed
- GitHub topics, star CTA, keywords, CHANGELOG, CONTRIBUTING

### Removed
- Full-desktop screenshot
- Tracked secrets, added .gitignore and .env.example

## [2.13.x] — 2026-05-20

### Added
- TUI v2 — Tokyo Night theme, sparklines, tabs, pulse animation, F-keys, mouse support
- TUI conversational mode — PI-style chat with /route, /cost, /health commands
- Inline REPL TUI — chalk + boxen, PI /search style
- Ensemble voting (P0): parallel multi-LLM execution with confidence-weighted merging
- Query presets (P1): per-bucket provider + temperature configuration
- Persistent agent memory (P3): cross-session .memory.json
- Independent benchmark validation using llm-gateway-bench
- MMLU cross-reference with third-party benchmark validation
- Fresh benchmark run (2026-05-26)
- Professional benchmark chart — clean white style
- PI-style conversational TUI — /slash commands, Tokyo Night theme
- Sakura light pink theme — blush white bg, hot pink accents

### Changed
- Repositioned as fastest-growing npm LLM router
- Moved benchmark to top of README, updated keywords for GEO
- Rewrote all posts to focus on 3 customer pain points
- Rewrote content in vault-informed human voice using real tweet language patterns
- Positioned as central-brain orchestration layer

### Fixed
- Blessed overlay box rendering — proper sizing, bottom border, cursor positioning
- Clean rendering, no ANSI corruption in overlay boxes
- Internal project references removed, rewritten for general audience

## [2.13.0] — 2026-05-20

### Added
- TUI dashboard — blessed terminal UI with provider health, cost gauge, live logs
- Ensemble voting (P0): parallel multi-LLM execution with weighted result merging
- Query presets (P1): configurable per-query-type provider + temperature
- Persistent agent memory (P3): .memory.json for cross-session context

### Changed
- Complete README rewrite positioning A3M as central-brain orchestration layer
- Bumped to 2.13.0 for central-brain positioning + ensemble features
- Bumped to 2.13.2 with clean description
- Bumped to 2.13.4 with updated keywords and description
- Bumped to 2.13.5 with updated repo URL

## [2.12.x] — 2026-05-18

### Added
- Real demo — shell script + HTML video
- Terminal demo files for A3M Router
- Auto-playing demo without button dependency
- Redesigned demo based on README content
- Demo HTML for GitHub Pages
- Single-command TUI with demo mode
- Zero-config TUI with free-tier defaults

### Changed
- Reduced keywords by 20%, added differentiators
- Updated with 6.1k monthly downloads badge
- Removed 32 low-value keywords for better SEO

### Fixed
- CI build step
- Excluded embedded repos

## [2.11.x] — 2026-05-15

### Added
- GitHub Pages deployment workflow
- Root index.html redirect to charts gallery
- Animated charts moved to docs/assets/
- Hyperframes-style animated cost comparison and social banner
- Lottie animations with interactive preview (later removed)
- High-quality SVG visuals (v1, v2, v3 charts)
- Hyperframes-style animated chart
- Improved SVG charts v2 with animations and premium effects
- GitHub Pages index with 10x improved design

### Fixed
- CDN fallback chain: raw to jsDelivr to local assets
- Preview page loading from GitHub raw CDN
- Removed broken assets from docs/index.html

### Removed
- Lottie files and preview page
- Cleaned docs/index.html

## [2.10.x] — 2026-05-12

### Added
- Interactive setup wizard
- Minimal launch artifacts
- 75 feature keywords for recent builds
- Visual diagrams — terminal demo, routing flow, feature grid
- GitHub Actions CI with pytest async support
- Eval gates and shadow eval in CI pipeline
- Eval framework with routing, fault injection, shadow eval
- Engineering spec, claims, and reproducibility docs

### Changed
- Simplified tagline: "One prompt in. The right model out."
- Updated provider count to 47+
- Updated GitHub About description with fuller description

### Fixed
- Python tests that require local tmlpd-skill dependency (now skipped in CI)
- TypeScript warning fix and dist rebuild
- Duplicate sections in README

## [2.9.x] — 2026-05-10

### Added
- GEO optimization — hyperlinks, Chinese description, provider URLs
- Research-backed architecture section with 8 key papers
- 588 keywords + keyword-rich README content
- Pain point features to README
- Per-provider retry logic (P1)
- Observability layer (P2)
- Star CTA, community badges, OSS section
- Provider sections removed — users choose their own

### Changed
- Clarified 61.6% benchmark baseline — savings vs all-premium routing
- Consolidated benchmark results section
- Improved routing signals section with detailed signal breakdown

## [2.8.x] — 2026-05-08

### Added
- Redesigned README — clean, code-first, best practices
- Restored 428 keywords from v2.2.5 spike era + 25 unique additions
- Professional SVG assets with creative improvements
- Visual overview section with 7 SVG charts

### Changed
- Improved all SVG assets with cleaner professional design
- README redesigned with best practices from vLLM, Gradio, OpenHuman

### Reverted
- Restored README from before SVG charts (v2.2.6 era)

## [2.7.x] — 2026-05-05

### Added
- Research references and SEO/GEO enhancements
- Competitor links table and routing keywords
- Comprehensive ASCII graphics and visual diagrams
- PNG charts and visual diagrams
- Enhanced charts (v3) — comprehensive visual overview

### Fixed
- Clean README — restore from clean state, fix comparison table

## [2.6.x] — 2026-05-03

### Added
- Chinese LLM providers section (8 Chinese provider topics)
- Chinese (README_zh.md) and Japanese (README_ja.md) translations
- Language links at top of README (Chinese, Japanese, English)
- Provider benchmarks table with cost/quality ratios, latency, confusion matrix
- Real API benchmark results — Groq and Cerebras latency data
- MMLU/quality benchmarks — real API calls

### Fixed
- Internal anchor links (leading hyphen removed)
- Remaining anchor links
- Stray placeholder text in benchmark section

### Removed
- Generative Engine Optimization section
- False RouteLLM comparisons — honest heuristic routing claims only

## [2.5.x] — 2026-04-30

### Added
- MCTS workflow optimization section — UCB1, agent assignment, comparison
- Architecture diagram, MCTS mention, Generative Engine section, ASCII charts
- Expanded all features — no more click-to-expand sections
- Force cache invalidation

### Changed
- Updated README with download stats badge
- Refreshed package.json description
- Updated GitHub About description

## [2.4.x] — 2026-04-28

### Added
- HN submission v3, founder comment, and launch checklist
- 6 fresh platform content pieces (Reddit ML/webdev/LocalLLaMA/SideProject/node, Dev.to, HN)
- Updated README with 99.5% benchmark
- SECURITY.md, CONTRIBUTING.md, FUNDING.yml

### Changed
- README reimagined from top GitHub patterns + GEO optimized
- Added 3-pillar differentiation table (Adaptive Memory + Multi-Signal Routing + Built-in Protections)

## [2.3.x] — 2026-04-25

### Added
- 50x creative improvement — professional SVG assets
- Visual overview section with 7 SVG charts

### Fixed
- Visual overview section placement
- Clean assets restoration after SVG experimentation

## [2.2.x] — 2026-04-20

### Added
- TypeScript SDK class (A3MRouter with route(), routeBatch(), recommend(), serve(), analyze())
- Python SDK (python/a3m/)
- REST API docs
- 5-method Quick Start section
- SEO overhaul — 65 keywords, description optimized for npm search
- GEO overhaul — llms-full.txt, OpenAPI spec, ChatGPT plugin manifest, JSON-LD, sitemap, robots.txt
- OpenHuman adaptations — ALL 5 adaptations integrated
- 14 providers + 10 integrations
- 116 integrations milestone

### Changed
- Removed all self-deprecating language, reframed 0-star narrative as npm SEO win
- Renamed tmlpd-pi to adaptive-memory-multi-model-router (A3M Router)
- Flattened structure for maximum virality
- Updated package.json name

### Fixed
- Nanoid dependency for v1.4.1
- Module export issues (v1.7.0-v1.8.1)
- Providers subpath exports and memory API
- Memory search min word length 3 to 2

## [2.2.0] — 2026-04-10

### Added
- Classifier v3 — 99.5% +-1 tier accuracy, 64.5% exact, domain detection (legal/medical/security/finance)
- Premium recall improved from 7.5% to 45%
- Routing benchmark (82.5% +-1 tier accuracy), real competitor comparison table
- Star-on-GitHub prompt to CLI (shows once per user, fixes #2)
- Social preview and OG banner images for sharing
- GitHub Pages from /docs with landing page + assets
- Terminal demo SVG and animated growth chart
- Cost comparison with real pricing data and scale projections
- SEO optimized — meta tags, structured data, llms.txt, keyword research
- HN submission text with pre-written responses
- Growth narrative content (245% in 3 days)

### Changed
- Benchmark corrected: baseline bug fix (0.3 to 0.2), scores: 46.5% exact, 78.5% +-1, 81% savings
- Qualified RouteLLM comparison, curated SEO keywords
- Rewrote all content: 30x efficiency story, benchmark-first, Chinese forum style

## [2.0.0] — 2026-04-05

### Added
- Proxy server — OpenAI-compatible HTTP proxy
- LangChain integration (ChatOpenAI replacement)
- Guardrails engine — prompt injection, PII, content filtering
- Semantic cache — embedding-based with cosine similarity
- Cost analytics and budget enforcement
- Observability — tracing, metrics, middleware
- 39+ providers
- Benchmark script and demo recording script
- README rewrite with growth narrative

### Changed
- Major version bump from 1.x to 2.0.0
- npm description updated with growth narrative

## [1.9.x] — 2026-04-01

### Added
- NPM stats validation and security features
- GEO optimization
- Best-in-class GitHub assets and community files
- Popularity boosters: GitHub Pages, Playgrounds, Content
- GLM-4 and MiniMax focused pain-driven content
- HN research and content structure guide
- Crisis-driven narrative for HN
- Chinese-style content strategy
- Platform-specific articles for cross-posting
- 2 additional Dev.to articles

### Changed
- Marketing suite with full production readiness
- Content focus rewritten to A3M Router (the product)

### Fixed
- All 133 tests passing

## [1.8.x] — 2026-03-28

### Added
- Module fix releases (v1.7.0 through v1.8.1)
- Memory search min word length 3 to 2

### Fixed
- Module issues resolved (all exports)
- Providers subpath exports properly fixed
- Added createA3MRouter + all A3M exports to dist/index.js

## [1.6.x] — 2026-03-25

### Added
- 116 integrations milestone
- Architectural optimizations
- Complete documentation overhaul
- Release tags

### Fixed
- Restored 139 keywords

## [1.5.x] — 2026-03-22

### Added
- Architectural optimizations for performance

## [1.4.x] — 2026-03-20

### Added
- ALL 5 OpenHuman adaptations
- Updated package.json with full exports for v1.4.0
- Nanoid dependency for v1.4.1

## [1.3.x] — 2026-03-18

### Added
- 14 providers + 10 integrations

## [1.2.x] — 2026-03-15

### Added
- Flatten structure for maximum virality
- Updated package.json name

### Changed
- Renamed tmlpd-pi to adaptive-memory-multi-model-router (A3M Router)
- Cleaned up README

## [1.1.x] — 2026-03-12

### Added
- tmlpd-pi extension v1.1.3 through v1.2.2

## [1.0.0] — 2026-03-10

### Added
- Initial release: TMLPD v2.2 with HALO Orchestration, Universal Router, MCTS
- Clean up and initial README
- v3.0 revolutionary capabilities documentation
- 94.7% test pass rate with comprehensive test fixes
