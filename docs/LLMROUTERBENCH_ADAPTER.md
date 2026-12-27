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

Gate verdict: **`insufficient_evidence`** because the historical-model baseline is unavailable for
this offline table; `canaryAllowed=false`, `activationAllowed=false`.

**Honest conclusion:** on this AIME slice (homogeneous math prompts) the hybrid memory challenger
matched the global best-single baseline (0.8750) at slightly higher cost per verified success and
did not beat it.
This is not evidence of LLMRouterBench improvement.
The structured-only memory backed off on all
24 holdout tasks (not enough exact-structure evidence).
`historical_model` and `legacy_a3m` require a selector or historical choice that the offline
outcome table does not contain.
