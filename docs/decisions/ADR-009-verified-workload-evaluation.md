# ADR-009: A verified workload evaluation is judged by an independent verifier, not by transport success

- Status: **Accepted**
- Date: 2026-12-29
- Informs: [ADR-001](ADR-001-experience-driven-router.md), [ADR-007](ADR-007-rollout-gate-contract.md), [ADR-008](ADR-008-model-version-provenance.md)
- Evidence: `src/evaluation/workloadContract.ts`, `src/learning/workloadLedger.ts`, `src/benchmark/workloadEvaluation.ts`, `tests/evaluation/workloadContract.test.ts`, `tests/learning/workloadLedger.test.ts`, `tests/benchmark/workloadEvaluation.test.ts`

## Context

All evaluation so far relied on benchmark corpora and a synthetic world. To
prove that A3M's execution memory improves real task completion, the system
needs a definition of "solved" that:
- comes from an independent verifier, not from the model that produced the
  answer;
- keeps transport success, output usability and actual task success separate;
- records who decided the outcome and which property was actually tested;
- does not store raw prompts or completions;
- is auditable and replayable, and can be exported and deleted by the customer.

There was no such abstraction: `AttemptVerification` exists at the episode level
but there was no task-level contract, no per-criterion result, and no record of
verifier provenance beyond a free-form id.

## Decision

0. **A verifier identity string is not evidence that a verifier ran.** A
   verified outcome must come from a signed verifier receipt issued by the
   trusted coding verifier runner (`runCodingVerifier`), which actually executes
   the declared build, test, acceptance and regression commands (via argv, no
   shell), hashes the named test artifacts, records environment identity and
   signs the payload with HMAC-SHA256. The receipt binds task and candidate
   identity, repository base and result commit SHA, verifier id/version, command
   argv and exit codes, environment, artifact digests and timestamp. Forged,
   incomplete, mismatched and modified receipts are rejected. The evaluator
   consumes only authenticated records: caller-supplied outcome labels are not
   accepted, and a rejected record can never enter the training episodes.
1. **A task outcome contract is the unit of truth.** Each contract declares the
   workload profile (`coding` or `structured_tool`), the verifier identity and
   version, the exact `verifiedProperty` being tested, and the required
   criteria.
2. **Outcomes are derived from criteria, never supplied.** Any required
   criterion failing → `failure`; all required passing → `success`; anything
   else → `unverified`. Missing criteria are never a pass and never a failure.
3. **Verifier identity and version are recorded and validated.** A verification
   whose verifier id/version, contract id or verified property does not match
   its contract is rejected.
4. **An LLM judge is never ground truth by default.** Both built-in profiles
   set `allowLlmJudge: false` and the evaluator throws when an LLM judge is
   claimed for such a contract.
5. **Raw prompts and completions are not stored by default.** The ledger
   validator rejects records carrying raw-content fields (including nested
   ones) unless explicit consent is given.
6. **The ledger is auditable and replayable.** `replayWorkloadRecord`
   re-derives a verification from its stored criteria and `auditWorkloadLedger`
   flags any record whose recorded outcome its criteria do not prove.
7. **The customer controls export and deletion.**
8. **The evaluation harness reports both efficacy and total impact**: the
   memory challenger on the tasks it decided, and the memory-plus-fallback
   policy against the legacy selector over the same complete holdout, with
   paired bootstrap intervals and pre-registered thresholds.
9. **No paid inference** is run by the contract or harness. A cost estimate
   (`estimateWorkloadCost`) must be produced and approved first.
10. **The first pilot is coding only.** Records for other profiles are rejected
    by the evaluator.
11. **Pre-registration is mandatory and hashed.** There is no default
    pre-registration: criteria need a real registration timestamp and a persisted
    SHA-256 hash, or the gate returns `insufficient_evidence`.
12. **Cost is session-aware and missing telemetry is `null`, never zero.**
    Cache-read/write tokens, cache misses, cold-cache rebuilds, model changes
    within a session, retries, fallbacks and time-to-success are recorded. If
    any observed trial lacks cost, `costMeasurementComplete` is false and the
    cost gate is `insufficient_evidence` rather than a spuriously perfect
    ratio.

## Update (2026-12-31): the trust boundary is enforced by locked policies and receipts

