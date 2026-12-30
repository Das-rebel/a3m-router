# LLMRouterBench offline outcome-table adapter

Date: 2026-12-27
Code:
- `scripts/llmrouterbench_outcome_table.mjs` (`npm run bench:llmrouterbench:outcomes`)
- `src/benchmark/llmRouterBenchAdapter.ts`
- `eval/run_llmrouterbench_eval.js` (`npm run eval:llmrouterbench`)
- Tests: `test/llmRouterBenchAdapter.test.ts`, `tests/tools/llmRouterBenchEvalCli.test.ts`

**Status:** adapter implemented and validated locally on the public LLMRouterBench release.
No paid inference was run.
This evaluates routing policies on pre-recorded LLM outputs from a common candidate pool.
It does **not** produce an official leaderboard result.

## Source and extraction

- Repository: https://github.com/ynulihao/LLMRouterBench (MIT)
- Dataset: https://huggingface.co/datasets/NPULH/LLMRouterBench, release `bench-release.tar.gz`
  (1,283,503,080 bytes)
- The extractor streams the tar.gz in memory and writes only:
  - outcome rows: `dataset, split, model, taskIndex, score, costUsd, promptTokens,
    completionTokens, hasPrediction`
  - task rows: `dataset, split, taskIndex, taskSignature` (derived features + SHA-256 prompt fingerprint)
- **Never written or printed:** prompt, prediction, raw_output, origin_query, ground_truth,
  credentials.
  There are no prompt/completion strings in the outcome table or task rows.

Extraction command and result (full local release):
```
node scripts/llmrouterbench_outcome_table.mjs --tarball /tmp/llmrouterbench.tar.gz \
  --out /tmp/llmrb_outcomes.jsonl --tasks-out /tmp/llmrb_tasks.jsonl \
  --summary /tmp/llmrb_summary.json --pretty
```
```
filesParsed: 700
malformedFiles: 0
recordsSeen: 548059
outcomeRows: 548059
tasks: 27203
datasets: 27 (dataset/split groups)
models: 40
```

## Score semantics

- `score === 1` -> `verified_success` (verifier `llmrouterbench-official-scorer@bench-release`, kind `exact`, score 1)
- `score === 0` -> `verified_failure` (score 0)
- `0 < score < 1` -> `unverified` (partial score retained in `verifier.score`, never rounded to success/failure)
- missing score -> `unverified` (never a failure)

Provenance: `llmrouterbench://bench-release/<dataset>/<split>`, reference `task:<index>`.
Every outcome is evaluation-only; no LLMRouterBench row may enter A3M memory or calibration.

## Candidate coverage

`selectLlmRouterBenchSlice(rows, {dataset, split, models?})` requires **identical candidate
coverage**: a model missing any task in the slice is dropped and reported with its missing task
indices (`droppedModels`).
Missing outcomes are never imputed.
The adapter also enforces this in the
tournament bridge (one episode per task/repeat carrying attempts for every complete model).

## API

- `candidateIdForLlmRouterBenchModel(model)` -> `llmrouterbench/<sanitised-model>@unknown`
- `selectLlmRouterBenchSlice`
- `scoreToVerification(score, ctx)` / `outcomeRowToTaskOutcome(row, timestamp)`
- `summarizeLlmRouterBenchSlice` / `formatLlmRouterBenchSummary` — per-model accuracy, mean score,
  total cost, cost per verified success; random expected accuracy, best single model, oracle
  accuracy and oracle gap; coverage.
- `buildLlmRouterBenchEnvelope` — `BenchmarkSourceManifest` (repo licence MIT, dataset
  per-dataset terms, `evaluationOnly: true`, dataset hash), `CandidatePoolManifest`,
  `BenchmarkRun`.
- `runLlmRouterBenchTournament` — runs the all-candidate tournament in
  `src/benchmark/modelTournament.ts` over the slice.
- CLI:
  ```
  npm run eval:llmrouterbench -- --outcomes /tmp/llmrb_outcomes.jsonl \
    --tasks /tmp/llmrb_tasks.jsonl --dataset aime --split hybrid --repeats 1
  ```

