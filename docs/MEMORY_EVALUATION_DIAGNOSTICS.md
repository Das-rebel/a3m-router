# V4 Memory Evaluation Diagnostics

Date: 2026-12-26 (UTC)
Command: `npm run eval:memory:diagnose` (`eval/run_memory_diagnostics.js`, deterministic)
Code: `src/benchmark/memoryDiagnostics.ts`
Reproduce: `npm run eval:memory:diagnose`
Config: worldSeed=7, candidateCount=4, taskCount=400, holdoutFraction=0.4, repeats=10,
repeatSeedBase=1000, splitSeed=13, explorationRate=0.5, default challenger constraints.
**Locked holdout preserved** (160 tasks, hash
`f19bdc00effe5e211d10a92de4895d1f6c986c82b05a6a2e88473d9b68f53aaf`, same as `eval:memory`);
no thresholds or world settings were tuned.

## Answers to the required diagnostic questions

1. **Candidate selections and backoff reasons.**
   - Hybrid expected success 0.7051 vs legacy 0.6352 vs global baseline 0.8070 vs oracle 0.8073.
   - Hybrid backed off on **442 / 1600** holdout decisions (27.6%).
   - Candidate exclusion counts when backing off:
     `below_min_verified_quality` 1646, `below_min_usability` 490,
     `below_min_transport_reliability` 368.
2. **Task families contributing most to the performance gap.**
   Realized gap contribution = tasks × (global baseline − hybrid):
   - `extract|retrieval`: contribution 35.00 (global 0.761 vs hybrid 0.567)
   - `summarize|creative`: 23.00 (0.900 vs 0.691)
   - `unknown|reasoning`: 23.00 (0.879 vs 0.714)
   - `explain|retrieval`: 20.00 (0.772 vs 0.661)
   - `creative|creative`: 17.00 (0.831 vs 0.700)
   - `summarize|reasoning`: 13.00, `debug|creative`: 12.00, `debug|reasoning`: 12.00,
     `code|coding`: 11.00, `code|retrieval`: 10.00, `explain|coding`: 10.00,
     `extract|coding`: 10.00.
3. **Retrieval relevance and evidence coverage.**
   - Mean matches 189.6, mean selected 44.1, mean near-duplicates 144.1 per holdout task.
   - **Mean same-family share of selected episodes is only 0.1063** — lexical retrieval is
     broad because generic terms (`lang:en`, `modality:text`, `contract:text`, `mode:*`,
     `risk:low`) dominate; only ~10.6% of retrieved episodes come from the same
     `intent|niche` family.
   - All 4 candidates have some training evidence globally (mean candidates with quality
     evidence = 4, with transport evidence = 4), but the retrieval scope for a given task
     can still leave a candidate below the strict lower-bound gates -> backoff.
4. **Are task signatures overly coarse?**
   - 400 tasks -> **55 distinct term sets** (21 structural keys, 400 fingerprints); max
     term-set share 5.5%; mean 11.085 terms/task.
   - The signature is coarser than the prompts (7.3 tasks per term set on average) and is
     quantised into buckets (intent, language, modality, output contract, mode, risk,
     complexity bucket, context-size bucket, tools, niche), which causes retrieval to
     group together tasks that are only superficially similar. The model version bucket is
     constant (`@1`) in this synthetic world.
5. **Are uncertainty estimates too conservative / miscalibrated?**
   - Beta(1,1) posterior + 90% lower bound (`betaEstimate`, z=1.645).
   - Training point vs realized holdout success: bench-0 0.6931 vs 0.6700; bench-1 0.5711
     vs 0.5306; bench-2 0.5940 vs 0.5669; bench-3 0.8240 vs 0.8100 (point estimates are
     mildly optimistic by 0.014-0.041).
   - Realized >= lower bound in 80%, 90%, 100%, 80% of repeats per candidate.
   - Lower bounds sit ~0.09-0.12 below the point estimate. With Beta(1,1) and 5/5
     successes, the lower bound is 0.694 (alpha 6, beta 1) — so passing the 0.6 transport
     gate needs roughly 5 consecutive observed successes; a single failure with 5 attempts
     drops the lower bound to ~0.513 and fails. The gate is **conservative (causing
     backoff under sparse evidence) rather than badly mis-calibrated**.
