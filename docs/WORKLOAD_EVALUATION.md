# Verified coding workload evaluation (coding pilot)

This track answers one question: **does A3M's execution memory improve real task
completion?** Not "does it pick a higher-scoring model on a benchmark" — whether
the task was actually solved, as proven by an independent trusted verifier.

The first pilot is **coding only**. Every verified outcome must come from a
signed verifier receipt issued by the trusted coding verifier runner.

| Layer | Module | Purpose |
|---|---|---|
| Task outcome contract | `src/evaluation/workloadContract.ts` | What "solved" means for a task, who verifies it, and what property was tested |
| Verifier receipt | `src/evaluation/verifierReceipt.ts` | Signed, bound record of one real verification run |
| Trusted verifier runner | `src/evaluation/codingVerifier.ts` | Actually runs build/tests/acceptance/regression and signs the receipt |
| Evidence ledger | `src/learning/workloadLedger.ts` | Auditable, replayable, privacy-safe record of each candidate attempt |
| Evaluation harness | `src/benchmark/workloadEvaluation.ts` | Policy comparison on a locked holdout with paired intervals and pre-registered gates |

## 1. Task outcome contract

A contract declares the profile, the verifier identity and version, the exact
property that is verified, and the required criteria.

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

`STRUCTURED_TOOL_WORKLOAD_CONTRACT` still exists for backwards compatibility but
is **not part of the pilot**: the evaluator rejects records whose profile is not
`coding`.

Additional rules:

- The verifier identity and version are recorded on every verification
  (`verifierId`, `verifierVersion`), and `validateWorkloadVerification` rejects a
  verification whose verifier id/version, contract id or `verifiedProperty` does
  not match the contract.
- **No LLM judge is ground truth by default**: `allowLlmJudge` is `false`, and
  `evaluateWorkloadContract` throws if `llmJudgeUsed: true` is claimed.

## 2. The trust boundary: signed verifier receipts

**A verifier identity string is not evidence that a verifier ran.**

`runCodingVerifier()` in `src/evaluation/codingVerifier.ts` is the only
sanctioned path from real work to a verified outcome. It:

1. executes the declared `build`, `test`, `acceptance` and `regression`
   commands via `spawnSync(argv[0], argv.slice(1))` (no shell, so there is no
   shell-injection surface);
2. records each command's exact argv, joined command string, exit code and
   duration;
3. reads the repository base SHA and resulting commit SHA (`git rev-parse HEAD`
   by default);
4. hashes each named test artifact with SHA-256;
5. records environment identity (node, platform, arch, CI flag);
6. signs the receipt with HMAC-SHA256 over the canonical JSON of the payload
   using the verifier secret.

The receipt binds:

- task and candidate identity (`taskId`, `candidateId`, provider/model/version)
- repository base and resulting commit SHA
- verifier implementation identity and version
- build/test/acceptance/regression commands and exit statuses
- environment identity
- test artifact digests
- execution timestamp
- signature

**Only receipts issued by the trusted runner enter the verified-success evidence
set.** `validateVerifierReceipt()` rejects a receipt that is:

- **forged** — signature does not verify under the verifier secret
- **incomplete** — a required command kind is missing, or a field is malformed
- **mismatched** — its taskId / candidateId / verifier id / verifier version do
  not match the task, candidate or contract
- **modified** — any field changed after signing changes the payload, so the
  signature no longer verifies (including modified artifact digests or exit
  codes)

## 3. Evidence ledger

`WorkloadEvidenceRecord` stores, per candidate attempt:

- `recordId`, `taskId`, optional `sessionId`, `profile`, `contractId`
- `provider`, `model`, `modelVersion`, `modelVersionSource` (ADR-008)
- `transport`, `responseUsability`, `taskOutcome` (three separate dimensions)
- `verification` — verifier id/version, verified property, criterion results,
  outcome, evidence note, timestamp, `receiptId` and `receiptDigest`
- `receipt` — the signed verifier receipt this verification was derived from
  (required for any verified outcome)
- `cost` — `actualCostUsd`, `promptTokens`, `completionTokens`,
  `cacheReadTokens`, `cacheWriteTokens`, `cacheMisses`, `coldCacheRebuilds`
- `retries`, `latencyMs`, `timeToSuccessMs`, `modelChangedInSession`,
  `fallbackUsed`

**Privacy:** raw prompts and completions are not stored. The validator rejects
records carrying any of `RAW_CONTENT_FIELDS` (`prompt`, `completion`, `messages`,
`response`, `content`, `text`, …), including nested ones, unless the ledger is
constructed with `allowRawContent: true`.

**Customer control:** `exportAll()` / `exportTo(path)` and `deleteTask(taskId)` /
`deleteAll()`; JSONL persistence when `filePath` is supplied.

