# Verified coding workload evaluation (coding pilot)

This track answers one question: **does A3M's execution memory improve real task
completion?** Not "does it pick a higher-scoring model on a benchmark" — whether
the task was actually solved, as proven by an independent trusted verifier.

The first pilot is **coding only**. Every verified outcome must come from a
signed verifier receipt issued by the trusted coding verifier runner under a
locked verifier policy.

| Layer | Module | Purpose |
|---|---|---|
| Task outcome contract | `src/evaluation/workloadContract.ts` | What "solved" means for a task, who verifies it, and what property was tested |
| Verifier policy | `src/evaluation/verifierPolicy.ts` | Locked manifest of the approved commands, suite identities, artifacts and environment |
| Verifier receipt | `src/evaluation/verifierReceipt.ts` | Signed, bound record of one real verification run |
| Trusted verifier runner | `src/evaluation/codingVerifier.ts` | Actually runs the policy's commands in an isolated worktree and signs the receipt |
| Evidence ledger | `src/learning/workloadLedger.ts` | Auditable, replayable, privacy-safe record of each candidate attempt |
| Evaluation harness | `src/benchmark/workloadEvaluation.ts` | Policy comparison on a locked holdout with paired intervals and pre-registered gates |
| Audit report | `src/benchmark/workloadReport.ts` | The AI Coding Model Audit report |

## 1. Task outcome contract

**`coding`** — `CODING_WORKLOAD_CONTRACT` (`workload/coding/build-and-tests`)

- verifier: `workload-coding-verifier@1` (kind: `deterministic`)
- verified property: `build_and_tests_pass`
- required criteria: `build_succeeds`, `tests_pass`, `independent_acceptance`,
  `no_regression`

Outcome derivation (`evaluateWorkloadContract`):

- any required criterion **failed** → `failure`
- every required criterion **passed** → `success`
- anything else (some required criteria not evaluated) → `unverified`

A missing criterion is "not evaluated" — never a pass and never a failure. The
recorded outcome is **derived** from the criteria; a caller cannot supply it.
An LLM judge is never ground truth by default (`allowLlmJudge: false`).

`STRUCTURED_TOOL_WORKLOAD_CONTRACT` remains exported for compatibility but is
**not part of the pilot**: the evaluator and the report reject records whose
contract is not the coding contract.

## 2. The trust boundary: locked policy + signed verifier receipt

**A verifier identity string is not evidence that a verifier ran.**

### Verifier policy (`verifierPolicy.ts`)

A versioned manifest that fixes, before evaluation:

- verifier identity and version
- the exact approved `argv` for **build**, **test**, **acceptance** and **regression**
- acceptance and regression suite identity (path + SHA-256)
- required artifact paths and their expected SHA-256 digests
- approved environment constraints (`platform`, `arch`, `nodeMajor`)
- dependency paths to expose in the isolated worktree (e.g. `node_modules`)
- creation time, lock time and `digest` (SHA-256 of the canonical payload)

```bash
# lock a policy manifest (adds locked=true, lockedAt and the digest)
a3m-router workload policy lock --file policy.json
# validate a locked policy and print its digest
a3m-router workload policy validate --file policy.json
```

A policy must be **locked** before it can be used. Any modification after locking
changes the payload and invalidates the digest.

### Trusted verifier runner (`codingVerifier.ts → runCodingVerifier`)

It:

1. refuses caller-supplied commands: the commands come from the locked policy;
2. validates the policy, environment constraints and receipt secret;
3. checks the repository state: `HEAD` must equal `resultSha`, `baseSha` must
   be a commit and an ancestor of `resultSha`, and the working tree must be
   clean;
4. creates an **isolated temporary git worktree** at `resultSha` (the candidate
   checkout is not the execution boundary), links dependencies named by the
   policy, and runs the approved commands there; commands are spawned as an argv
   array, never through a shell;
5. passes the commands a **restricted environment** (`VERIFIER_ENV_ALLOWLIST`
   only, minus `VERIFIER_ENV_DENY_PATTERNS`): the HMAC signing secret
   (`A3M_VERIFIER_RECEIPT_SECRET`) and provider API keys are never forwarded;
6. verifies the acceptance/regression suite digests and the required artifact
   digests against the policy;
7. signs the receipt **in the parent process** (the signing secret is never
   visible to the commands).

The receipt binds: task and candidate identity, `trajectoryId`, the exact
`attemptIds`, repository base/result commit SHA, verifier id/version, the
policy digest, commands and exit codes, environment identity, artifact digests,
execution timestamp and the HMAC-SHA256 signature.

**Only receipts that validate are accepted.** Forgery, missing command kinds,
mismatched task/candidate/trajectory/attempts/verifier, modified exit codes or
artifact digests, and modified suite files are all rejected.

### CLI