A follow-up review found that `evaluateWorkloadContract` accepted caller-supplied
criterion booleans and stamped the configured verifier identity on the result, and
the evaluator accepted caller-supplied `taskOutcome` labels. A verifier identity
string was therefore not evidence that a verifier ran.

The following now hold:

- **Locked verifier policy** (`src/evaluation/verifierPolicy.ts`):
  `VerifierPolicyManifest` fixes the verifier id/version, the exact approved argv
  for build/test/acceptance/regression, the acceptance/regression suite identities
  and digests, required artifact paths and expected digests, environment
  constraints and a digest. The policy must be locked; the receipt embeds its
  `policyDigest`.
- **Trusted runner** (`runCodingVerifier`): accepts no caller-supplied commands;
  checks `HEAD == resultSha`, `baseSha` ancestry and a clean working tree; runs
  the policy commands in an isolated temporary git worktree at `resultSha`; passes
  only an allowlisted environment (the HMAC secret and provider API keys are
  excluded); verifies suite and artifact digests; signs the receipt in the parent
  process.
- **Receipt binding**: the receipt binds `trajectoryId` and the exact
  `attemptIds` of the candidate-task trajectory.
- **Trajectory-level accounting** (`workloadReport.ts`): request-level records
  are grouped into candidate-task trajectories; one successful trajectory is one
  completed task, not one per request; costs sum across the trajectory; duplicate
  records are ignored; contradictory trajectories are excluded.
- **Pre-registration** of an explicit incumbent and one primary challenger with a
  real timestamp and hash; matched-task quality and cost comparisons; exploratory
  comparisons never select a winner; sample-size planning is reported as a floor,
  not a power guarantee.
- **Honest timing and telemetry**: agent completion time comes only from
  `agentStartedAt`/`agentCompletedAt`; cache misses and cold-cache rebuilds stay
  unavailable until instrumented; caller-supplied `verifierConfidence` is rejected.

## Consequences

- Workload evidence can now be collected and audited end to end:
  `runCodingVerifier` → `WorkloadEvidenceLedger` → `auditWorkloadLedger`
  → `evaluateWorkload` → `buildWorkloadReport`.
- The harness can be tested end to end on synthetic evidence (a two-family
  workload where one model is good at coding and another at structured tools):
  the memory challenger selects different models per family, while the best
  fixed model cannot.
- Production routing stays legacy-authoritative and `activationAllowed`
  remains `false`.
- Provider-reported exact versions, configured versions and model-version
  provenance from ADR-008 flow into every record.

**Amendment (2026-12-31): typed evidence and one quality observation per trajectory.**

- **Schema validity is not task success.** `EVIDENCE_TYPES` now distinguishes `'schema'`
  (response-contract validity: JSON parse, tool name offered, valid tool arguments,
  non-truncated) and `'tool_execution'` from task-quality evidence. Gateway contract verifiers
  set `evidenceType: 'schema'` on their verification, and `applyLearningEvent` refuses to update
  the task-quality posterior for non-quality evidence types
  (`NON_QUALITY_EVIDENCE_TYPES = ['transport', 'usability', 'schema', 'tool_execution']`).
  A valid tool-call JSON response can no longer raise a model's task-quality posterior.
- **One candidate-task trajectory = one quality observation.**
  `authenticatedOutcomeLearning.learningEventsFromWorkloadEvidence()` now groups authenticated
  request-level records by trajectory (`taskId` + `trajectoryId`) and emits exactly one
  `verification_completed` event per verified trajectory, with the constituent attempt ids in
  `evidenceReferences`. Four requests for one task produce one posterior update, not four.
  Trajectories with mixed candidates or contradictory outcomes are rejected.
- **Verifier reliability is separate from receipt authenticity.** The reliability weight is
  configurable (`AuthenticatedOutcomeLearningOptions.verifierReliability`, default 1 for the
  deterministic coding contract) instead of assuming that a valid HMAC signature means perfect
  measurement reliability.
- Executable regression tests: `tests/learning/authenticatedOutcomeLearning.test.ts`
  (trajectory grouping, 4 requests -> 1 update, contradictory trajectory rejection) and the
  evidence-type gate tests in `tests/learning/`.

## Non-goals

- Running paid inference on a real workload before a cost estimate is approved.
- Using an LLM judge as ground truth.
- Storing raw prompts or completions.
