# Decision-policy interface (ADR-011)

`src/routing/decisionPolicy.ts` is the pluggable, evidence-first decision layer. Every routing
policy — the production legacy heuristic, the memory challenger and future learned policies
(RouteLLM-style pairwise, RouterDC-style multi-candidate, a coding-agent stage controller) —
receives the **same** `DecisionInput` and is evaluated against the **same** eligibility gate.

## Contracts

### `DecisionInput`

| Field | Meaning |
|---|---|
| `requestId` | Request identifier (used by deterministic baselines) |
| `prompt` | The user prompt (never persisted by the policy layer) |
| `candidates` | `DecisionCandidate[]`: canonical `candidateId`, provider/model/version, availability, capabilities (`supportsTools`, `supportsStreaming`, `supportsMultimodal`), `contextWindow`, `pricingKnown`, `costPerMillionUsd` |
| `constraints` | `allowedCandidates`, `requireTools`, `requireStreaming`, `requireMultimodal`, `minContextTokens`, `estimatedPromptTokens`, `estimatedCompletionTokens`, `maxCostPerRequestUsd` |
| `taskSignature` | The ADR-008 task signature, for evidence retrieval |
| `episodes` | Historical episodes from the durable memory |
| `session` | `sessionId`, coding-agent `stage` (`plan`/`act`/`observe`/`repair`/`verify`/`unknown`), `previousCandidateId`, `cachedContextTokens` |
| `nowMs`, `budgetMultiplier` | Clock and legacy budget multiplier |

### Shared eligibility gate: `evaluateDecisionEligibility(input)`

Applied identically for every policy:

- the explicit candidate pool (`allowedCandidates`) when supplied;
- availability (`available === true`);
- required capabilities: a missing or **unknown** capability is ineligible (unknown stays
  unknown — never assumed `true`);
- `minContextTokens`: an unknown context window is ineligible;
- cost estimate from known per-million prices:
  `(promptTokens × input + completionTokens × output) / 1_000_000`;
- `maxCostPerRequestUsd`: a candidate with **unknown price** is ineligible
  (`price_unknown_for_budget`), and a candidate over the ceiling is ineligible (`over_budget`).
  An unknown price is never treated as free.

Each candidate gets `{ candidateId, eligible, reasons[], estimatedCostUsd }`.

### `DecisionOutput`

`schemaVersion`, `policyId`, `policyVersion`, `policyConfigHash`, `selectedCandidateId`,
`selectedModel`, `rankedCandidateIds`, `reasonCodes`, `reasoning`, `estimatedCostUsd`,
`estimatedCostKnown`, `estimatedSuccessProbability` (null until calibrated evidence exists),
`evidenceIds`, `shadowOnly`, `fellBackToLegacy`, `eligibility`, `latencyMs`.

### `DecisionPolicy` and `DecisionPolicyRegistry`

```ts
export interface DecisionPolicy {
  readonly id: string;
  readonly version: string;
  readonly shadowOnly: boolean;
  readonly description: string;
  readonly configHash: string;
  decide(input: DecisionInput, context: DecisionContext): DecisionOutput;
}
```

`DecisionPolicyRegistry`:

- `register(policy)` — rejects duplicate ids;
- `list()` — descriptors (`id`, `version`, `shadowOnly`, `description`, `configHash`);
- `evaluateEligibility(input)` — the shared gate;
- `decide(policyId, input)` — runs the policy through the shared gate. **Safety invariant:** a
  policy may only select a candidate marked eligible by the gate; if a policy violates it, the
  selection is cleared and `eligibility_gate_rejected_selection` is added to `reasonCodes`.

## Built-in policies