```bash
# verify one candidate trajectory under a locked policy (secret from env only)
A3M_VERIFIER_RECEIPT_SECRET=... a3m-router workload verify \
  --policy policy.json \
  --task-id task-1 --provider acme --model coder --model-version 1 \
  --repo /path/to/repo --base-sha "$(git rev-parse HEAD~1)" \
  --trajectory-id trajectory:task-1:acme/coder@1 \
  --out-dir ~/.a3m-router/pilot
```

`--build`, `--test`, `--acceptance` and `--regression` are **not accepted** from
the command line any more: the approved commands come from the locked policy.
The receipt secret is read from `A3M_VERIFIER_RECEIPT_SECRET` only — never from
a command-line argument.

The command writes `<out-dir>/receipts/<receiptId>.json` and appends one
evidence record per bound attempt id to `<out-dir>/workload-evidence.jsonl`.

## 3. Evidence ledger

`WorkloadEvidenceRecord` stores, per candidate attempt:

- `recordId`, `taskId`, `trajectoryId` (one candidate's attempt at one logical
  task; a trajectory may contain several requests), optional `sessionId`
- `provider`, `model`, `modelVersion`, `modelVersionSource` (ADR-008)
- `transport`, `responseUsability`, `taskOutcome` (three separate dimensions)
- `verification` — verifier id/version, verified property, criterion results,
  outcome, evidence note, timestamp, `receiptId`, `receiptDigest`
- `receipt` — the signed verifier receipt this verification was derived from
  (required for any verified outcome)
- `cost` — `actualCostUsd`, `promptTokens`, `completionTokens`,
  `cacheReadTokens`, `cacheWriteTokens`, `cacheMisses`, `coldCacheRebuilds`
- `retries`, `latencyMs`, `agentStartedAt`, `agentCompletedAt`,
  `verifierStartedAt`, `verifierCompletedAt`, `timeToSuccessMs`,
  `modelChangedInSession`, `fallbackUsed`

**Privacy:** raw prompts and completions are not stored. Records carrying any
of `RAW_CONTENT_FIELDS` (including nested ones) are rejected unless the ledger
is constructed with `allowRawContent: true`.

**Customer control:** `exportAll()` / `exportTo(path)`, `deleteTask(taskId)` /
`deleteAll()`, optional JSONL persistence.

**Audit and replay:** `replayWorkloadRecord(record, contract, { receiptSecret })`
checks both the criteria→outcome derivation and the receipt authenticity/binding.
`auditWorkloadLedger(records, contracts, { receiptSecret })` reports any record
that fails either.

## 4. Evaluation harness

`evaluateWorkload({ tasks, evidence, receiptSecret, preregistration, ... })`
consumes **evidence records only** (never caller-supplied labels). It:

1. validates and authenticates every record; invalid ones are listed in
   `rejectedRecords` and cannot influence anything;
2. rejects non-coding profiles;
3. ignores duplicate `(task, candidate)` records (`duplicateRecords`);
4. locks a seeded holdout and compares `legacy_a3m`, `best_fixed_model`,
   `memory_challenger` (selected-only), `memory_plus_fallback` (total impact)
   and `oracle` (diagnostic only);
5. reports verified success, cost per verified success, total cost, fallback
   rate, selection coverage, cache telemetry, model changes in session, mean
   time-to-success, and paired 95% bootstrap intervals for lift.

Unverified outcomes are excluded from the verified-success denominator; a
transport failure is never counted as a task failure.

**Pre-registration is mandatory** for the harness: create it with
`createWorkloadPreregistration(...)` (real registration timestamp + SHA-256 hash)
and pass it as `preregistration`. Missing, epoch-dated or hash-mismatched
pre-registration yields `insufficient_evidence`.

## 5. AI Coding Model Audit report

`a3m-router workload report --file <evidence.jsonl> --preregistration <file> [--json]`
(or `buildWorkloadReport(...)`) turns the audited evidence into a report that
answers:

1. **Which model actually completed each task?** (`tasks[].completedBy`)
2. **Which model passed the independent acceptance and regression checks?**
   (per-trajectory criterion table, verifier id/version, receipt id)
3. **What was the total cost per passing task?**
   (`byCandidate[].costPerVerifiedSuccessUsd`)
4. **How much did retries, model switches and prompt-cache misses cost?**
   (`costDrivers`)
5. **Did a cheaper model reduce quality or increase completion time?**
   (`cheaperModelComparison`)
6. **Is there enough evidence to recommend a different model?** (`recommendation`)

### Trajectory-level accounting (request ≠ completed task)

Request-level evidence records are grouped into **candidate-task trajectories**
first:

- one trajectory = one candidate's attempt at one task, possibly containing many
  provider requests, retries or tool calls (`trajectoryId`);
- the trajectory's cost is the sum of all its requests;
- the trajectory's outcome is a single verified outcome — a candidate that needed
  four requests for one task counts as **one** success, not four;
- contradictory outcomes or mixed identities inside a trajectory are excluded;
- a repeated record (`recordId` already seen) is ignored (`duplicateRecords`) so
  it cannot inflate task counts or cost;