**Audit and replay:** `replayWorkloadRecord(record, contract, { receiptSecret })`
re-derives the verification from the stored criteria **and** requires the receipt
to be authentic and bound to the task/candidate.
`auditWorkloadLedger(records, contracts, { receiptSecret })` reports any record
that fails validation, has a forged/missing/unbound receipt, or whose recorded
outcome its criteria do not prove.

## 4. Evaluation harness

`evaluateWorkload(input)` consumes **evidence records** (from a
`WorkloadEvidenceLedger` or an array), never caller-supplied success labels. It:

1. validates and authenticates every record (contract, receipt secret, binding);
   invalid records are listed in `rejectedRecords` and cannot influence anything;
2. rejects records whose profile is not `coding`;
3. ignores duplicate `(task, candidate)` records (`duplicateRecords`) so a task
   cannot inflate sample counts;
4. locks a seeded holdout and compares, on it:

| Policy | What it does |
|---|---|
| `legacy_a3m` | the production selector (`legacySelector` or per-task `legacyChoice`) |
| `best_fixed_model` | one model for everything, chosen on training tasks only |
| `memory_challenger` | the memory challenger (`selectWithMemoryChallenger`), measured on the tasks it decided itself |
| `memory_plus_fallback` | memory, falling back to legacy when it cannot decide |
| `oracle` | diagnostic upper bound, never deployable |

Per policy it reports verified success, cost per verified success, total cost,
fallback rate, selection coverage, selection counts, cache telemetry,
model-changes-in-session, mean time-to-success, and paired 95% confidence
intervals for the lift over the best fixed model and over the legacy selector.

Unverified outcomes are excluded from the verified-success denominator, and a
transport failure is never counted as a task failure.

### Session-aware cost

- Per-record cost includes `actualCostUsd`, `promptTokens`, `completionTokens`,
  and (when reported) `cacheReadTokens`, `cacheWriteTokens`, `cacheMisses`,
  `coldCacheRebuilds`.
- A **missing cost is never treated as zero**: if any observed trial lacks a
  cost, `costMeasurementComplete` is false and `costPerVerifiedSuccessUsd` is
  `null`, so the cost gate becomes `insufficient_evidence` instead of a
  spuriously perfect result.
- **Missing cache telemetry is reported as unavailable** (`null`), never `0`.
- `modelChangedInSession` and `fallbackUsed` counts are reported per policy,
  and `meanTimeToSuccessMs` gives completion time.

### Pre-registration

There is **no default** pre-registration. Criteria must be created with
`createWorkloadPreregistration(...)`, which records a real registration timestamp
and a SHA-256 hash of the payload, and the object must be passed into
`evaluateWorkload({ preregistration })`:

```ts
const preregistration = createWorkloadPreregistration({
  primarySuccessMetric: 'lift_over_best_fixed_model', // or 'lift_over_legacy_a3m'
  minPrimaryLift: 0,
  minPrimaryLiftLowerBound: 0,
  maxCostRatioVsBestFixedModel: 1.25,
  minHoldoutTasks: 20,
  registeredAt: '2026-12-29T00:00:00.000Z',
  registeredBy: 'subho',
});
```

Missing pre-registration, a non-real (e.g. 1970) registration timestamp, or a
hash that does not match the payload all produce `insufficient_evidence`.

The gate:

- requires the pre-registered primary lift **and** its paired 95% interval
  lower bound to clear the registered threshold;
- requires the memory policy to have decided at least half the holdout itself;
- requires complete cost measurement on both sides and the cost ratio within
  bound;
- requires the production comparator (`legacy_a3m`) to have been evaluated and to
  have passed before `canaryAllowed` can be true;
- always returns `activationAllowed: false`.

### Cost estimate before any spend

`estimateWorkloadCost(taskCount, candidatesPerTask, averageCostPerCallUsd)`
returns the expected spend, or `null` when the per-call cost is unknown.
**No paid inference is run by this harness.**

## Running the trusted verifier from the CLI

`a3m-router workload verify` runs `runCodingVerifier` for one task and candidate, signs the
receipt, derives the verification from the receipt's exit codes, and records the evidence record:

```bash
a3m-router workload verify \
  --task-id task-1 \
  --provider acme --model coder --model-version 1 \
  --repo /path/to/repo \
  --base-sha "$(git rev-parse HEAD~1)" --result-sha "$(git rev-parse HEAD)" \
  --build "npm run build" \
  --test "npx vitest run tests/" \
  --acceptance "node eval/check_golden_routes.js" \
  --regression "npx vitest run test/" \
  --out-dir ~/.a3m-router/pilot \
  --receipt-secret "$A3M_VERIFIER_RECEIPT_SECRET"
```

- Commands are argv arrays separated by whitespace, or a JSON array of strings
  (e.g. `'["npm","run","build"]'`). They are executed without a shell.