6. **Retrieval errors vs evidence-quality errors vs candidate-quality differences.**
   - **Candidate-quality differences dominate the comparison with the global baseline:**
     oracle expected success 0.8073 vs global baseline 0.8070 -> headroom **0.0003**.
     One candidate (`bench-3/model-3@1`) dominates across every niche in this synthetic
     world, so a per-task router cannot beat the best single model here.
   - Hybrid's own expected gap to oracle is **0.1022**, decomposing into:
     - **backoff loss 0.0493 per task** (7.8871 total per 160-task repeat, 442 backoffs)
       -> evidence sparsity / conservative lower bounds + retrieval-scope sparsity;
     - **mis-selection loss 0.0529 per task** (8.4612 total per 160-task repeat, 538 tasks
       where hybrid chose a non-oracle candidate) -> evidence-quality error from noisy
       finite samples + conservative Beta ordering, plus retrieval relevance (10.6%
       same-family share).
   - So about 48% of the hybrid->oracle gap is backoff (evidence availability) and 52% is
     mis-selection (evidence quality/retrieval relevance). The hybrid->global gap is
     explained primarily by the synthetic world having no candidate-quality headroom.
7. **Concrete examples** are in the generated report below (hybrid win over legacy,
   hybrid loss vs global, hybrid backoff with exact exclusion reasons).

## Conclusions (short)

- The gate failing (`hybrid 0.6875 < global 0.8100`) is **correct behaviour** for this
  synthetic world: the world's best single candidate is essentially the per-task oracle,
  so learned per-task routing cannot win; the gate must refuse activation.
- The memory policy still adds `+0.0675` realized verified success over legacy.
- The next measurable improvements to the *harness/world* would be (without tuning the
  locked holdout): construct a world with genuine per-niche candidate specialization, and
  test richer task signatures / tighter retrieval scoping in a separate, explicitly
  declared experiment; neither was changed here.

---

# A3M V4 Memory Evaluation Diagnostics

Schema: `memory-benchmark-diagnostics-v1` — SYNTHETIC WORLD (not evidence about real models)
Config: `{"worldSeed":7,"candidateCount":4,"taskCount":400,"holdoutFraction":0.4,"repeats":10,"repeatSeedBase":1000,"splitSeed":13,"explorationRate":0.5,"constraints":{}}`
Holdout: 160 tasks, hash `f19bdc00effe5e211d10a92de4895d1f6c986c82b05a6a2e88473d9b68f53aaf`

## Conclusions
- Candidate-quality headroom in this synthetic world is 0.0003 (oracle 0.8073 vs global baseline 0.8070): one candidate dominates across niches, so per-task routing cannot beat the best single model by much.
- Hybrid memory expected success 0.7051 vs legacy 0.6352 vs global baseline 0.8070.
- Hybrid memory backed off on 442/1600 holdout decisions (27.6%); top exclusion reasons across candidates: below_min_verified_quality (1646), below_min_usability (490), below_min_transport_reliability (368).
- Signature coarseness: 55 distinct term sets for 400 tasks (21 structural keys, 400 fingerprints; max term-set share 5.5%, mean 11.1 terms/task).
- Expected gap to oracle 0.1022 decomposes into backoff loss 7.8871 (442 tasks) + mis-selection loss 8.4612 across 538 fixed tasks.
- Calibration: bench-0/model-0@1: point 0.6931 vs realized 0.67 (LB 0.6032, realized>=LB 0.8); bench-1/model-1@1: point 0.5711 vs realized 0.5306 (LB 0.4509, realized>=LB 0.9); bench-2/model-2@1: point 0.594 vs realized 0.5669 (LB 0.471, realized>=LB 1); bench-3/model-3@1: point 0.824 vs realized 0.81 (LB 0.7384, realized>=LB 0.8)

