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

## Consequences

- Workload evidence can now be collected and audited end to end:
  `evaluateWorkloadContract` → `WorkloadEvidenceLedger` → `auditWorkloadLedger`
  → `evaluateWorkload`.
- The harness can be tested end to end on synthetic evidence (a two-family
  workload where one model is good at coding and another at structured tools):
  the memory challenger selects different models per family, while the best
  fixed model cannot.
- Production routing stays legacy-authoritative and `activationAllowed`
  remains `false`.
- Provider-reported exact versions, configured versions and model-version
  provenance from ADR-008 flow into every record.

## Non-goals

- Running paid inference on a real workload before a cost estimate is approved.
- Using an LLM judge as ground truth.
- Storing raw prompts or completions.