- a receipt must bind exactly the attempts of its trajectory (`attemptIds`).

Per-candidate metrics are reported separately: unique tasks, trajectories,
request attempts, verified successful tasks, verified failed tasks, unverified
tasks, total trajectory cost, cost per verified successful task, retry/fallback
counts, model switches in session, cache totals, mean per-request latency, mean
agent completion time and mean verifier time.

### Pre-registration of the comparison

The incumbent and the primary challenger are declared in a pre-registration
(`createWorkloadReportPreregistration`) with a registration timestamp, a hash and
the acceptance criteria:

```ts
const preregistration = createWorkloadReportPreregistration({
  incumbentCandidateId: 'acme/current@1',
  primaryChallengerCandidateId: 'acme/challenger@1',
  minSharedTasks: 20,
  minLiftLowerBound: 0,
  maxCostRatio: 1.25,
  registeredAt: '2026-12-29T00:00:00.000Z',
  registeredBy: 'subho',
});
```

The recommendation is made **only** for the pre-registered primary challenger
against the explicit incumbent, using exactly the same matched task ids for
quality and cost:

- the paired 95% interval lower bound of the verified-success lift must exceed
  `minLiftLowerBound`;
- the challenger/incumbent mean trajectory-cost ratio on the same matched tasks
  must be at most `maxCostRatio`;
- missing cost on either side → cost comparison unavailable → no positive
  recommendation (`insufficient_evidence`);
- every other candidate is reported only as an **exploratory comparison** (the
  note says so; no multiple-comparison correction, never used to select a
  winner);
- the minimum shared task count is a **floor, not a power guarantee**: the
  report includes a sample-size planning estimate
  (`requiredSharedTasksForPower`, a normal approximation) and prints that it is
  not a power guarantee.

### Honest timing and telemetry

- `agentStartedAt` / `agentCompletedAt` are the only source for agent completion
  time; verifier command duration is never substituted. When absent, the value is
  reported as unavailable.
- `verifierStartedAt` / `verifierCompletedAt` give verifier runtime separately.
- Per-request latency is reported separately.
- Cache read/write tokens are recorded when supplied; cache misses and
  cold-cache rebuilds stay `null` (unavailable) until instrumentation supplies
  them — never zero.
- Caller-supplied `verifierConfidence` is rejected.

## Decision-policy tournament over workload evidence

`a3m-router workload policy-tournament --file <evidence.jsonl> [--json]
[--holdout-fraction N] [--split-mode grouped|chronological_grouped]
[--seed N] [--bootstrap-samples N]` replays a workload evidence ledger
through the decision-policy tournament (`src/benchmark/workloadPolicyTournament.ts`,
ADR-013 step 6, ADR-015). Records are validated against their verifier contracts
first; records that fail validation are reported as issues (exit code 1).
Unverified or partial trajectories are excluded from the tournament by design.
The command reads the verifier receipt secret from
`A3M_VERIFIER_RECEIPT_SECRET`.

## Tests

- `tests/evaluation/workloadContract.test.ts` — contract profiles, validation,
  outcome derivation, verifier identity/version, property scoping, LLM-judge
  default.
- `tests/evaluation/verifierReceipt.test.ts` — verifier policy lock/validate,
  canonical JSON, signing/verification, forged/incomplete/mismatched/modified
  receipts, repository state checks (HEAD, ancestry, dirty tree), isolated
  worktree execution, environment isolation (no secret/API keys), suite/artifact
  digests, verification↔receipt binding.
- `tests/learning/workloadLedger.test.ts` — record validation, receipt
  requirement, trajectory/attempt binding, raw-content rejection, persistence,
  export, deletion, audit, replay.
- `tests/benchmark/workloadEvaluation.test.ts` — locked holdout, memory
  challenger discrimination, unverified exclusion, coding-only profile,
  adversarial cases, pre-registration enforcement, legacy comparator,
  determinism.
- `tests/benchmark/workloadPolicyTournament.test.ts` — trajectory grouping,
  cost summing, exclusion criteria, task building and tournament runs.
- `tests/benchmark/workloadReport.test.ts` — trajectory accounting, duplicates,
  matched comparisons, explicit incumbent/challenger pre-registration, timing,
  cache/cost unavailable handling, power planning, markdown formatting.
- `tests/tools/workloadCli.test.ts` — `workload policy lock/validate`,
  `workload verify` (policy-based, env-only secret), `workload audit`,
  `workload import`, `workload report`, `workload policy-tournament`.

## Dogfood pilot

```bash
A3M_VERIFIER_RECEIPT_SECRET=... node examples/coding-pilot/run_dogfood.mjs
```

The runner builds and locks a policy for this repository, verifies `HEAD`
against its parent with build, `vitest tests/`, the golden-route acceptance
check and `vitest test/`, audits the ledger and prints the scorecard.
`A3M_VERIFIER_RECEIPT_SECRET` is required (there is no default secret).
