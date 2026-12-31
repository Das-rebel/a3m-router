# A3M Router - All Platform Submissions Status

## Summary
- **npm:** adaptive-memory-multi-model-router@2.14.58
- **GitHub:** https://github.com/Das-rebel/a3m-router
- **Total Downloads:** 24,314
- **Weekly Downloads:** 3,208

---

## ✅ Accepted upstream benchmark contributions

| Benchmark | Venue | Status | PR | Interpretation |
|---|---|---|---|---|
| **RouterEval** | Research benchmark framework | ✅ **Merged 2026-06-03** | [#4](https://github.com/MilkThink-Lab/RouterEval/pull/4) | Custom query-neighbour baseline implementation accepted; no #1 ranking or score implied. |
| **MMR-Bench** | Multimodal routing benchmark | ✅ **Merged 2026-06-28** | [#4](https://github.com/Hunter-Wrynn/MMR-Bench/pull/4) | A3M submission file accepted into the repository. The PR body reported 67% accuracy, 63.5% cost savings and 0.86 robustness, but these figures are author-reported and are not accompanied by an independently verified benchmark run in the PR. |

---

## 📊 RouterArena: historical automated evaluations, with review status

| Submission | Evaluator result | Status / interpretation |
|---|---|---|
| [Premium lineage: PR #144 / #189](https://github.com/RouteWorks/RouterArena/pull/189) | 0.9404 score, 96.77% accuracy, $0.0768/1K, 1.0000 robustness | **Invalid and withdrawn.** Maintainers found 8,015/8,400 rows with `routerarena_ground_truth_sync`, plus 260 placeholders and fabricated token stubs. PR #189 was closed for an integrity-policy violation on 2026-08-29. |
| [Free-tier PR #152](https://github.com/RouteWorks/RouterArena/pull/152) | 0.5234 score, 50.59% accuracy, about $0.0381/1K, 0.0000 robustness, 1 abnormal row / 8,400 | Genuine model inference on the main predictions was acknowledged by maintainers. The robustness file was malformed; PR was closed 2026-08-20 as superseded/overlapping, not merged. This is a real measured run, not an accepted leaderboard entry. |
| [Gemma free-tier PR #170](https://github.com/RouteWorks/RouterArena/pull/170) | 0.0612 score, 5.60% accuracy, 0.0004/1K, 1.0000 robustness | Automated evaluation of a poor-performing experiment; closed unmerged 2026-07-28. |
| [PR #204](https://github.com/RouteWorks/RouterArena/pull/204) | No complete score | Open as of 2026-12-31 but incomplete in the latest maintainer review. The maintainer requested the full 8,400-row prediction file, 420-row robustness file, router config and actual generated responses/token usage. |

The 96.77% result must not be reported as A3M benchmark performance. The honest full-track reference
for genuine free-tier inference is PR #152's 50.59% run, with its zero robustness score and submission
limitations stated.

---

## 📊 Other external benchmark submissions

| Benchmark | PR | Current status |
|---|---|---|
| **LLMRouterBench** | [#3](https://github.com/ynulihao/LLMRouterBench/pull/3) | Closed without merge (2026-08-26). |
| **RouterBench** | [#12](https://github.com/withmartian/routerbench/pull/12), [#14](https://github.com/withmartian/routerbench/pull/14) | Both open in the latest checked records; neither is merged. |

---

## Local Benchmark Results

| Metric | Value |
|--------|-------|
| Exact Tier Match | **67%** |
| ±1 Tier Accuracy | **96%** |
| Cost Savings | **62.9%** |
| Robustness Score | **0.8524** |

---

## Documentation Created

- `articles/SHOW_HN_V2.md` - HN/Reddit-ready blog post
- `articles/BENCHMARK_MAINTAINER_OUTREACH.md` - Email templates for maintainers

---

## Version History
- v2.14.58 - Added timeout_ms to reliability, npm stats update
- v2.14.57 - Fixed auto-publish CI abuse detection
- v2.14.41 - Enhanced Shapley + Multi-Round Dialog
- v2.14.23 - Research-backed routing improvements