## Historical-model baseline (run timestamps)

LLMRouterBench timestamps every model's run in the result filename, so the offline table has a real
temporal dimension. The adapter uses it to build a **historical-model baseline**: for each task,
the model that had already solved that task **in an earlier run** than the slice's evaluation
moment (the latest recorded run).

- `buildLlmRouterBenchHistoricalBaseline(rows, { dataset, split })` returns the task → candidate
  mapping, the evaluation cutoff, the unmapped tasks and the contributing models.
- Runs without a timestamp cannot be ordered historically, so they are never eligible as
  historical solvers.
- The baseline is deliberately *not* the oracle: the oracle picks the best model per task, the
  historical baseline picks the **earliest** verified solver per task.
- Because it uses each task's own outcome history, it is a **reference**, not a production
  baseline. It reaches 1.0000 on every measured slice by construction, so it is used to
  distinguish "no evidence yet" from "no improvement", not as a target to beat.

## Gate semantics: backoff trials cannot be laundered into a pass

A memory policy that cannot decide falls back to another policy's choice (legacy selector, then
the historical model). Counting those trials as the memory policy's own outcomes let a policy that
*never selected anything* inherit the fallback's score and produce a `pass` verdict.

The gate therefore measures memory policies on the tasks where the policy itself chose:

- `selectedTrials`, `selectedVerifiedSuccesses`, `selectedVerifiedFailures`,
  `selectedVerifiedSuccessRate`, `selectedCostPerVerifiedSuccessUsd` — backoff trials excluded,
  with **no** fallback to the backoff-inflated overall rate.
- `uniqueSelectedTasks`, `uniqueSelectedTasksWithVerifiedOutcome`, `selectionCoverage` — distinct
  decided tasks and their coverage of the complete holdout. Repeated trials of one task cannot
  inflate the count.
- `comparisonVsGlobalBaseline` / `comparisonVsHistoricalModel` — same-task comparisons restricted
  to the tasks the policy itself chose, so a policy is never credited for tasks it declined.
- `comparisonVsLegacyFullWorkload` — the memory policy **including its fallbacks** against the
  legacy A3M selector over the same complete holdout: the total policy impact, kept separate
  from the selected-only efficacy diagnostic.
- A policy with no selection of its own cannot pass, and a policy that decides on too few tasks
  (`gates.minSelectedTasks`, `gates.minSelectedTaskCoverage`) yields `insufficient_evidence`.

### Decisions the gate makes

| Criterion | Decided by | Blocking |
|---|---|---|
| `holdout_size` | holdout task count | yes |
| `memory_selection_coverage` | distinct decided tasks and holdout coverage | yes |
| `memory_verified_success_rate` | selected-only rate | yes |
| `lift_over_global_baseline` | **lower bound of the 95% paired interval** | yes |
| `lift_over_historical_model` | diagnostic only | **no** (ADR-003) |
| `lift_vs_legacy_a3m_full_workload` | lower bound of the interval, when a legacy selector was supplied | yes (when available) |
| `cost_per_verified_success_ratio_vs_global_baseline` | same-task costs | yes |
| `oracle_gap` | matched task set | yes |

A positive point estimate whose interval crosses the threshold does **not** pass, and a missing
interval yields `insufficient_evidence`. A canary additionally requires the production comparator
to have been evaluated and to have passed.

### Two evaluation perspectives

- **Selected-only efficacy** — `hybrid_memory` measured on the tasks it decided, versus
  `global_baseline` on the same tasks. `fallbackRate` and `selectionCoverage` describe how much
  of the holdout that actually is.
- **Total policy impact** — `memory_plus_fallback` (the memory policy including its fallbacks,
  so `selectionCoverage = 1`, `fallbackRate = 0`) versus `legacy_a3m` over the complete holdout.
  This is the policy a rollout would actually install.

Both report verified success, cost per verified success, total cost, fallback rate, selection
coverage and a paired confidence interval. See ADR-007 for the full contract.

## Heterogeneous pools (combining slices)

