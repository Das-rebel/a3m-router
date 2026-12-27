# LLMRouterBench multi-slice results (measured 2026-12-27)

These are **measured** results from the offline LLMRouterBench outcome table. Nothing here is
projected, extrapolated, or carried over from another corpus. The V4 memory-routing hypothesis is
**not supported** by this evidence, and the numbers below are reported as measured.

## How this was measured

- Source: the official LLMRouterBench release tarball, extracted offline by
  `scripts/llmrouterbench_outcome_table.mjs`. Prompts, predictions and ground truth are never
  written to disk; only scores, token counts, costs and run timestamps are.
- Each slice is split with a locked holdout of 40% of tasks (`splitSeed` fixed), one repeat.
- Candidates are the models with complete outcome coverage for that slice.
- The rollout gate is evaluated by `evaluateTournamentGates` on the same locked holdout.

### Two corrections made to the harness before these numbers were taken

1. **The gate could be passed by a policy that never decided anything.** Backoff trials reuse
   another policy's choice (legacy selector, then the historical model), so a policy that always
   backed off inherited the historical model's perfect score and produced a `pass` verdict on
   `emorynlp/test`. The gate now measures memory policies on the tasks where the policy itself
   chose the candidate (`selectedTrials`, `selectedVerifiedSuccessRate`), compares policies on
   the **same task subset**, and refuses to pass a policy that made no selection of its own.
2. **The historical-model baseline was unavailable**, so every slice returned
   `insufficient_evidence`. LLMRouterBench timestamps each model's run, which gives the table a
   real temporal dimension: the historical baseline is now the model that had already solved a
   task **in an earlier run** than the slice's evaluation moment.

## Results

`global` = training-best single model (argmax training verified-success rate, chosen without
seeing the holdout). `historical` = earliest verified solver per task. `memory` = the memory
challenger. Lift columns are same-task comparisons restricted to the tasks the memory policy
itself chose.

| Slice | Tasks | Models | global | historical | memory (cost objective) | memory backoff | memory picks | lift vs global | lift vs historical | memory (success objective) | lift vs global | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `aime/hybrid` | 60 | 38 | 0.8750 | 1.0000 | 0.8750 | 0/24 | 2 | 0.0000 | −0.1250 | 0.8750 | 0.0000 | fail |
| `bbh/test` | 1080 | 38 | 0.8843 | 1.0000 | 0.6296 | 0/432 | 2 | −0.2546 | −0.3660 | 0.6296 | −0.2546 | fail |
| `emorynlp/test` | 697 | 20 | 0.3441 | 1.0000 | 1.0000 | 279/279 | 0 | — | — | 1.0000 | — | insufficient_evidence |
| `gpqa/test` | 198 | 38 | 0.7875 | 1.0000 | 0.6625 | 0/80 | 1 | −0.1250 | −0.3375 | 0.6250 | −0.1625 | fail |
| `humaneval/test` | 164 | 22 | 0.9242 | 1.0000 | 0.7879 | 0/66 | 1 | −0.1364 | −0.2000 | 0.9242 | 0.0000 | fail |

Cost per verified success (USD) for the same runs:

| Slice | global | memory (cost objective) | memory (success objective) |
|---|---|---|---|
| `aime/hybrid` | 0.00814 | 0.00904 | 0.00904 |
| `bbh/test` | 0.00127 | 0.00000 | 0.00000 |
| `emorynlp/test` | 0.00008 | 0.00005 | 0.00005 |
| `gpqa/test` | 0.05717 | 0.00481 | 0.01463 |
| `humaneval/test` | 0.00286 | 0.00000 | 0.00286 |

## What the numbers say

1. **The memory challenger never beats the training-best single model.** Its best case is parity:
   on `humaneval/test` with the success objective it reproduces the baseline exactly
   (lift `0.0000`, same cost). On `aime/hybrid` it ties on success rate at a slightly higher cost
   per verified success (`1.11x`), and the gate rejects it. On `gpqa/test` and `bbh/test` it loses
   by 0.13 to 0.25.
2. **Its evidence is not task-discriminative within a slice.** The challenger selects **one or two
   candidates for the entire slice** (1 pick on `gpqa` and `humaneval`, 2 on `bbh`, out of 80-432
   holdout tasks). The retrieved evidence sets are near-identical across tasks in a homogeneous
   corpus, so the challenger degenerates into a single-model router whose choice is essentially
   arbitrary relative to the training-argmax choice — and loses when it differs.
3. **The default objective was misaligned with the gate.** The challenger ranked by *lowest cost
   per verified success*, while the gate measures *success-rate lift*. That is why it was cheap and
   worse. `A3M_MEMORY_OBJECTIVE=verified_success` aligns the two: it recovers the baseline on
   `humaneval` and `aime`, and it is the objective that the measured comparison should use.
4. **The quality bar behaves as an on/off switch, not a dial.** Raising
   `A3M_MEMORY_MIN_VERIFIED_QUALITY` from 0.5 to 0.7 on `bbh/test` moved the challenger from
   selecting to backing off on 100% of holdout tasks, because the bar is a hard eligibility filter
   rather than a preference.
5. **`emorynlp/test` is `insufficient_evidence`, not a pass.** The challenger backed off on every
   holdout task; its apparent 1.0000 is the historical model's score, and the corrected gate
   refuses to count it.
6. **The historical baseline is a reference, not a target.** It uses each task's own outcome
   history and selects only models that had already solved that task, so it is effectively a
   time-restricted per-task oracle. It reaches 1.0000 by construction on every slice. Beating it
   is not the goal; it exists so that "no evidence yet" is distinguishable from "no improvement".

## What this means for the V4 thesis

The evidence-based statement is: **on real, multi-domain benchmark slices, evidence-driven memory
routing has not yet shown an advantage over simply picking the best model from historical data.**
The production routing path therefore stays legacy-authoritative and the memory challenger stays
shadow-only. No rollout, no canary, no activation.

To change this conclusion, the next thing to test is task-discriminative evidence: retrieval that
separates tasks by features that actually predict model performance, so the challenger can pick
*different* models for *different* tasks rather than one model for a whole slice. The current
corpus supports only slice-level discrimination, which is why the challenger collapses to a single
candidate.

## Reproducing

```bash
node scripts/llmrouterbench_outcome_table.mjs \
  --tarball /path/to/llmrouterbench.tar.gz \
  --dataset aime,bbh,emorynlp,gpqa,humaneval \
  --out /tmp/llmrb_outcomes.jsonl \
  --tasks-out /tmp/llmrb_tasks.jsonl \
  --summary /tmp/llmrb_summary.json

node eval/run_llmrouterbench_eval.js --outcomes /tmp/llmrb_outcomes.jsonl --tasks /tmp/llmrb_tasks.jsonl
```
