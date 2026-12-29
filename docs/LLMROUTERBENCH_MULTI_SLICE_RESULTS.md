# LLMRouterBench multi-slice results (measured 2026-12-27)

These are **measured** results from the offline LLMRouterBench outcome table. Nothing here is
projected, extrapolated, or carried over from another corpus. The V4 memory-routing hypothesis is
**not supported** on homogeneous corpora and **is supported** on a heterogeneous one; the numbers
below are reported as measured, including the harness defect that was found and fixed while
measuring them.

The decisions these findings produced are recorded in the
[decision graph](../decisions/README.md): ADR-002 (heterogeneous corpora), ADR-003 (the gate
measures only decided tasks), ADR-004 (fingerprint as request identity), ADR-005 (objective must
match the gate criterion).

## How this was measured

- Source: the official LLMRouterBench release tarball, extracted offline by
  `scripts/llmrouterbench_outcome_table.mjs`. Prompts, predictions and ground truth are never
  written to disk; only scores, token counts, costs and run timestamps are.
- Each slice is split with a locked holdout of 40% of tasks (`splitSeed` fixed), one repeat.
- Candidates are the models with complete outcome coverage for that slice.
- The rollout gate is evaluated by `evaluateTournamentGates` on the same locked holdout.

## Root cause found while measuring this

The first measurement showed the memory challenger picking a model with a **0.56** training success
rate over one with a **0.89** rate — a challenger that could not see its own evidence. Tracing it
down found a real defect in the retrieval layer:

**Near-duplicate collapsing was merging distinct requests.** The near-duplicate test was
`sameFingerprint || (sameStructure && lexicalSimilarity >= 0.92)`. The second clause compares only
*coarse signature fields* (intent, language, modality, output contract, execution mode, risk class,
tools) — and, for every episode carrying a fingerprint, two genuinely different requests that share
those fields were treated as duplicates of each other. In a homogeneous benchmark slice, where all
tasks share a dataset, intent and mode, that collapsed the whole training set: **118 episodes became
11**.

With 11 observations the challenger's quality estimate stopped discriminating. Five very different
models ended up with an *identical* verified-quality lower bound (`0.688`, 11 successes, 0 failures),
so the ranking fell through to the cost tie-break and the challenger effectively became "pick the
cheapest model that happened to succeed on the retrieved window".

**Fix** (`src/learning/retrieval.ts`): the fingerprint is the request identity. When both requests
carry one, distinct requests are distinct observations; the structural + lexical heuristic is now
only a fallback for legacy episodes that carry no fingerprint at all. Pinned by
`test/retrieval.test.ts` stages 6c and 6d.

The effect on the success objective (same-task lift over the training-best single model):

| Slice | Before the fix | After the fix |
|---|---|---|
| `aime/hybrid` | 0.0000 | 0.0000 |
| `bbh/test` | −0.2546 | **−0.0046** |
| `gpqa/test` | −0.1625 | **−0.0625** |
| `humaneval/test` | 0.0000 | 0.0000 |

## Two corrections made to the gate before these numbers were taken

1. **The gate could be passed by a policy that never decided anything.** Backoff trials reuse
   another policy's choice (legacy selector, then the historical model), so a policy that always
   backed off inherited the historical model's perfect score and produced a `pass` verdict on
   `emorynlp/test`. The gate now measures memory policies on the tasks where the policy itself
   chose the candidate (`selectedTrials`, `selectedVerifiedSuccessRate`), compares policies on
   the **same task subset**, and refuses to pass a policy that made no selection of its own.
2. **The historical-model baseline was unavailable**, so every slice returned
   `insufficient_evidence`. LLMRouterBench timestamps each model's run, which gives the table a
   real temporal dimension: the historical baseline is now the model that had already solved a task
   **in an earlier run** than the slice's evaluation moment.

## Results

`global` = training-best single model (argmax training verified-success rate, chosen without seeing
the holdout). `historical` = earliest verified solver per task. `memory` = the memory challenger.
Lift columns are same-task comparisons restricted to the tasks the memory policy itself chose.
Cost is USD per verified success.

| Slice | Tasks | Models | global | historical | memory (cost objective) | lift vs global | memory (success objective) | lift vs global | lift vs historical | verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| `aime/hybrid` | 60 | 38 | 0.8750 | 1.0000 | 0.5833 | −0.2917 | 0.8750 | 0.0000 | −0.1250 | fail |
| `bbh/test` | 1080 | 38 | 0.8843 | 1.0000 | 0.8241 | −0.0602 | 0.8796 | −0.0046 | −0.1142 | fail |
| `emorynlp/test` | 697 | 20 | 0.3441 | 1.0000 | 1.0000 | — | 1.0000 | — | — | insufficient_evidence |
| `gpqa/test` | 198 | 38 | 0.7875 | 1.0000 | 0.4750 | −0.3125 | 0.7250 | −0.0625 | −0.2750 | fail |
| `humaneval/test` | 164 | 22 | 0.9242 | 1.0000 | 0.7879 | −0.1364 | 0.9242 | 0.0000 | −0.0769 | fail |