| Policy id | Shadow-only | Behaviour |
|---|---|---|
| `legacy_heuristic` | **no** (production default) | Wraps `routeQueryLegacy(prompt, eligibleModels, budgetMultiplier)` and maps its `primary_model` / `fallback_models` onto eligible candidate ids. Never selects an ineligible model. |
| `memory_challenger` | yes | Wraps `selectWithMemoryChallenger(...)` over eligible candidates and the supplied episodes. No task signature or no episodes → backs off (`fellBackToLegacy: true`). A reported success probability is only the quality lower bound when one exists; otherwise `null`. |
| `cheapest_eligible` | yes | Lowest known estimated request cost among eligible candidates. If no eligible candidate has a known price estimate, returns no selection (`no_known_price_estimate`) — it never treats an unknown price as free. |
| `random_eligible` | yes | Deterministic seeded pick (hash of seed + requestId + prompt) among eligible candidates. |
| `query_neighbour` | yes | RouterEval-style challenger (ADR-012): top-k most similar historical tasks by privacy-safe signature terms, similarity-weighted verified-success rate. Backs off when there are no neighbour tasks. |
| `stage_aware` | yes | Lowest full-workflow cost per estimated verified completion (with cached-context re-read cost), plus an execution topology proposal. |
| `stage_controller` | yes | Routes by coding-agent stage: `plan`/`repair` → highest success estimate, `act`/`unknown` → lowest cost per verified completion, `observe` → cheapest request above a floor, `verify` → independent cross-model check (prefers a candidate different from the previous model); proposes the topology per stage. |

`createDefaultDecisionPolicyRegistry(options)` registers all five. Pass an injected
`legacySelector` for tests, or call `createLegacyHeuristicPolicy()` directly.

## Production request path

`routeQuery()` in `src/routing/advancedRouter.ts` now goes through the registry:

- `getDecisionPolicyRegistry()` lazily creates the default registry with
  `legacySelector: routeQueryLegacy`; `setDecisionPolicyRegistry(registry)` replaces it
  (tests only).
- `productionDecisionPolicyId()` returns `legacy_heuristic` — the **only** policy allowed to
  influence production routing. Any other `A3M_DECISION_POLICY` value is reported and ignored
  (non-legacy policies are shadow-only).
- The `legacy_heuristic` policy runs `routeQueryLegacy` exactly once and returns the raw
  `RouteDecision` as `DecisionOutput.legacyDecision`; `routeQuery()` returns that exact object,
  so parity with the previous path is exact and the diversity/selection counters update once.
- If the registry/policy fails, `routeQuery()` logs a warning and falls back to
  `routeQueryLegacy`.
- Parity is proven in `tests/routing/routeQueryPolicyIntegration.test.ts`.

## Adding a learned policy (RouteLLM, RouterDC, stage-aware, …)

Implement `DecisionPolicy`:

1. give it a stable `id`, `version` and a deterministic `configHash` via
   `decisionPolicyConfigHash(config)`;
2. read only `context.eligibleCandidates` / `context.eligibleCandidateIds` — never the raw
   candidate list;
3. return a `DecisionOutput` with `selectedCandidateId` either null or an eligible id,
   and always with `reasonCodes` and `reasoning`;
4. leave `estimatedSuccessProbability` null unless it is produced by calibrated evidence;
5. register it on the registry, and evaluate it through the same `DecisionInput` as every
   other policy.

## Integration boundary and next extension

The interface covers **candidate selection**. It does not yet choose the execution topology or
invoke the selected candidate. In particular, it does not decide whether to perform a single
call, a sequential fallback, a bounded parallel ensemble or a staged agent workflow. That is a
separate execution-plan contract under ADR-012; do not overload a candidate scorer with
parallel-execution semantics.

The registry is exported from `src/index.ts` and has unit coverage, but the current
`routeQuery()` request path still calls `routeQueryLegacy()` directly and records shadow
challengers separately. The registry is therefore an available policy port, not yet the central
request-time dispatch path. The first wiring step should keep `legacy_heuristic` as the only
non-shadow policy and prove decision parity before adding any new production behaviour.

First learned challenger: **RouterEval-style query-neighbour retrieval** over permitted customer/benchmark training experiences. The upstream A3M contribution already supplies a concrete top-k cosine-neighbour baseline; reproduce it under the current common-candidate, version-aware and locked-holdout contracts before implementing a new opaque judge.

Future policies to compare through the same interface:
- RouterEval-style query-neighbour retrieval over permitted training experiences (first priority);
- a RouteLLM-style pairwise scorer;
- a RouterDC-style multi-candidate scorer;
- a memory-backed task/workflow policy;
- a session/stage-aware candidate policy.

## Learning from authenticated outcomes