## Policy summary (expected vs realized)

| Policy | Expected success | Realized success |
|---|---:|---:|
| legacy | 0.6352 | 0.6200 |
| global_baseline | 0.8070 | 0.8100 |
| structured_memory | 0.6299 | 0.6288 |
| hybrid_memory | 0.7051 | 0.6875 |
| oracle | 0.8073 | 0.8113 |

## Retrieval and evidence coverage

```json
{
  "meanMatches": 189.625,
  "meanSelected": 44.1313,
  "meanDuplicates": 144.05,
  "meanStale": 0,
  "meanSameFamilyShare": 0.1063,
  "meanCandidatesWithQualityEvidence": 4,
  "meanCandidatesWithTransportEvidence": 4
}
```

## Gap decomposition

```json
{
  "oracleExpectedSuccessRate": 0.8073,
  "globalBaselineExpectedSuccessRate": 0.807,
  "hybridExpectedSuccessRate": 0.7051,
  "legacyExpectedSuccessRate": 0.6352,
  "candidateQualityHeadroom": 0.0003,
  "hybridExpectedGapToOracle": 0.1022,
  "backoffTasks": 442,
  "backoffExpectedLoss": 7.8871,
  "backoffExpectedLossPerTask": 0.0493,
  "nonBackoffTasks": 1158,
  "misselectionTasks": 538,
  "misselectionExpectedLoss": 8.4612,
  "misselectionExpectedLossPerTask": 0.0529
}
```

## Backoff exclusion reasons (candidate counts across holdout decisions)

| Reason | Candidate exclusions |
|---|---:|
| below_min_verified_quality | 1646 |
| below_min_usability | 490 |
| below_min_transport_reliability | 368 |

## Per-task-family diagnostics

| Family | Tasks | Legacy | Global | Hybrid | Hybrid backoff | Legacy exp | Global exp | Hybrid exp | Oracle exp | Hybrid gap to oracle | Realized gap to global | Gap contribution |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| code|coding | 140 | 0.736 | 0.814 | 0.736 | 0.371 | 0.711 | 0.782 | 0.747 | 0.782 | 0.036 | 0.079 | 11.00 |
| code|retrieval | 150 | 0.567 | 0.727 | 0.660 | 0.200 | 0.594 | 0.768 | 0.668 | 0.768 | 0.100 | 0.067 | 10.00 |
| creative|creative | 130 | 0.546 | 0.831 | 0.700 | 0.292 | 0.624 | 0.841 | 0.698 | 0.841 | 0.143 | 0.131 | 17.00 |
| debug|creative | 120 | 0.600 | 0.842 | 0.742 | 0.358 | 0.626 | 0.835 | 0.701 | 0.835 | 0.134 | 0.100 | 12.00 |
| debug|reasoning | 120 | 0.692 | 0.867 | 0.767 | 0.292 | 0.671 | 0.852 | 0.748 | 0.852 | 0.104 | 0.100 | 12.00 |
| explain|coding | 120 | 0.717 | 0.817 | 0.733 | 0.242 | 0.675 | 0.789 | 0.742 | 0.789 | 0.047 | 0.083 | 10.00 |
| explain|retrieval | 180 | 0.550 | 0.772 | 0.661 | 0.217 | 0.594 | 0.793 | 0.688 | 0.793 | 0.105 | 0.111 | 20.00 |
| extract|coding | 90 | 0.556 | 0.711 | 0.600 | 0.233 | 0.650 | 0.769 | 0.725 | 0.773 | 0.048 | 0.111 | 10.00 |
| extract|retrieval | 180 | 0.589 | 0.761 | 0.567 | 0.256 | 0.584 | 0.765 | 0.647 | 0.765 | 0.118 | 0.194 | 35.00 |
| summarize|creative | 110 | 0.627 | 0.900 | 0.691 | 0.236 | 0.628 | 0.837 | 0.696 | 0.837 | 0.141 | 0.209 | 23.00 |
| summarize|reasoning | 120 | 0.675 | 0.833 | 0.725 | 0.333 | 0.676 | 0.840 | 0.728 | 0.840 | 0.113 | 0.108 | 13.00 |
| unknown|reasoning | 140 | 0.621 | 0.879 | 0.714 | 0.307 | 0.637 | 0.840 | 0.718 | 0.840 | 0.122 | 0.164 | 23.00 |