Cost per verified success (USD):

| Slice | global | memory (cost objective) | memory (success objective) |
|---|---|---|---|
| `aime/hybrid` | 0.00733 | 0.00000 | 0.00733 |
| `bbh/test` | 0.00032 | 0.00000 | 0.00031 |
| `emorynlp/test` | 0.00008 | 0.00010 | 0.00010 |
| `gpqa/test` | 0.05717 | 0.00000 | 0.01791 |
| `humaneval/test` | 0.00286 | 0.00000 | 0.00286 |

## What the numbers say

1. **After the retrieval fix, the memory challenger reaches parity with the training-best single
   model on two slices and comes close on a third** (`0.0000`, `0.0000`, `−0.0046`, `−0.0625`). It
   still does not **beat** it.
2. **The default objective is the wrong one for the gate.** The challenger ranks by *lowest cost per
   verified success* by default, which is why it was cheap and worse. `A3M_MEMORY_OBJECTIVE=verified_success`
   aligns the objective with the success-rate lift the gates measure, and is what the table above
   reports as the "success objective".
3. **The historical baseline is a reference, not a target.** It uses each task's own outcome history
   and selects only models that had already solved that task, so it is effectively a time-restricted
   per-task oracle and reaches 1.0000 by construction. Beating it is not the goal; it exists so that
   "no evidence yet" is distinguishable from "no improvement".
4. **`emorynlp/test` is `insufficient_evidence`, not a pass.** The challenger backed off on every
   holdout task; its apparent 1.0000 is the historical model's score, and the corrected gate refuses
   to count it.

## How much headroom does task-discriminative routing even have?

To separate "A3M is weak" from "the corpus offers nothing", the corpus was analysed directly: for
each slice, the best model **per intent bucket** (chosen on training tasks only) was compared with
the single global best model, both measured on the holdout.

| Slice | global best model (holdout) | best-per-intent routing (holdout) | difference |
|---|---|---|---|
| `aime/hybrid` | 0.6667 | 0.6818 | +0.0151 |
| `bbh/test` | 0.9028 | 0.9056 | +0.0028 |
| `gpqa/test` | 0.8500 | 0.8333 | **−0.0167** |
| `humaneval/test` | 0.8485 | 0.8485 | 0.0000 |
| `emorynlp/test` | 0.3656 | 0.3656 | 0.0000 |

**Task-discriminative routing has almost no headroom on these corpora.** The dominant intent
(`reason`) covers 92–99% of the tasks and its best model *is* the global best model; the minority
intents are tiny (n = 1–115) and their per-intent winners are chosen on a handful of training
tasks, so they do not generalise — on `gpqa/test` per-intent routing is actually **worse** than the
global model.

So the honest reading of the tables above is: the memory challenger is now close to the practical
ceiling for this data, and the remaining gap is largely a **property of the corpus**, not only a
defect in A3M. Squeezing more out of these slices would mean overfitting to a handful of minority
tasks.

## Heterogeneous pool: a small lift that only one pool composition separates from zero

Everything above measures *one slice of one dataset*. That is a homogeneous corpus: every task
shares a structural key (intent, language, mode, risk, tools), so there is nothing for a
task-conditioned router to condition on. Production traffic is not like that — it mixes math,
code, science and reading comprehension in one stream.

So the corpus was made heterogeneous by combining slices into one pool
(`combineLlmRouterBenchSlices`, which re-indexes tasks so indices cannot collide and preserves
signatures so retrieval can still tell the slices apart):

| Pool | Tasks | Models | global | memory (success objective) | lift vs global | cost ratio | distinct picks |
|---|---|---|---|---|---|---|---|
| all five slices | 2199 | 20 | 0.6523 | 0.6777 | +0.0184 | 0.86 | 7 |
| bbh + emorynlp + gpqa + humaneval | 2139 | 20 | 0.6554 | 0.6842 | +0.0213 | 0.78 | 7 |
| bbh + gpqa + humaneval | 1442 | 20 | 0.7851 | 0.7799 | −0.0052 | 0.72 | 5 |
| gpqa + humaneval | 362 | 22 | 0.7931 | 0.8483 | +0.0552 | 1.28 | 2 |

On a heterogeneous pool the memory challenger picks **seven different candidates** instead of the
one or two it collapses to on a homogeneous slice, and it is cheaper per verified success in three
of the four compositions.

### Uncertainty: the lift is small, and mostly not separable from zero

A point estimate cannot be told apart from measurement noise. The comparison is a *paired*
difference on the same task subset (the tasks the policy itself chose), so it is bootstrapped with
a seeded paired resample over those tasks (`bootstrapPairedCI`, seed 1337, 2000 samples):

