# Verified workload evaluation (V4 PR 3)

This track exists to answer one question: **does A3M's execution memory improve
real task completion?** Not "does it pick a higher-scoring model on a
benchmark" — whether the task was actually solved, as proven by an independent
verifier.

It consists of three layers:

| Layer | Module | Purpose |
|---|---|---|
| Task outcome contract | `src/evaluation/workloadContract.ts` | What "solved" means for a task, who verifies it, and what property was tested |
| Evidence ledger | `src/learning/workloadLedger.ts` | Auditable, replayable, privacy-safe record of each candidate attempt |
| Evaluation harness | `src/benchmark/workloadEvaluation.ts` | Policy comparison on a locked holdout with paired intervals and pre-registered gates |

## 1. Task outcome contract

A contract declares the profile, the verifier identity and version, the exact
property that is verified, and the required criteria.

Two built-in profiles:

- **`coding`** — `CODING_WORKLOAD_CONTRACT` (`workload/coding/build-and-tests`)
  - verifier: `workload-coding-verifier@1` (kind: `deterministic`)
  - verified property: `build_and_tests_pass`
  - required criteria: `build_succeeds`, `tests_pass`, `independent_acceptance`,
    `no_regression`
- **`structured_tool`** — `STRUCTURED_TOOL_WORKLOAD_CONTRACT`
  (`workload/structured_tool/schema-and-postconditions`)
  - verifier: `workload-structured-tool-verifier@1` (kind: `schema`)
  - verified property: `tool_call_schema_and_postconditions`
  - required criteria: `tool_selection`, `arguments_schema_valid`,
    `tool_execution_succeeded`, `postconditions_met`

Outcome derivation (`evaluateWorkloadContract`):

- any required criterion **failed** → `failure`
- every required criterion **passed** → `success`
- anything else (some required criteria not evaluated) → `unverified`

A missing criterion is "not evaluated" — never a pass and never a failure.
Optional criteria are reported but never decide the outcome.

Additional rules:

- The recorded outcome is **derived** from the criteria; a caller cannot supply
  it.
- The verifier identity and version are recorded on every verification
  (`verifierId`, `verifierVersion`), and `validateWorkloadVerification` rejects a
  verification whose verifier id/version, contract id or `verifiedProperty` does
  not match the contract.
- **No LLM judge is ground truth by default**: both profiles have
  `allowLlmJudge: false`, and `evaluateWorkloadContract` throws if
  `llmJudgeUsed: true` is passed for such a contract.

## 2. Evidence ledger

`WorkloadEvidenceRecord` stores, per candidate attempt:

- `recordId`, `taskId`, `profile`, `contractId`
- `provider`, `model`, `modelVersion`, `modelVersionSource` (see ADR-008)
- `transport`, `responseUsability`, `taskOutcome` (three separate dimensions)
- `verification` — verifier id/version, verified property, criterion results,
  outcome, evidence note, timestamp
- `cost` (`actualCostUsd`, `promptTokens`, `completionTokens`)
- `retries`, `latencyMs`, `timeToSuccessMs`

**Privacy:** raw prompts and completions are not stored. The validator rejects
records carrying any of `RAW_CONTENT_FIELDS` (`prompt`, `completion`, `messages`,
`response`, `content`, `text`, …), including nested ones, unless the ledger is
constructed with `allowRawContent: true`.

**Customer control:** `exportAll()` / `exportTo(path)` and `deleteTask(taskId)` /
`deleteAll()`; JSONL persistence when `filePath` is supplied.

**Audit and replay:** `replayWorkloadRecord(record, contract)` re-derives the
verification from the stored criteria, and `auditWorkloadLedger(records, contracts)`
reports any record whose recorded outcome its criteria do not prove.

## 3. Evaluation harness

`evaluateWorkload(input)` compares, on a locked seeded holdout and the same
candidate pool:

| Policy | What it does |
|---|---|
| `legacy_a3m` | the production selector (`legacySelector` or per-task `legacyChoice`) |
| `best_fixed_model` | one model for everything, chosen on training tasks only |
| `memory_challenger` | the memory challenger (`selectWithMemoryChallenger`), measured on the tasks it decided itself |
| `memory_plus_fallback` | memory, falling back to legacy when it cannot decide |
| `oracle` | diagnostic upper bound, never deployable |

Per policy it reports verified success, cost per verified success, total cost,
fallback rate, selection coverage, selection counts and paired 95% confidence
intervals for the lift over the best fixed model and over the legacy selector.

Unverified outcomes are excluded from the verified-success denominator, and a
transport failure is never counted as a task failure.

### Pre-registration

Thresholds come from a `WorkloadPreregistration` that is passed in before the
holdout is looked at:

```ts
const preregistration = {
  primarySuccessMetric: 'lift_over_best_fixed_model', // or 'lift_over_legacy_a3m'
  minPrimaryLift: 0,
  minPrimaryLiftLowerBound: 0,
  maxCostRatioVsBestFixedModel: 1.25,
  minHoldoutTasks: 20,
  registeredAt: '2026-12-29T00:00:00.000Z',
  registeredBy: 'subho',
};
```

The gate:

- requires the pre-registered primary lift **and** its paired 95% interval
  lower bound to clear the registered threshold;
- requires the memory policy to have decided at least half the holdout itself;
- requires the cost-per-verified-success ratio to be within the registered bound;
- requires the production comparator (`legacy_a3m`) to have been evaluated and to
  have passed before `canaryAllowed` can be true;
- always returns `activationAllowed: false`.

### Cost estimate before any spend

`estimateWorkloadCost(taskCount, candidatesPerTask, averageCostPerCallUsd)`
returns the expected spend, or `null` when the per-call cost is unknown. **No
paid inference is run by this harness.** The contract and harness are evaluated
from recorded evidence only.

## Running the harness

```ts
import { evaluateWorkload } from 'adaptive-memory-multi-model-router';

const result = await evaluateWorkload({ tasks, outcomes, preregistration });
console.log(result.gates.verdict, result.byPolicy);
```

## Tests

- `tests/evaluation/workloadContract.test.ts` — 25 tests (profiles, validation,
  outcome derivation, verifier identity/version, scoping, LLM-judge default).
- `tests/learning/workloadLedger.test.ts` — 19 tests (validation, raw-content
  rejection, persistence, export, deletion, audit, replay).
- `tests/benchmark/workloadEvaluation.test.ts` — 14 tests (holdout split,
  memory challenger win, unverified exclusion, transport failure, legacy
  comparator, preregistered thresholds, determinism, cost estimate, safety).