A single slice of one dataset is a homogeneous corpus: every task shares a structural key
(intent, language, mode, risk, tools), so evidence retrieval has nothing to discriminate on and a
task-conditioned router degenerates into a single-model router.

`combineLlmRouterBenchSlices(rows, tasks, slices, labels)` merges several slices into one pool.
Tasks are re-indexed so indices from different slices cannot collide, and task signatures (and
therefore fingerprints) are preserved so retrieval can still tell the slices apart. Pass
`combineSlices` on `RunLlmRouterBenchTournamentInput` to run the tournament over the pool.

Measured effect (success objective, same-task lift over the training-best single model):

| Pool | Tasks | Models | global | memory | lift | 95% CI | cost ratio | distinct picks |
|---|---:|---:|---:|---:|---:|---|---:|---:|
| all five slices | 2199 | 20 | 0.6523 | 0.6777 | +0.0184 | [−0.0103, 0.0460] | 0.86 | 7 |
| four slices | 2139 | 20 | 0.6554 | 0.6842 | +0.0213 | [0.0047, 0.0367] | 0.78 | 7 |
| three slices | 1442 | 20 | 0.7851 | 0.7799 | −0.0052 | [−0.0399, 0.0312] | 0.72 | 5 |
| two slices | 362 | 22 | 0.7931 | 0.8483 | +0.0552 | [0.0000, 0.1103] | 1.28 | 2 |

The lift is small and **not statistically established**: the five-slice interval crosses zero, and
only one of four compositions tried separates from zero. The challenger does demonstrably
discriminate on a heterogeneous corpus (seven distinct candidates instead of one or two), and it
is cheaper per verified success in three of the four compositions — but the accuracy advantage
is suggestive, not established.

## Measured run: `aime` / `hybrid` (2026-12-27)

Slice: **60 tasks**, **38 complete models**, 0 dropped, 2,280 outcome rows.
Score types: zero 1,222, one 1,058, partial 0, missing 0.

Baselines:
- randomExpectedAccuracy: **0.4640**
- bestSingleModel: `gpt-5`, accuracy **0.8833**
- oracleAccuracy: **0.9667**
- oracleGap: **0.0833**

Tournament (holdout 24 tasks, training 36, repeats 1, holdout hash
`4d84de1779f7991eef22cd4cfc2197b59b60141749c2952449ec8b6ad4f5a421`):
| Policy | Verified success rate | Cost per verified success (USD) | Backoff trials |
|---|---:|---:|---:|
| historical_model | n/a (no baseline recorded) | n/a | 0 |
| global_baseline | 0.8750 | 0.00733 | 0 |
| legacy_a3m | n/a (no selector provided) | n/a | 0 |
| structured_memory | n/a | n/a | 24 |
| hybrid_memory | 0.8750 | 0.00814 | 0 |
| oracle (reference) | 1.0000 | 0.00350 | 0 |

Gate verdict: **`fail`** — with the historical baseline now available the gate can produce a real
verdict. The memory challenger ties the global baseline on this homogeneous math slice
(lift `0.0000`) and trails the historical reference by `0.1250`, so the gate does not pass.
`canaryAllowed=false`, `activationAllowed=false`.

**Honest conclusion:** on this AIME slice (homogeneous math prompts) the hybrid memory challenger
matched the global best-single baseline (0.8750) at slightly higher cost per verified success and
did not beat it.
This is not evidence of LLMRouterBench improvement.
The structured-only memory backed off on all
24 holdout tasks (not enough exact-structure evidence).

Measured results across five slices, including the non-math ones, are in
[`LLMROUTERBENCH_MULTI_SLICE_RESULTS.md`](LLMROUTERBENCH_MULTI_SLICE_RESULTS.md). On
**homogeneous** slices the memory challenger matches a training-best single model and its evidence
is not task-discriminative (it picks one or two candidates for the whole slice). On a
**heterogeneous** pool it discriminates (seven distinct candidates) and shows a small lift at lower
cost, but that lift's confidence interval crosses zero — see the results document.