- The receipt is written to `<out-dir>/receipts/<receiptId>.json` and the evidence record is
  appended to `<out-dir>/workload-evidence.jsonl`.
- The receipt secret can be passed with `--receipt-secret` or `A3M_VERIFIER_RECEIPT_SECRET`.
- `--json` prints the scorecard as JSON (task, candidate, repository base/result SHA, verifier,
  per-command exit codes, outcome, receipt/evidence paths, cost `null` because the verifier
  measures no provider cost).

### Auditing a model: the AI coding model audit report

`a3m-router workload report --file <evidence.jsonl> [--receipt-secret S] [--json]` turns
audited workload evidence into a reproducible report that answers:

1. **Which model actually completed each task?** (`tasks[].completedBy`)
2. **Which model passed the independent acceptance and regression checks?**
   (per-attempt criterion table: `build_succeeds`, `tests_pass`,
   `independent_acceptance`, `no_regression`, with verifier id/version and receipt id)
3. **What was the total cost per passing task?** (`byCandidate[].costPerVerifiedSuccessUsd`,
   `null` when any attempt's cost is missing)
4. **How much did retries, model switches and cache misses cost?** (`costDrivers`: retries,
   modelSwitches, fallbacks, cache read/write tokens, cache misses, cold-cache rebuilds,
   cost of attempts with retries, cost of attempts after a model switch)
5. **Did a cheaper model reduce quality or increase completion time?**
   (`cheaperModelComparison`: cheapest vs highest-success candidate, with `reducedQuality`
   and `increasedCompletionTime`, `null` when either side is unavailable)
6. **Is there enough evidence to recommend a different model?** (`recommendation`)

The recommendation compares a candidate against the **incumbent baseline** (`--baseline
<candidateId>`; when omitted, the candidate with the most verified outcomes). It is made only when:
- at least two candidates have verified outcomes,
- at least `--min-shared-tasks` (default 20) tasks have verified outcomes for both the
  candidate and the baseline,
- the paired 95% bootstrap **lower bound** of the verified-success lift is above zero, and
- the cost ratio is at most `--max-cost-ratio` (default 1.25).

Otherwise the recommendation is `no_change` or `insufficient_evidence`, with the reason stated.

The report always lists its own `limitations` (excluded records, missing costs, missing cache
telemetry, tasks with only unverified attempts, insufficient evidence for a recommendation).
A record that fails validation or receipt authentication is excluded and never counted.

Example on the dogfood ledger produced by `run_dogfood.mjs`:

```bash
node dist/cli.js workload report \
  --file ~/.a3m-router/pilot/workload-evidence.jsonl \
  --receipt-secret "$A3M_VERIFIER_RECEIPT_SECRET" \
  --json
```

With a single candidate, the report correctly returns
`recommendation.action = "insufficient_evidence"` and cost fields as `null` when no provider
cost was measured.

### Dogfood pilot

`examples/coding-pilot/run_dogfood.mjs` runs the full pilot loop against this repository:

```bash
npm run build
node examples/coding-pilot/run_dogfood.mjs [--repo DIR] [--out-dir DIR]
```

It verifies HEAD against its parent commit with:

| Command kind | Command |
|---|---|
| build | `npm run build` |
| test | `npx vitest run tests/` |
| acceptance | `node eval/check_golden_routes.js` |
| regression | `npx vitest run test/` |

then audits the ledger and prints the scorecard. No model inference is run and no external API is
called.

## Running the harness

```ts
import { evaluateWorkload, createWorkloadPreregistration } from 'adaptive-memory-multi-model-router';

const result = await evaluateWorkload({
  tasks,
  evidence: ledger.list(),
  receiptSecret: process.env.A3M_VERIFIER_RECEIPT_SECRET,
  preregistration: createWorkloadPreregistration({ ... }),
});
console.log(result.gates.verdict, result.byPolicy);
```

## Tests

- `tests/evaluation/workloadContract.test.ts` — contract profiles, validation,
  outcome derivation, verifier identity/version, property scoping, LLM-judge
  default.
- `tests/evaluation/verifierReceipt.test.ts` — canonical JSON, signing,
  verification, forged/incomplete/mismatched/modified receipts, real command
  execution, artifact digests, verification↔receipt binding.
- `tests/learning/workloadLedger.test.ts` — record validation, receipt
  requirement, raw-content rejection, persistence, export, deletion, audit,
  replay.
- `tests/benchmark/workloadEvaluation.test.ts` — locked holdout, memory
  challenger discrimination, unverified exclusion, coding-only profile,
  adversarial trust-boundary tests (fabricated outcomes, modified verification,
  modified artifact digest, incomplete criteria, unavailable cost/cache,
  duplicate tasks), pre-registration enforcement, legacy comparator, determinism.