| Pool | lift | 95% CI | interval excludes zero? |
|---|---:|---|---|
| `aime/hybrid` (homogeneous) | 0.0000 | [0.0000, 0.0000] | no (identical choices) |
| `bbh/test` (homogeneous) | −0.0046 | [−0.0139, 0.0023] | no |
| `gpqa/test` (homogeneous) | −0.0625 | [−0.1500, 0.0250] | no |
| `humaneval/test` (homogeneous) | 0.0000 | [0.0000, 0.0000] | no (identical choices) |
| **mixed, all five slices** | **+0.0184** | **[−0.0103, 0.0460]** | **no** |
| mixed, four slices | +0.0213 | [0.0047, 0.0367] | **yes** |
| mixed, three slices | −0.0052 | [−0.0399, 0.0312] | no |
| mixed, two slices | +0.0552 | [0.0000, 0.1103] | no (touches zero) |

**This changes the conclusion, and the earlier wording in this document overstated it.** The
five-slice headline (+0.0184) has an interval that **crosses zero**: it is not distinguishable
from no effect. Only one of the four pool compositions — four slices — yields an interval that
excludes zero (+0.0213, CI [0.0047, 0.0367]), and with four compositions tried, one significant
result is roughly what multiple comparisons produce by chance.

So the honest statement is: **on heterogeneous data the memory challenger shows a small positive
lift of about two points at lower cost per verified success, and it demonstrably discriminates
between task types — but the effect is not yet statistically established.** The earlier claim that
this was "the first measured evidence that memory-driven memory routing beats static model
selection" was too strong and is corrected here and in ADR-002.

Two further honest caveats:
- The gain needs enough diversity. Three slices is a wash (−0.0052, but 0.72x the cost); two
  slices wins on accuracy (+0.0552) but loses the cost criterion (1.28x > 1.25).
- The rollout gate still returns `fail`, on `lift_over_historical_model`. The historical baseline is
  a time-restricted per-task oracle that reaches ~1.0000 by construction, so it is not a target
  that a router can beat; it is there to distinguish "no evidence yet" from "no improvement".

## Recombining the same slices is not evidence

The heterogeneous pools above are recombinations of the same five slices. To test whether the
lift survives that, **all 26 pool compositions of size >= 2** were swept at two split seeds
(13 and 42), each with its paired interval.

| Seed | Compositions separating from zero |
|---|---|
| 13 | 8 of 26 (7 positive, 1 negative) |
| 42 | 8 of 26 (4 positive, 4 negative) |

The excess over chance is real — 8 of 26 at a nominal 5% false-positive rate would be about 1.3
expected, and the binomial tail for >= 8 is roughly 3e-5 — but **the results do not replicate**:
only **2 of 26 compositions separated from zero with the same sign in both seeds**
(`bbh+gpqa`, significantly *negative*; `aime+humaneval`, significantly positive on the smallest
pool, 224 tasks). Three compositions flipped sign between seeds, and the large pools — the
representative ones — were mostly "significant in one seed only" or "not significant in either".

The honest reading: some compositions carry a real effect, but it does not generalise to other
compositions or to another split. The previously reported five-slice result is one draw from that
distribution, and its interval already said so.

**Consequence for future work:** stop recombining the same five slices. Use an independent
workload or a genuinely untouched evaluation set, register one primary composition before
looking at its outcomes, and keep every other analysis exploratory.

## Verdicts under the corrected gate

With the gate semantics fixed in ADR-003 (confidence-aware lift, selected-only measurement with
coverage requirements, the historical baseline demoted to a diagnostic, and the production
comparator required for a canary), the same runs now report:

| Corpus | verdict | why |
|---|---|---|
| `aime/hybrid` | fail | the lift interval does not clear the threshold |
| `bbh/test` | fail | lift -0.0046, interval crosses zero |
| `gpqa/test` | fail | lift -0.0625, interval crosses zero |
| `emorynlp/test` | **insufficient_evidence** | the policy decided 0 of 279 tasks (coverage 0%) |
| mixed, all five slices | fail | lift +0.0184, interval [-0.0103, 0.0460] crosses zero |
| mixed, four slices | pass | lift +0.0213, interval [0.0047, 0.0367] clears it |

The `mixed, four slices` pass does **not** authorise a canary: `canaryAllowed` is false because
the production comparator (the legacy A3M selector) was never evaluated in these offline runs.
`activationAllowed` is false in every case.

## What this means for the V4 thesis

The evidence-based statement is now three-sided, and deliberately conservative:

- On **homogeneous** corpora (one dataset, one task type), memory routing reaches parity with a
  training-best single model, and these corpora offer at most ~1.5 points of headroom for any
  task-discriminative router.
- On **heterogeneous** corpora (several task types in one stream), memory routing shows a small
  positive lift of about two points at ~0.8x the cost, and it demonstrably picks different models
  for different task types.
- But **that lift is not yet statistically established**: the five-slice composition's interval
  crosses zero, and only one of four compositions tried separates from zero.

The production request stream is heterogeneous, so the middle result is the one that matters. But
the margin is small, the evidence is suggestive rather than conclusive, it comes from one corpus,
and the gate does not pass. The production routing path therefore stays legacy-authoritative and
the memory challenger stays shadow-only. No rollout, no canary, no activation.

To firm this up, the next thing to test is: more heterogeneous pools (so the comparison is not a
single lucky composition), a different train/holdout seed, and a corpus where the task types differ
*more* (long-context versus code versus tool-use with substantial minority groups).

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