`src/learning/authenticatedOutcomeLearning.ts` bridges signed workload evidence into the
posterior learning the Monte Carlo policy uses:

- `learningEventsFromWorkloadEvidence(records, { receiptSecret, decisionPolicyVersion? })`
  validates each `WorkloadEvidenceRecord` against its contract and verifier receipt, skips
  `unverified` outcomes, and emits deterministic `verification_completed` `LearningEvent`s
  (`eventId = authenticated:<recordId>:verification`). Verifier id/version come from the signed
  receipt; reliability is 1 because the receipt was authenticated. No prompt or completion content
  is stored.
- `applyAuthenticatedOutcomeLearning(projection, records, options)` applies those events to a
  `LearningProjection`. It is idempotent: re-applying the same evidence reports `duplicates` and
  changes no posterior.
- `exportLearningProjectionState(projection)` / `restoreLearningProjectionState(projection, state)`
  snapshot and restore the posterior state
  (`PosteriorStore.exportState()` / `PosteriorStore.importState()`), with `importState` rejecting
  an unknown schema version and copying values so callers cannot mutate the store.

Forged receipts, invalid records, unknown contracts and unverified outcomes never update a
posterior.

## Direct task-success estimation

`src/learning/taskSuccessEstimator.ts` answers ADR-011 decision 2.1: estimate the
probability of independently verified task completion directly from task-level outcomes,
rather than scoring how appropriate a model looks for a prompt.

- `observationsFromWorkloadEvidence(records, { receiptSecret })` accepts only records that pass
  `validateWorkloadEvidenceRecord` (signed verifier receipt authenticated); `unverified` and
  `partial` outcomes produce no observation.
- `estimateTaskSuccess(observations, { candidates?, taskFamily?, priorWeight? })` returns, per
  candidate:
  - `point`, `lowerBound`, `upperBound` — Beta posterior mean and a 90% normal-approximation
    interval;
  - `evidenceLevel` — `exact` (candidate + task family), `candidate` (this candidate across all
    families), `broad_prior` (task family across other candidates, `usesBroadPrior: true`),
    or `unavailable` (point/bounds `null`);
  - `exact` / `candidate` / `family` counts, `alpha` / `beta`, `latestObservationAt`,
    `modelVersionKnown`.
- **Exact candidate versions are separate keys** (`provider/model@version`), so an
  `@unknown` version never inherits a known version's evidence; it can only receive a labelled
  broad prior.
- **Dimensions stay separate.** The estimator takes only task outcome observations: transport
  reliability, response usability, cost, latency and freshness are not inputs and can never be
  multiplied into the success probability. ADR-011 forbids assuming those dimensions are
  independent without a calibration study.
- Hierarchical shrinkage: exact evidence blends a task-family prior of `priorWeight`
  pseudo-counts (default 4); candidate-level evidence uses `Beta(1+successes, 1+failures)`;
  family evidence is a broad prior, explicitly labelled and not customer-specific proof.

`estimateCandidateSuccess(observations, candidateId, options)` is the single-candidate
convenience wrapper.

## Execution topology (ADR-012)

Choosing a model and deciding how to execute are separate problems.
`src/routing/executionTopology.ts` decides the topology deterministically:

| Topology | When |
|---|---|
| `single` | ordinary cost-sensitive request — one call, no fallback escalation and no ensemble |
| `sequential_fallback` | at least one fallback candidate exists AND (provider degraded OR risk class `high` OR coding stage `repair`/`verify`) |
| `bounded_parallel_ensemble` | at least 2 viable candidates AND a parallel cap ≥ 2 AND a known expected ensemble benefit ≥ 0.6 AND known call cost + remaining budget that afford at least 2 calls |

- Unknown budget or cost never authorizes an ensemble — it falls back to sequential or single.
- `maxCalls` is bounded by `min(parallel cap (≤5), candidates, floor(budget / call cost))`.
- Every `DecisionOutput` carries an `executionTopology` decision, computed by
  `finalize()` when the policy did not set one, with `reasonCodes` and `reasoning`.

The `stage_aware` policy (shadow-only) is the first consumer:
1. it filters to candidates with a verified-success estimate (`input.successEstimates`,
   e.g. from `estimateTaskSuccess`);
