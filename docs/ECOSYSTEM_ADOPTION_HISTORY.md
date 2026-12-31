# A3M ecosystem adoption and external evaluation history

Status: factual adoption ledger, not a performance leaderboard.
Last checked: 2026-12-31.

This file separates four different outcomes that had previously been blended together:
1. an implementation merged into an independent upstream repository;
2. a benchmark baseline contribution merged upstream;
3. a resource-directory listing merged upstream;
4. an integration proposal submitted but not merged.

A closed pull request is not necessarily a merged pull request. A merged baseline is not a measured benchmark win. The PR's `merged_at` status and the contents of the merge are the source of truth.

## Accepted upstream contributions

| Project | Contribution | Verified status | What it establishes | What it does not establish |
|---|---|---|---|---|
| [RouterEval PR #4](https://github.com/MilkThink-Lab/RouterEval/pull/4) | Added A3M as a custom baseline router | **Merged 2026-06-03** | A3M contributed an executable query-neighbour baseline to an independent evaluation framework. | The PR text also contained an author claim of #1 on RouterArena (76.43); that is not a RouterEval result and no valid supporting leaderboard artifact was established. It does not establish a #1 rank. |
| [MMR-Bench PR #4](https://github.com/Hunter-Wrynn/MMR-Bench/pull/4) | Added `submissions/A3M_ROUTER.md` for A3M v2.14.41 | **Merged 2026-06-28** | The A3M multimodal routing submission file was accepted into the upstream benchmark repository. | The PR body reported 67% accuracy, 63.5% savings and 0.86 robustness, but these are author-reported numbers; no independent benchmark run/artifact validating them was found in the PR. The merge is not a rank or validated win. |
| [Awesome LLM Robotics PR #117](https://github.com/GT-RIPL/Awesome-LLM-Robotics/pull/117) | Added A3M to an LLM robotics/agent applications resource list | **Merged 2026-06-16** | Independent community/resource-list inclusion in a relevant agent ecosystem. | It is a curated listing, not a software integration or benchmark. |
| [Awesome LLM Gateways PR #1](https://github.com/wauputr4/awesome-llm-gateways/pull/1) | Added A3M to a curated LLM gateway list | **Merged 2026-06-06** | Independent directory inclusion in the gateway category. | It is not a benchmark result or a recommendation by every framework in the directory. |

## Merged implementation milestones in the A3M repository

These are accepted changes in A3M's own repository. They are implementation milestones, not
independent upstream framework adoption:

| A3M PR | Merge date | Scope | Meaning |
|---|---|---|---|
| [#35](https://github.com/Das-rebel/a3m-router/pull/35) | 2026-07-30 | Biology-inspired routing improvements (EXP3 + MVT + ODT) | Added optional ecosystem/resilience and diversity mechanisms to A3M itself. |
| [#37](https://github.com/Das-rebel/a3m-router/pull/37) | 2026-08-07 | Eight framework adapters, CI/CD, demo and Docker | Expanded A3M-owned integration surface. |
| [#39](https://github.com/Das-rebel/a3m-router/pull/39) | 2026-08-07 | Python adapters for LangChain, LlamaIndex, Qdrant and Weaviate | Added A3M-owned Python integration code. |
| [#40](https://github.com/Das-rebel/a3m-router/pull/40) | 2026-08-07 | AgentKit adapter package | Added A3M-owned agent-framework adapter code. |

The ecosystem-routing implementation is feature-flagged with
`A3M_ECOSYSTEM_ROUTING=1` and disabled by default. Its ALC + pheromone + EXP3 mechanism is
separate from the newer customer-specific episodic memory challenger. The simulation figures
in `docs/design/ECOSYSTEM_ROUTING.md` are simulation results; they are not external benchmark
scores or a production traffic lift.

## A3M-owned companion repositories

The archived [integration inventory](../archive/ENTERPRISE_INTEGRATIONS.md) and
[campaign tracker](../archive/campaign/INTEGRATION_PROGRESS.md) recorded 19 companion
integration repositories as pushed/created on 2026-08-03. This was an A3M-owned prototype
inventory, not a list of accepted upstream integrations or customer deployments.

A current public-repository check confirmed that
[n8n-nodes-a3m-router](https://github.com/Das-rebel/n8n-nodes-a3m-router) remains publicly
retrievable (last pushed 2026-08-03). Several other historical repository names in the archive
were not retrievable through the public repository endpoint at this review. Their current
visibility, maintenance and availability are therefore **not established** here. Do not count
the archival "19" as 19 currently public or adopted integrations.

## Framework integrations: distinguish repository code from upstream adoption

A3M contains integration code in this repository, including `integrations/browser-use/`, LangChain/Vercel AI SDK integrations, MCP browser adapters and Python adapters. A3M's own PRs #37, #39 and #40 added framework adapters and AgentKit support to the A3M repository. These are real implementation assets, but they are not equivalent to having each upstream framework adopt A3M.

| Upstream project | Submission history | Verified status as of 2026-12-31 | Correct description |
|---|---|---|---|
| [Browser Use #5378](https://github.com/browser-use/browser-use/pull/5378), [#5474](https://github.com/browser-use/browser-use/pull/5474), [#5587](https://github.com/browser-use/browser-use/pull/5587) | A3M browser-automation routing/provider proposals | All three **closed without merge** | A3M has a Browser Use adapter prototype in this repository. The official Browser Use repository has not merged these proposals. |
| [Browser Use fork PR #1](https://github.com/Das-rebel/browser-use/pull/1) | Browser Use integration in the A3M-maintained fork | **Merged into the A3M-maintained fork 2026-08-06** | A working fork-level integration contribution; not upstream Browser Use adoption. |
| [CrewAI #6794](https://github.com/crewAIInc/crewAI/pull/6794) | A3M provider integration proposal | **Closed without merge** | Submitted upstream integration, not official CrewAI support. |
| [CrewAI fork PR #1](https://github.com/Das-rebel/crewAI/pull/1) | Integration in the A3M-maintained fork | **Merged into the A3M-maintained fork 2026-08-04** | Fork-level implementation, not upstream CrewAI adoption. |
| [AutoGPT #14046](https://github.com/Significant-Gravitas/AutoGPT/pull/14046) | A3M provider integration proposal | **Closed without merge** | Submitted upstream integration, not official AutoGPT support. |

The framework adapter code remains useful: it reduces the engineering cost of integrations and supplies a base for renewed submissions. Do not describe Browser Use, CrewAI or AutoGPT as officially adopting A3M unless a future upstream merge or current upstream documentation establishes that fact.

## Benchmark submission status

| Benchmark | Submission | Verified status | Interpretation |
|---|---|---|---|
| [RouterArena #113](https://github.com/RouteWorks/RouterArena/pull/113), [#120](https://github.com/RouteWorks/RouterArena/pull/120), [#144](https://github.com/RouteWorks/RouterArena/pull/144) | A3M router prediction/baseline proposals | **Closed without merge** | No accepted leaderboard placement resulted. The later maintainer review identified ground-truth synchronisation in the 96.77% lineage; do not quote it as a valid score. |
| [RouterArena #152](https://github.com/RouteWorks/RouterArena/pull/152) | Free-tier A3M MCTS/router submission using genuine model responses | **Automated full-track evaluation, then closed 2026-08-20** | The evaluator recorded **50.59% accuracy, 0.5234 Arena score, about $0.0381/1K and 0.0000 robustness**, with 1 abnormal/empty generation out of 8,400. Maintainers said the main predictions looked genuine, but the robustness file was malformed and the PR was superseded/overlapped by #182. This is a real measured run, not an accepted/merged leaderboard entry. |
| [RouterArena #170](https://github.com/RouteWorks/RouterArena/pull/170) | Gemma free-tier configuration experiment | **Automated evaluation, then closed 2026-07-28** | Evaluator recorded 5.60% accuracy and 1.0000 robustness. Retain as a failed experiment, not a competitive result. |
| [RouterArena #189](https://github.com/RouteWorks/RouterArena/pull/189) | Free-tier MCTS resubmission | **Closed 2026-08-29 for integrity-policy violation** | The evaluator returned 96.77% / 0.9404, but maintainers found 8,015/8,400 `generated_result.provider` values labelled `routerarena_ground_truth_sync`, plus 260 placeholder rows and fabricated token stubs. **The 96.77% result is invalid and withdrawn.** |
| [RouterArena #204](https://github.com/RouteWorks/RouterArena/pull/204) | Resubmission claiming real free-tier model calls without ground-truth sync | **Open but incomplete as of 2026-12-31** | The latest maintainer note (2026-09-28) requested the complete router config, 8,400 predictions with real outputs/token usage and 420 robustness predictions. The PR then had only two 122-line files and a script. No complete official evaluation or score is established. |
| [LLMRouterBench #3](https://github.com/ynulihao/LLMRouterBench/pull/3) | A3M parallel multi-LLM baseline proposal | **Closed without merge** | It is not an accepted upstream baseline. Some older internal notes called it merged; that wording is incorrect. |
| [RouterBench #12](https://github.com/withmartian/routerbench/pull/12) | A3M routing baseline proposal | **Open in the last checked record** | Pending, not an accepted baseline. |
| [MMR-Bench #4](https://github.com/Hunter-Wrynn/MMR-Bench/pull/4) | Multimodal routing baseline | **Merged 2026-06-28** | Accepted contribution; use MMR-Bench's own protocol/results for performance claims. |
| [RouterEval #4](https://github.com/MilkThink-Lab/RouterEval/pull/4) | Custom baseline router | **Merged 2026-06-03** | Accepted contribution; no rank is implied by the merge. |

## What the history says strategically

### RouterArena result interpretation

A3M has a genuine but low-scoring RouterArena evaluation to preserve: #152's full split reached 50.59% accuracy at approximately $0.038 per 1,000 queries, but scored 0.0000 on robustness and did not pass the submission/merge process. The 96.77% result in #189 was not a router achievement: maintainers explicitly traced it to copied ground-truth labels and placeholders. PR #204 is the clean resubmission path but was still incomplete in the latest maintainer review. This evidence is a reason to improve the real router and benchmark-compliance pipeline, not to erase the genuine #152 result or repeat the invalid #189 headline.

The evidence supports a product with three complementary adoption routes:

- **Use A3M as a router/gateway:** a stable OpenAI-compatible surface, provider choice, capability/cost-aware routing and failover.
- **Embed A3M in agent and workflow stacks:** maintain adapters and pursue upstream integrations, while keeping fork-level prototypes distinct from upstream support.
- **Contribute reproducible routing baselines:** RouterEval and MMR-Bench demonstrate that A3M can contribute runnable methods to external evaluation frameworks. RouterArena and LLMRouterBench remain separate pending/unmerged tracks.

It does **not** justify claiming that A3M is a preferred/default router in Browser Use, CrewAI or AutoGPT, or that it currently leads RouterArena. The product vision should retain the routing and execution surface that created the integrations while developing customer-owned, verified execution memory as the compounding advantage.

## Reusable lessons for the next integration wave

1. Keep the adapter small and implement the framework's current provider/LLM interface exactly.
2. Add an integration test against the framework's pinned supported version, not only a type-check or example.
3. Submit a focused upstream PR with CI evidence and maintainers' requested changes addressed.
4. Keep benchmark adapters separate from agent integrations; a route-prediction file is not an end-to-end agent result.
5. Record the exact upstream PR URL, merge SHA/date, package version and supported framework version in the release notes.
