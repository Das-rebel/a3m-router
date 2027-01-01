# ADR-015: Typed evidence and trajectory-level learning

Status: Accepted
Date: 2026-12-31
Edges: refines ADR-009, refines ADR-011, informs ADR-001
Related: [ADR-013](ADR-013-one-active-routing-milestone.md) — the delivery policy that makes
this decision the active milestone: step 4 of that record ("response-format validity,
transport success and tool-call syntax are separate signals, not task completion") and step 5
("apply at most one task-quality update per unique candidate/task trajectory and authenticated
receipt") are exactly the rules implemented here.

## Context

ADR-009 established that a workload outcome is only trustworthy when it comes from an independent,
signed verifier. ADR-011 established that the router learns from evidence rather than from a
crowned judge model. Both records assume that an event tagged `verification_completed` means
"the task was completed".

That assumption is false in the current implementation, in two distinct ways.

**1. Output validity was being read as task success.** `src/evaluation/gatewayVerifiers.ts` checks
whether a response was truncated, whether a tool name was one the caller requested, whether tool
arguments parse as JSON, and whether a JSON response parses. These are *response-contract*
checks. For a tool workflow they can all pass while the tool itself fails and the user's task is
never completed. `verifyGatewayResponse()` nevertheless returned a success `AttemptVerification`,
`GatewayMemory.recordAttemptFinish()` wrote a `verification_completed` event, and
`posteriorUpdater.ts` applied that event to the **task-quality posterior**. A model could raise its
estimated competence by returning well-formed JSON that accomplished nothing.

**2. One trajectory could become several quality observations.** A signed coding-workload receipt
binds several request-level attempt ids belonging to one candidate's trajectory. The learning
bridge in `src/learning/authenticatedOutcomeLearning.ts` processed each request-level record
independently and created one quality event per record (`authenticated:<recordId>:verification`).
Four retries of one task therefore produced four successful quality updates — an artificially
inflated effective sample size, and a candidate that merely retries more appeared better than one
that succeeds first try. `src/benchmark/workloadReport.ts` already grouped by candidate-task
trajectory; the learning bridge did not.

**3. Authenticity was conflated with measurement reliability.** The bridge hardcoded
`verifierReliability: 1` with the reason "signed verifier receipt authenticated". An HMAC-SHA256
signature proves the trusted runner produced the receipt and that it was not modified. It cannot
prove that the acceptance test in the contract is a good measure of actual task completion. A
deterministic test can have perfect execution integrity and still miss a functional defect.

**4. There was no identity level for a multi-model workflow.** `workloadReport.ts` rejects a
trajectory containing more than one candidate. That is correct for measuring an individual
candidate, but it cannot express a workflow where model A plans, model B writes code and model C
verifies — and it cannot express the learning question that actually matters: *is this
combination of models better than one fixed model?*

## Decision

### 1. Evidence is typed, and only task-level evidence updates task quality

`EVIDENCE_TYPES` in `src/learning/eventLedger.ts` becomes the authority on what a piece of
evidence establishes:

| Evidence type | What it establishes | May update the task-quality posterior? |
|---|---|---|
| `transport` | The request reached the provider and a response arrived | No |
| `usability` | The response was non-empty and usable | No |
| `schema` | The response contract held (JSON parsed, tool name offered, arguments valid, not truncated) | No |
| `tool_execution` | A tool actually ran | No |
| `deterministic` | A deterministic contract (tests, linters, acceptance criteria) was evaluated | Yes, within the contract's scope |
| `model` | A model's own judgement | Yes, as weak evidence only, never as ground truth |
| `human` | A human evaluator's verdict | Yes |
| `user_feedback` | Explicit user feedback | Yes |

`NON_QUALITY_EVIDENCE_TYPES` and `isQualityBearingEvidenceType()` make this a mechanical
invariant rather than a convention: `applyLearningEvent` refuses to update the task-quality
posterior for a non-quality evidence type. Gateway contract verifiers now set
`evidenceType: 'schema'` on their verification, so schema validity can no longer masquerade as
task completion.

### 2. One candidate-task trajectory produces exactly one quality observation

`learningEventsFromWorkloadEvidence()` groups authenticated records by trajectory
(`taskId` + `trajectoryId`) and emits one `verification_completed` event per verified trajectory.
The constituent attempt ids are preserved in `evidenceReferences` and the attempt-level records
remain in the evidence ledger for transport, latency, cost, retry and debugging accounting.

A trajectory that mixes candidates, or whose records carry contradictory task outcomes, is
rejected outright.

### 3. Receipt authenticity and measurement reliability are separate attributes

A verification carries three distinct properties:

1. **Authenticity** — was this receipt produced by the trusted runner and left unmodified?
2. **Verifier identity and contract** — which verifier, which version, which tested property?
3. **Measurement reliability for that property** — how well does this contract actually measure
   the property being learned?

`AuthenticatedOutcomeLearningOptions.verifierReliability` carries (3) and defaults to `1` only
for the deterministic coding contract. Reliability must be scoped to the property under test: a
JSON-schema validator may be perfect at deciding JSON validity and entirely unsuitable for
deciding whether an agent completed a task.

### 4. Execution identity is hierarchical

| Identity | Purpose |
|---|---|
| `taskRunId` | One complete piece of user work |
| `strategyRunId` | One execution strategy and policy version being evaluated |
| `decisionId` | One model-selection or orchestration decision |
| `trajectoryId` | One candidate-specific attempt trajectory |
| `attemptId` | One individual provider invocation |
| `receiptId` | Authenticated verifier evidence |

`taskRunId` and `strategyRunId` are added to the learning event model so that a strategy-level
outcome can be attributed across the candidate trajectories that composed it, without crediting
every model in the strategy with full success and without counting each provider call as a
completed task.

### 5. A durable decision receipt links a selection to its eventual outcome

A shadow or production decision records the `decisionId` and the `strategyRunId` it belongs to.
The later verified outcome is attached to that receipt, so a decision can be audited against the
result it actually produced rather than against the next decision that happened to be made.

The link is deliberately strict: a receipt is linked to an outcome only when the caller's
correlation key (`taskKey`) matches on both sides. A candidate id alone is never sufficient — a
model is chosen for thousands of different tasks, and linking by model would attribute an
unrelated success to this decision. A receipt whose key never receives an outcome stays
*pending*; it is never silently closed and never marked failed.

### 6. Every decision carries a pinned price snapshot

A reported cost advantage is only meaningful when the prices behind it are reproducible. Each
decision carries a `PriceSnapshot`: the per-model input/output/cache prices in force, the price
source, the verification timestamp when known, the currency, and a content hash over the
canonical payload. An unknown price is recorded as unknown, never as zero. A cost computed
against an unknown price is `null`, not `0` — a zero price silently turns a cost comparison into
a free lunch.

## Implementation status (2026-12-31)

Sections 1, 2, 3 and 4 are implemented; section 5 (durable decision receipts) is partially
implemented.

| Element | Status | Where |
|---|---|---|
| Typed evidence + non-quality gate | Implemented | `src/learning/eventLedger.ts`, `src/learning/posteriorUpdater.ts` |
| Gateway contract verifiers tagged `schema` | Implemented | `src/evaluation/gatewayVerifiers.ts` |
| Trajectory-level grouping (one quality observation per trajectory) | Implemented | `src/learning/authenticatedOutcomeLearning.ts` |
| Configurable, property-scoped verifier reliability | Implemented | `AuthenticatedOutcomeLearningOptions.verifierReliability` |
| Hierarchical identity (`taskRunId`, `strategyRunId`, `decisionId`) | Implemented | `src/learning/executionIdentity.ts`, `src/learning/eventLedger.ts` |
| Strategy-level outcome aggregation and attribution | Implemented | `summarizeStrategyRun()`, `strategyAttribution()` |
| Durable decision receipt linking a selection to its outcome | Implemented | `src/routing/decisionReceipt.ts` — receipts carry a `decisionId`, the candidate, the task key, the task fingerprint and the price-snapshot id, and are linked to verified outcomes by `linkDecisionOutcomes()` |
| Pinned price snapshot for every decision | Implemented | `src/routing/priceSnapshot.ts` — a deterministic, hashed snapshot of the prices in force, attached to `DecisionInput.priceSnapshot` |

## Consequences

- Schema validity can no longer raise a model's estimated competence. The invariant is enforced in
  `posteriorUpdater.ts`, not left to caller discipline.
- Retry-heavy candidates no longer gain quality credit for persistence.
- Posterior estimates rest on independent task completions, so their confidence intervals mean
  something.
- Verifier reliability is a first-class, tunable quantity rather than an implicit assumption.
- Strategy-level accounting becomes expressible, which is a precondition for learning whether
  multi-model workflows beat single-model workflows.

## Non-goals

- Replacing the deterministic coding verifier with a learned or LLM judge.
- Making preference evidence a substitute for verified task outcomes.
- Implementing multi-model orchestration in this decision; ADR-015 defines the identity model
  and the accounting rules that such orchestration must obey.
- Promoting any shadow policy to production. Promotion remains governed by ADR-003/ADR-007.

## Evidence artifact

- `src/learning/eventLedger.ts` — `EVIDENCE_TYPES`, `NON_QUALITY_EVIDENCE_TYPES`,
  `isQualityBearingEvidenceType()`.
- `src/learning/posteriorUpdater.ts` — the `verification_completed` gate that refuses
  non-quality evidence.
- `src/evaluation/gatewayVerifiers.ts` — contract verifiers tagged `evidenceType: 'schema'`.
- `src/learning/authenticatedOutcomeLearning.ts` — trajectory-level grouping, reliability option.
- `tests/learning/authenticatedOutcomeLearning.test.ts` — regression tests: four requests of one
  trajectory produce one posterior update; contradictory trajectories are rejected.
- `tests/learning/evidenceCalibration.test.ts` and the event-ledger tests — the typed-evidence
  gate.