## Signature coarseness

```json
{
  "tasks": 400,
  "distinctFingerprints": 400,
  "distinctStructuralKeys": 21,
  "distinctTermSets": 55,
  "maxTermSetShare": 0.055,
  "meanTermsPerTask": 11.085,
  "distinctIntents": [
    "code",
    "creative",
    "debug",
    "explain",
    "extract",
    "summarize",
    "unknown"
  ],
  "niches": [
    "coding",
    "creative",
    "reasoning",
    "retrieval"
  ]
}
```

## Uncertainty calibration (Beta(1,1) posterior, 90% lower bound)

| Candidate | Repeats w/ evidence | Train point | Train LB | Realized holdout | Realized >= LB | Mean abs error |
|---|---:|---:|---:|---:|---:|---:|
| bench-0/model-0@1 | 10 | 0.6931 | 0.6032 | 0.67 | 0.8 | 0.0576 |
| bench-1/model-1@1 | 10 | 0.5711 | 0.4509 | 0.5306 | 0.9 | 0.045 |
| bench-2/model-2@1 | 10 | 0.594 | 0.471 | 0.5669 | 1 | 0.0575 |
| bench-3/model-3@1 | 10 | 0.824 | 0.7384 | 0.81 | 0.8 | 0.048 |

## Example holdout cases (repeat seed 1000)

### hybrid_win_over_legacy — task-0230 (explain|retrieval)
Prompt: explain how the retrieval hash table implementation number 230 handles collisions. Niche: retrieval. background context background context background context background context bac…
intent=explain; legacy=bench-1/model-1@1; global=bench-3/model-3@1; hybrid=bench-0/model-0@1 (backoff=false); oracle=bench-3/model-3@1
realized: legacy=false, global=false, hybrid=true, oracle=false
expected: legacy=0.4759, global=0.7835, hybrid=0.6441, oracle=0.7835
retrieval: matches=216, selected=49, duplicates=167, stale=0, sameFamilyShare=0.1224

### hybrid_loss_vs_global — task-0273 (summarize|reasoning)
Prompt: summarize the reasoning design document number 273 about the routing pipeline. Niche: reasoning. background context background context background context background context backgro…
intent=summarize; legacy=bench-0/model-0@1; global=bench-3/model-3@1; hybrid=bench-0/model-0@1 (backoff=false); oracle=bench-3/model-3@1
realized: legacy=false, global=true, hybrid=false, oracle=true
expected: legacy=0.7072, global=0.8592, hybrid=0.7072, oracle=0.8592
retrieval: matches=208, selected=49, duplicates=159, stale=0, sameFamilyShare=0.0816

### hybrid_backoff — task-0307 (debug|creative)
Prompt: fix this TypeScript bug number 307 where the creative parser drops the last row. Niche: creative. background context background context background context background context backgr…
intent=debug; legacy=bench-0/model-0@1; global=bench-3/model-3@1; hybrid=bench-2/model-2@1 (backoff=true); oracle=bench-3/model-3@1
realized: legacy=false, global=true, hybrid=true, oracle=true
expected: legacy=0.6929, global=0.8592, hybrid=0.6921, oracle=0.8592
retrieval: matches=167, selected=45, duplicates=122, stale=0, sameFamilyShare=0.1333
backoffReasons: {"bench-0/model-0@1":["below_min_verified_quality"],"bench-1/model-1@1":["below_min_verified_quality"],"bench-2/model-2@1":["below_min_verified_quality","below_min_usability"],"bench-3/model-3@1":["below_min_verified_quality","below_min_transport_reliability"]}
