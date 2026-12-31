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
| [RouterEval PR #4](https://github.com/MilkThink-Lab/RouterEval/pull/4) | Added A3M as a custom baseline router | **Merged 2026-06-03** | A3M contributed an executable router baseline to an independent evaluation framework. The contribution uses query-embedding neighbours and historical candidate scores to estimate a candidate for a new query. | It does not establish a #1 rank or an A3M score on the benchmark. |
| [MMR-Bench PR #4](https://github.com/Hunter-Wrynn/MMR-Bench/pull/4) | A3M multimodal routing baseline submission | **Merged 2026-06-28** | A3M's multimodal routing baseline contribution was accepted into the upstream benchmark repository. | Merge status alone does not establish a paper result, official rank, or superiority to other routers. Use the benchmark's own metrics and run artifacts for that. |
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
| [RouterArena #113](https://github.com/RouteWorks/RouterArena/pull/113), [#120](https://github.com/RouteWorks/RouterArena/pull/120), [#144](https://github.com/RouteWorks/RouterArena/pull/144) | A3M router prediction/baseline proposals | **Closed without merge** | No official RouterArena leaderboard placement is established by these proposals. Historical #1 / 96.77% claims are withdrawn. |
| [RouterArena #204](https://github.com/RouteWorks/RouterArena/pull/204) | Resubmission using real free-tier model calls and no ground-truth synchronisation | **Open as of 2026-12-31** | Pending review/evaluation; not a score or accepted placement. |
| [LLMRouterBench #3](https://github.com/ynulihao/LLMRouterBench/pull/3) | A3M parallel multi-LLM baseline proposal | **Closed without merge** | It is not an accepted upstream baseline. Some older internal notes called it merged; that wording is incorrect. |
| [RouterBench #12](https://github.com/withmartian/routerbench/pull/12) | A3M routing baseline proposal | **Open in the last checked record** | Pending, not an accepted baseline. |
| [MMR-Bench #4](https://github.com/Hunter-Wrynn/MMR-Bench/pull/4) | Multimodal routing baseline | **Merged 2026-06-28** | Accepted contribution; use MMR-Bench's own protocol/results for performance claims. |
| [RouterEval #4](https://github.com/MilkThink-Lab/RouterEval/pull/4) | Custom baseline router | **Merged 2026-06-03** | Accepted contribution; no rank is implied by the merge. |

## What the history says strategically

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