2. it picks the lowest **cost per estimated verified completion**, adding the cost of
   re-reading cached context on the new model when the session switches models;
3. it proposes an execution topology from the stage, risk and budget.

## Evidence calibration on chronological holdouts (ADR-011)

`src/learning/evidenceCalibration.ts` calibrates confidence, retrieval relevance,
freshness and uncertainty on a **chronological** holdout:

- `calibrateEvidence(observations, options)` sorts observations by timestamp,
  uses the earliest `calibrationFraction` (default 0.5) to fit and the later
  observations as the holdout (no future data leaks into the fit). It returns a
  `EvidenceCalibrationModel` with:
  - a linear confidence recalibration `p' = clamp(a*p + b, 0, 1)` fitted by
    minimising Brier score on the calibration period (identity + `degenerate: true`
    when the calibration period has only one outcome class);
  - an empirical retrieval-relevance table over similarity bins (calibration-period
    observations only), with weights `0` at/below `minSimilarity` (0.1), `1` at/above
    `fullWeightSimilarity` (0.6), linear in between — weak matches never get
    full weight;
  - freshness: `halfLifeMs` (30 days) and the count of stale observations relative
    to the newest observation;
  - metrics before and after calibration on the holdout: Brier, log loss and
    expected calibration error (reusing `src/evaluation/calibration.ts`).
- `applyEvidenceCalibration(model, predicted, { similarity, ageMs })` returns
  `calibratedProbability`, `retrievalWeight`, `freshnessWeight` and
  `combinedWeight = retrievalWeight * freshnessWeight`. Unknown similarity gives a
  retrieval weight of 0, never full strength.
- `freshnessWeight(ageMs, halfLifeMs)` = `0.5 ^ (age / halfLifeMs)`.

## Session and cache economics (ADR-011 P1)

`src/routing/sessionEconomics.ts` estimates the full workflow cost of a candidate
for one request:

- `promptTokens` at input price, `completionTokens` + optional `reasoningTokens`
  at output price;
- `cachedContextTokens` re-sent for context at `cacheReadMultiplier` (default
  `1.0`: no cache discount is assumed unless a real provider discount is supplied);
- `expectedRetries` and `expectedRepairAttempts`, each priced as one extra full
  request;
- **model-switch penalty**: when `previousCandidateId` differs, the prompt cache is
  lost and cached context is read at **full** input price. The premium is reported
  as `modelSwitchCostUsd` and is already inside `requestCostUsd` (not double
  counted in `totalWorkflowCostUsd`).

`costPerVerifiedCompletionUsd(economics, successProbability)` returns
`totalWorkflowCostUsd / successProbability`, or `null` when either is unavailable.
Unknown prices or token estimates return `costKnown: false` and `null` costs —
nothing is silently treated as zero.

The shadow-only `stage_aware` policy uses this estimate, so its ranking is by full
workflow cost per estimated verified completion, including cached-context re-read
on a model switch. `DecisionInput.costAssumptions` carries optional
`reasoningTokens`, `cacheReadMultiplier`, `expectedRetries` and
`expectedRepairAttempts`.

## Connecting authenticated workload evidence to decision inputs

`successEstimatesFromWorkloadEvidence(records, { receiptSecret, candidates?, taskFamily?, priorWeight? })`
in `src/learning/taskSuccessEstimator.ts` is the bridge from authenticated workload
evidence to `DecisionInput.successEstimates`:

- validates each record against its contract and signed verifier receipt;
- drops `unverified`/`partial` outcomes and rejects forged receipts;
- estimates hierarchical verified-success probability;
- returns the conservative **90% lower bound** per candidate as `estimates`
  (`null` when the candidate only has a broad prior or no evidence at all),
  plus `details`, `rejected` and `unverified` counts.

## Stage controller (ADR-012)

`stage_controller` is a shadow-only `DecisionPolicy` that routes by the coding-agent
stage carried in `DecisionInput.session.stage`:

| Stage | Objective | Topology |
|---|---|---|
| `plan` | highest estimated verified-success probability (tie: lower cost) | single (unless risk is high) |
| `act` | lowest full-workflow cost per estimated verified completion | single |
| `observe` | cheapest request among candidates above `observeMinSuccessProbability` | single |
| `repair` | highest estimated verified-success probability | sequential fallback |
| `verify` | cross-model check: prefers a candidate different from `session.previousCandidateId`, then highest success estimate | sequential fallback |
| `unknown` | lowest full-workflow cost per estimated verified completion | single |

`options`: `minSuccessProbability` (default 0), `observeMinSuccessProbability` (default 0),
`maxParallelCalls` (default 3). The chosen topology is always decided by
`decideExecutionTopology`.

## Decision-policy tournament (ADR-011 / ADR-012)

`src/benchmark/decisionPolicyTournament.ts` compares any set of `DecisionPolicy`
implementations on the **same candidate pool** and the **same locked holdout**
of tasks:

```ts
runDecisionPolicyTournament({
  tasks,        // { taskId, prompt, taskSignature, outcomes: {candidateId: 1|0|null}, costs?, stage? }
  candidates,   // { candidateId, provider, model, modelVersion, costPerMillionUsd, ... }
  policies,     // DecisionPolicy[]  (query_neighbour, cheapest_eligible, stage_controller, stage_aware, legacy_heuristic, routerdc, routellm, ...)
  holdoutFraction: 0.4, splitSeed: 13, bootstrapSamples: 2000, constraints, legacySelector,
})
```

Rules:

- training tasks are the ONLY evidence any policy sees: success estimates (Beta 90%
  lower bound), neighbour tasks (privacy-safe signature terms), episodes, and the
  `bestFixedCandidateId` (chosen on training outcomes only);
- holdout outcomes are never shown to a policy (flipping them does not change any
  policy's `selectionCounts` or `bestFixedCandidateId`);
- `null` outcomes (unverified) are excluded from the verified-success denominator,
  never counted as failure;
- missing cost makes `totalCostUsd` / `costPerVerifiedSuccessUsd` `null`, never zero;
- a throwing policy is counted (`errorTrials`) and cannot break the other policies;
- per policy it reports verified successes/failures/rate, total cost, cost per
  verified success, selection counts, distinct/effective number of models,
  `liftVsBestFixed` and `liftVsLegacy` with seeded paired 95% bootstrap intervals
  and task counts;
- `DecisionPolicyRegistry` enforces the shared eligibility gate for every policy.

Any future learned policy (RouteLLM-style pairwise, RouterDC-style multi-candidate)
participates simply by implementing `DecisionPolicy`.

## Shadow recorder and scoreboard (ADR-011 / ADR-012)

`src/routing/decisionPolicyShadow.ts` evaluates a shadow-only policy next to the
production choice and records the comparison:

- `A3M_DECISION_POLICY=<shadow policy id>` (e.g. `cheapest_eligible`,
  `query_neighbour`, `stage_aware`, `stage_controller`, `memory_challenger`) makes
  `routeQuery()` still return the **legacy** decision, then records the shadow
  policy's recommendation via `recordDecisionPolicyShadow()`.
- Records contain only metadata: policy id/version/config hash, legacy candidate id,
  policy candidate id, `agreement`, topology, reason codes, reasoning, evidence ids,
  estimated probability and cost. No prompt/completion text is stored.
- `legacy_heuristic` is the incumbent and is never recorded as a shadow; an unknown
  or throwing policy is ignored (logged once) and never affects routing.
- Sinks: `InMemoryDecisionPolicyShadowSink` (default) or
  `JsonlDecisionPolicyShadowSink` (set `A3M_POLICY_SHADOW_LOG=<file>` to append
  JSONL). `setDecisionPolicyShadowSink()` / `resetDecisionPolicyShadowSinkForTests()`
  swap sinks.
- `summarizeDecisionPolicyShadow(records)` produces a per-policy scoreboard:
  `decisions`, `agreements`, `agreementRate`, distinct policy candidates, candidate
  counts, topology counts and reason-code counts.

## Relationship to production

- `legacy_heuristic` is the only non-shadow policy and is the production default.
- `memory_challenger` and the stateless baselines remain shadow-only; nothing in this module
  activates memory routing or changes production routing defaults.
- The module does not persist prompts or completions.
