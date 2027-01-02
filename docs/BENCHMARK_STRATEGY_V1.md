
# A3M Benchmark Strategy V1: Ranking the Router, Not the Model

Status: proposed evaluation programme for the V4 implementation branch.
Date: 2026-12-27.

> **Scope guard (ADR-013 / ADR-016, 2027-01-02):** this document is a staged benchmark reference catalogue, not authorisation to implement adapters or run benchmarks in parallel. The only active proving ground is the existing coding workload pilot. The first decision-grade comparison must use a complete matched outcome matrix or randomised live policy assignment. Do not infer outcomes for unselected candidates or build an off-policy estimator in the initial milestone. Benchmark families below remain deferred until the evidence-to-decision loop is trustworthy and a measured gap justifies each run.

## 1. What this programme must prove

A3M is an LLM router and an evidence-memory system. The benchmark must evaluate whether
A3M's routing policy improves outcomes against simple and competing policies, not whether
one model is good at answering prompts.

The programme has three distinct layers:

1. Router selection: does A3M choose a better eligible model for each request?
2. Agent-work completion: when a fixed agent harness uses A3M for every model call, does
   the complete workflow finish more often, more cheaply or faster?
3. Operational resilience: does routing remain useful under price changes, model/version
   drift, provider failure, rate limits, latency spikes, prompt perturbations and OOD tasks?

Do not collapse these into one score. Publish a benchmark scorecard and cost/quality Pareto
frontier. An optional composite rank is allowed only when its formula and weights are
pre-registered and the component metrics remain visible.

## 1.1 Existing upstream benchmark contributions

A3M's external contribution history is not limited to RouterArena:

- [RouterEval PR #4](https://github.com/MilkThink-Lab/RouterEval/pull/4) was merged on 2026-06-03 as a custom baseline router. Its query-neighbour implementation is a useful retrieval baseline to retain and compare. The merge is not a benchmark rank.
- [MMR-Bench PR #4](https://github.com/Hunter-Wrynn/MMR-Bench/pull/4) was merged on 2026-06-28 as a multimodal routing submission file. Its PR body reported 67% accuracy, 63.5% cost savings and 0.86 robustness, but no independent benchmark run artifact was attached; treat those figures as author-reported, not validated results.
- [Awesome LLM Robotics PR #117](https://github.com/GT-RIPL/Awesome-LLM-Robotics/pull/117) and [Awesome LLM Gateways PR #1](https://github.com/wauputr4/awesome-llm-gateways/pull/1) are resource-list contributions, not benchmark results.

See [Ecosystem Adoption History](ECOSYSTEM_ADOPTION_HISTORY.md) for the full status ledger. Do not count closed-unmerged Browser Use/CrewAI/AutoGPT proposals, or an open benchmark PR, as upstream adoption or a score.

## 2. Recommended public benchmark portfolio

### P0: direct router comparison

#### 2.1 RouterArena — external router leaderboard

Repository: https://github.com/RouteWorks/RouterArena

Use the full track and the robustness track. RouterArena describes a dataset spanning 9
domains, 44 categories and easy/medium/hard difficulty, with five router-critical metrics:
accuracy, cost, optimality, robustness and latency. It offers an automated evaluation
framework and a live leaderboard.

**Historical A3M status correction:** PRs #113/#120/#144 were closed without merge. A later
[PR #152](https://github.com/RouteWorks/RouterArena/pull/152) did receive a genuine automated
full-track evaluation (historical; not an accepted leaderboard entry): 50.59% accuracy, Arena
score 0.5234, about $0.0381/1K and robustness
0.0000. Maintainers said its main predictions were genuine free-tier inference, but the robustness
file was malformed and the submission was later closed as superseded/overlapping. This is a real
measured run, not an accepted leaderboard entry.

The 96.77% / 0.9404 result from [PR #189](https://github.com/RouteWorks/RouterArena/pull/189)
was explicitly rejected for an integrity-policy violation: 8,015/8,400 responses were marked as
ground-truth sync, with additional placeholder rows and fabricated token stubs. That result is
invalid and must not be quoted. The current [PR #204](https://github.com/RouteWorks/RouterArena/pull/204)
remains open but was last found incomplete: maintainers requested complete 8,400-row predictions,
420 robustness predictions, router config and real response/token metadata. No accepted A3M
leaderboard placement is established.

Important compliance constraint: RouterArena explicitly labels its dataset evaluation-only.
Do not train, fit, calibrate, tune or construct router data from its prompts, labels, templates
or evaluation configuration. A3M may build an adapter and submit the frozen router, but must
not learn from benchmark rows.

Fairness checks before submission:
- Use the same eligible candidate fleet and provider/model versions for every router where the
  benchmark allows it.
- Record per-prompt candidate availability and coverage.
- Preserve official splits and templates.
- Verify price source/date, output cache policy and latency measurement method.
- Report any unsupported model or missing result; never silently change the denominator.

Source: https://github.com/RouteWorks/RouterArena

#### 2.2 RouterEval — reproduce the accepted A3M query-neighbour baseline

Repository: https://github.com/MilkThink-Lab/RouterEval

A3M's [PR #4](https://github.com/MilkThink-Lab/RouterEval/pull/4) was merged on
2026-06-03 and added a custom baseline that embeds queries, retrieves the top five nearest
training queries and weights candidate-model scores by similarity. This is an accepted
implementation contribution, not proof of a leaderboard rank.

Reproduce this baseline inside A3M's common policy/evaluation interface before adding a new
classifier:
- train only on permitted training experiences/outcomes; never on locked holdout or benchmark
  evaluation labels;
- preserve exact provider/model/version identity and candidate-pool coverage;
- compare top-k neighbour scoring with structured memory, lexical retrieval, best-fixed and
  legacy heuristic on matched tasks;
- report retrieval precision/relevance, effective sample size, calibration, inference/embedding
  overhead, decision latency and cost per verified success;
- use chronological/task-family holdouts so near-duplicate prompts and outcome leakage cannot
  inflate results.

This is the first learned-policy challenger because it reuses a concrete A3M-contributed method
and directly tests whether semantic neighbours address the broad-retrieval problem recorded in
[Memory Evaluation Diagnostics](MEMORY_EVALUATION_DIAGNOSTICS.md).

#### 2.3 LLMRouterBench — broad standardized router comparison

Repository: https://github.com/ynulihao/LLMRouterBench

This is the broadest primary routing research suite in the selected set. Its December 2026
repository describes 33 models, 21+ datasets, 10 routing algorithms, 400K+ instances and
roughly 1.8B tokens. It has performance-only and performance-cost settings, standardized
per-instance outputs (including raw predictions, ground truth, scores, token counts and cost),
and in-domain/out-of-domain evaluation support. Its listed baselines include RouteLLM,
FrugalGPT, RouterDC, EmbedLLM, GraphRouter, MODEL-SAT and others.

Run performance and performance-cost settings where the supported model pool and budget
make this practical. Begin with the smaller supported track, validate the adapter, then scale.
Report:
- average accuracy / task score;
- gain over random;
- gain over best-single-model;
- gap to per-instance oracle;
- cost and cost per successful task;
- model-pool coverage and missing outputs;
- in-domain vs OOD performance.

Do not claim the benchmark's full 400K rows are a required first run. Use staged slices and
document the exact benchmark commit, dataset version and candidate subset.

Fairness note: LLMRouterBench's README raises concerns about inconsistent model pools and
missing per-prompt/per-model data in some competing router evaluations. Treat this as a
methodological warning to audit independently, not as settled proof against another project.
A3M's own comparisons must use a common candidate set and transparent per-prompt coverage.

Sources:
- https://github.com/ynulihao/LLMRouterBench
- https://github.com/ynulihao/LLMRouterBench/blob/main/README.md

#### 2.4 AutoBench Router Benchmark — anti-fake-savings audit

Reports: https://www.autobench.org/reports

Use the pre-registered cost-aware evaluation on long, open-ended prompts as an independent
sanity audit. Its October 23, 2026 report describes 17 router configurations tested on 252
questions at billed prices, with 10,000 resamples. It reports that none of those tested
configurations beat the best low-cost fixed model on both quality and cost; early AutoBench
Beta Router results were promising but still awaiting independent validation at publication.

This is especially relevant to A3M: it tests whether routing actually pays for itself rather
than merely changing models or reporting estimated savings.

Protocol:
- Use the published frozen task/protocol and permitted artifacts when available.
- Record actual billed input/output/cache cost, not only catalogue estimates.
- Compare every router with best fixed-model, cheapest eligible and random baselines.
- Use paired bootstrap/resampling and publish confidence intervals.
- Report routing concentration: percentage of requests sent to the most-used model and
  effective number of models selected.
- Do not tune on the audit tasks if the benchmark terms prohibit it.

Source: https://www.autobench.org/reports

### P1: end-to-end agent-work benchmarks

These evaluate complete workflows, not just one completion. Keep the same agent scaffold,
system prompt, tool schemas, context/window policy, turn/action budget, sandbox and verifier
while changing only the routing policy.

#### 2.5 Terminal-Bench 3.0 — terminal and engineering-agent work

Official page: https://www.tbench.ai/news/terminal-bench-3-0

Use this as the main agentic coding/terminal benchmark. The July 2026 release describes 74
tasks across 7 domains, a continuously versioned benchmark, independent agent and verifier
containers, and review involving frontier, oracle and cheating-agent runs. It is useful for
longer terminal work and non-coding tasks as well as source-code changes.

Measure verified task pass rate, cost per solved task, elapsed time, tokens, tool/terminal
actions, retries, and regression failures. Pin Terminal-Bench and Harbor versions.

#### 2.6 SWE-Bench Pro V2 — long-horizon software engineering

Leaderboard and protocol:
https://labs.scale.com/leaderboard/swe_bench_pro_public_v2

Use the refreshed V2 public split, not the original Pro V1 figures. The September 22, 2026
release describes 642 tasks across 11 repositories, removal of 89 invalid tasks, correction
of 69 instruction/test contradictions, pristine-image re-grading, and a locked evaluation
protocol. Its authors disclose residual verifier risks, including code executed by the
verifier. Preserve these caveats in every report.

Do not use SWE-bench Verified as the headline benchmark. OpenAI's February 23, 2026 note
reported contamination and recommended SWE-Bench Pro instead:
https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/

For A3M, route every model invocation inside the same SWE agent/harness and compare against
fixed-model policies. Do not compare a router plus one agent scaffold to another vendor's
full proprietary agent product.

#### 2.7 BFCL V4 — function calling and tool use

Leaderboard: https://gorilla.cs.berkeley.edu/leaderboard

Use BFCL V4 to evaluate function/tool-call selection and execution, including single-turn,
multi-turn and holistic agentic categories. Its methodology includes AST-based comparison
and real-world contributed functions; the leaderboard also displays estimated cost and
latency. Pin the official code/data commit and evaluator package version in the run manifest.

For A3M, distinguish:
- well-formed tool-call envelope;
- correct function selection;
- correct arguments;
- successful tool execution;
- correct final task postcondition.

A successful JSON parse is not a successful tool task.

#### 2.8 tau-bench 2.0 — policy-following, multi-turn workflows

Repository: https://github.com/sierra-research/tau2-bench

Start with frozen English text tasks across airline, retail and telecom. Expand to the
multi-language text/voice tracks only after the text harness is deterministic. The current
README describes six languages and released frozen task sets, plus voice and post-hoc
quality judges. Keep the task reward separate from post-hoc naturalness or style scores.

Measure end-to-end task reward, policy violations, tool errors, turn count, cost and latency.

### Supplementary coding breadth

SWE-bench Multilingual (300 tasks across 42 repositories and 9 programming languages):
https://www.swebench.com/multilingual

Use as a language coverage slice, not as a replacement for the larger coding/terminal
benchmarks.

## 3. Baselines every router comparison must include

At minimum:
1. Random eligible candidate.
2. Cheapest eligible candidate.
3. Best fixed eligible model (selected on training/validation only; this is the single fixed-model comparator unless a distinct estimand is pre-registered).
4. A3M current legacy heuristic.
5. A3M memory challenger.
6. Published router baselines supported by that benchmark (e.g. RouteLLM, FrugalGPT,
   RouterDC, EmbedLLM or other official adapters).
7. Per-prompt oracle, where all candidate outcomes exist; this is an upper bound only and
   must never be presented as deployable.

Add other external routers (e.g. OpenRouter, LiteLLM, Portkey) only when a reproducible
adapter and comparable candidate pool are available. Record versions/configuration and
avoid unsupported claims about their internal policies.

## 4. Required experimental controls

### 4.1 Common model pool

- Every compared router sees the same eligible candidate set for each prompt.
- Store exact provider/model/version identities. Unknown versions remain unknown.
- Keep a per-prompt availability matrix; report missing candidate outputs.
- Do not compute best-single or oracle from the test split.
- If the common pool cannot be achieved, publish separate cohorts rather than a misleading
  head-to-head ranking.

### 4.2 Two complementary evaluation modes

Offline outcome-table evaluation:
- For each task, obtain or use standardized outcomes for every candidate model.
- Apply the router's decision to that per-task outcome table.
- Use only training/validation outcomes to build router memory.
- Evaluate decisions against held-out outcomes.
- This enables counterfactual comparison only where all candidate outputs/outcomes truly
  exist; never invent unobserved outcomes.

Live end-to-end execution:
- Send each task through a fixed agent harness, with all model calls routed by the policy.
- Measure actual billed cost and wall-clock latency.
- Use isolated worktrees/containers and reset environments between runs.
- Repeat stochastic tasks and preserve raw private artifacts separately from A3M's
  privacy-safe evidence store.

Offline and live numbers must be reported separately.

**Counterfactual admissibility:** a candidate not selected for a task has an unobserved outcome. Never code it as a failure or success, and never treat selected-only replay as an unbiased estimate of another policy. The first A3M decision-grade experiment must use either a complete matrix of actually observed and verified candidate outcomes on matched tasks, or randomised live assignment of logical tasks to pre-registered policy arms with assignment probabilities recorded. Do not implement inverse-propensity or doubly robust estimators in the first milestone. When neither design is supported, report `insufficient_evidence`.

### 4.3 Splits and leakage

- Follow each benchmark's official split and submission rules.
- Add task-family, repository/source and temporal holdouts for A3M-owned evaluation data.
- Keep RouterArena evaluation-only; never use it for training or tuning.
- Freeze the holdout manifest and its hash before experiments.
- Keep all policy selection and hyperparameter tuning on training/validation.
- Report OOD and cold-start results separately.
- Avoid testing on tasks already used in agent prompt engineering or router policy tuning.

### 4.4 Reproducibility manifest

Every experiment must record:
- A3M commit SHA, router/policy version and adapter version;
- benchmark name, release, source commit and dataset split/hash;
- provider/model/version candidate manifest;
- price source, currency, retrieval date and actual billed cost where available;
- system prompt, task harness, tool definitions and context limits;
- runtime, region, concurrency, timeout, retries and cache policy;
- seed, repeat count, timestamps and environment image;
- verifier version, verifier result and evidence provenance.

## 5. Ranking metrics and reporting

Primary outcome and efficiency metrics:
- Independently verified task success rate.
- Cost per independently verified successful task = total billed workload cost / number of
  independently verified successful tasks.
- Success rate at fixed spend budgets.
- Cost at fixed verified-success targets.
- Wall-clock time to verified completion (median and p95).

Router-specific metrics:
- Official benchmark metrics, preserved exactly.
- Gain over random and best-single-model baselines.
- Gap/regret to per-prompt oracle, only on fully observed candidate outcomes.
- Candidate coverage and fallback/backoff rate.
- Routing concentration and effective number of selected candidates.
- Quality/cost Pareto frontier; do not hide trade-offs in one scalar.

Operational and learning metrics:
- p50/p95 router decision overhead, provider latency and end-to-end latency separately.
- Transport success, response usability and verified task quality separately.
- Retry count, fallback count, tool error/recovery rate and budget overruns.
- Calibration (Brier score/reliability curves), uncertainty coverage and evidence freshness.
- Cold-start performance and learning curves by number of verified episodes.
- Adaptation after controlled model-version/price/provider drift.
- Robustness under benign paraphrase, formatting changes and candidate availability changes.

Use paired bootstrap confidence intervals (at least 10,000 resamples for leaderboard-scale
claims where compute permits). Report per-domain and per-difficulty results. Do not declare
wins from a small aggregate delta without uncertainty intervals.

## 6. A3M-specific workload track

The Pi Historical Workload Evaluation (PWE) is an internal, customer-owned track, not a
public benchmark and not a substitute for the public leaderboards.

- Separate Pi session, logical task/workflow and individual model invocation identities.
- Build a local opt-in replay corpus only for tasks with explicit approval, reproducible
  repository snapshots and objective acceptance criteria.
- Keep raw prompts/tool outputs/repository content out of default A3M durable memory.
- Classify outcomes as verified, failed, unverified or unknown; never treat a successful
  assistant turn as a completed workflow.
- Use Git state, test/build outcomes and reviewer acceptance where available.
- Exclude incomplete/ambiguous records from success-rate labels; retain them for descriptive
  usage analysis.
- Compare fixed model, A3M legacy and A3M memory policies on the same reproducible tasks.

## 7. Existing A3M evaluation assets: what they do and do not prove

Existing commands:
- npm run eval:golden: deterministic route snapshot regression, not answer quality.
- npm run eval:routing: current prompt-feature/classifier checks; not a live multi-model
  output-quality tournament.
- npm run eval:shadow: existing legacy-vs-budget-adjusted heuristic comparison; it is
  not a memory-challenger quality benchmark.
- npm run eval:memory: synthetic locked-holdout memory benchmark by default; it currently
  fails the gate and must remain visible as a negative result.
- npm run eval:memory -- --memory-dir <dir>: observed chronological diagnostics on
  durable episodes; missing counterfactual outcomes remain unobserved.
- npm run pi:inventory, npm run pi:taxonomy, npm run pi:adapter: local Pi inventory,
  taxonomy and privacy-safe import tools; they do not themselves replay tasks or prove
  workflow success.

The RouterArena decision-only adapter is implemented in:
- `src/benchmark/routerArenaAdapter.ts`
- `scripts/routerarena_bridge.mjs`
- `benchmarks/routerarena/a3m_router.py`
- `benchmarks/routerarena/build_manifest.py`

Manifest generation is available through:
`npm run bench:routerarena:manifest -- --price-file <RouterArena/model_profiles.yaml> --mapping <candidate-mapping.json> --as-of YYYY-MM-DD --source <pinned-source-url> --out <manifest.json>`.

The official decision-only prediction smoke test, after installing the Python plugin into a local pinned RouterArena checkout, is:
`python router_inference/generate_prediction_file.py a3m-router sub_10 --no-optimality`
followed by:
`python router_inference/check_config_prediction_files.py a3m-router sub_10`.

**Validated locally (2026-12-27):** this command was run against the live `sub_10` dataset in an upstream RouterArena worktree (`00cb25a`); the 809-entry prediction file passed `check_config_prediction_files.py` (`ALL CHECKS PASSED`), as did the `full` (8,400 entries) and `robustness` (420 entries) prediction files. No paid model inference was run. It produces decisions only and does not call model inference or score the answers. See `docs/ROUTERARENA_LOCAL_RUN.md`.

The following adapters/commands remain planned, not implemented:
- npm run eval:llmrouterbench
- npm run eval:autobench
- npm run eval:agents -- --benchmark terminal-bench-3
- npm run eval:agents -- --benchmark swe-bench-pro-v2
- npm run eval:agents -- --benchmark bfcl-v4
- npm run eval:agents -- --benchmark tau-bench-2
- npm run eval:report:rank

Build thin adapters and manifests; do not duplicate upstream benchmark evaluators unless
A3M needs a documented extension. The first milestone is reproducible ingestion and one
small official slice, not downloading/running every dataset at once.

## 8. Delivery order and exit gates

1. Audit current eval harness, licenses, API compatibility and upstream setup requirements.
2. Define A3MBenchmarkRun, CandidatePoolManifest, TaskOutcome and
   BenchmarkSourceManifest schemas.
3. Implement one common baseline and A3M adapter interface.
4. Integrate RouterArena full/robustness evaluation-only tracks.
5. Integrate LLMRouterBench using one supported performance-cost dataset slice and identical
   candidate coverage.
6. Reproduce AutoBench cost/quality comparison, or document access/licensing blockers.
7. Add BFCL V4 and Terminal-Bench 3.0 live workflow adapters.
8. Add SWE-Bench Pro V2 and tau-bench 2.0 after the isolated execution harness is stable.
9. Add PWE reproducible tasks as a separate private track.
10. Run controlled comparisons, pre-register acceptance gates and publish the full scorecard.

No benchmark result activates memory routing by itself. Production activation still requires
representative evidence, calibrated uncertainty, safe canary/propensity logging, rollback
verification and explicit rollout approval.

## 9. Research sources

- RouterArena: https://github.com/RouteWorks/RouterArena
- LLMRouterBench (Findings of ACL 2026; leaderboard submissions opened December 2026):
  https://github.com/ynulihao/LLMRouterBench
- AutoBench router report (October 23, 2026): https://www.autobench.org/reports
- Terminal-Bench 3.0 (July 30, 2026): https://www.tbench.ai/news/terminal-bench-3-0
- SWE-Bench Pro V2 (September 22, 2026): https://labs.scale.com/leaderboard/swe_bench_pro_public_v2
- OpenAI note on SWE-bench Verified contamination (February 23, 2026):
  https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/
- BFCL V4: https://gorilla.cs.berkeley.edu/leaderboard
- tau-bench 2.0: https://github.com/sierra-research/tau2-bench
- SWE-bench Multilingual: https://www.swebench.com/multilingual

## 10. Actual execution results (2026-12-31, PR #85 branch `feat/coding-model-audit-report`)

Status labelling used below: **executed-offline** = no model inference; **selection-only** = RouterArena prediction validation only; **smoke test** = harness check only, not a score; **blocked** = not executed.

### 10.1 Benchmarks and versions actually executed

| Benchmark | Version / pinned input | Status |
|---|---|---|
| LLMRouterBench | official `bench-release.tar.gz` from `NPULH/LLMRouterBench` (40 models, 27 datasets, 27,203 tasks in the privacy-safe table) | **executed-offline** |
| RouterArena (`sub_10`) | pinned RouterArena commit `00cb25a470165b846a24bf3f2112d22dfc5758ce`; `model_cost/model_profiles.yaml` sha256 `ebd8cf1fa2969dc3b8d6812478fec4344f19f1e30f3fb7ea2ee503ba83c27d9c`; dataset `router_data_10.json` sha256 `96842944d14c981ef833e7cbcedb4bc1e2ce694d2433fe89b0706ab59f555a40` | **selection-only** |
| Terminal-Bench | `terminal-bench` 0.2.18 (Python 3.12 venv); dataset `terminal-bench-core==0.1.1` (80 tasks cached); Docker 29.8.2 (OrbStack) | **smoke test** (oracle agent) |
| SWE-bench Pro V2 | not installed / not cached | **blocked** |

### 10.2 Commands that really ran

```bash
# LLMRouterBench
node scripts/llmrouterbench_outcome_table.mjs --tarball /tmp/llmrouterbench.tar.gz \
  --out artifacts/benchmarks/llmrouterbench/outcomes.jsonl \
  --tasks-out artifacts/benchmarks/llmrouterbench/tasks.jsonl \
  --summary artifacts/benchmarks/llmrouterbench/coverage.json
node scripts/run_llmrouterbench_benchmark.mjs \
  --outcomes artifacts/benchmarks/llmrouterbench/outcomes.jsonl \
  --tasks artifacts/benchmarks/llmrouterbench/tasks.jsonl \
  --out artifacts/benchmarks/llmrouterbench-report.json \
  --md artifacts/benchmarks/llmrouterbench-report.md \
  --bootstrap-samples 10000 --min-complete-models 20 --min-tasks 50

# RouterArena selection-only (isolated HOME=/tmp/a3m-bench-home, placeholder keys)
npm run bench:routerarena:profiles -- --pretty --out artifacts/benchmarks/routerarena/a3m-profiles.json
python3 benchmarks/routerarena/build_manifest.py \
  --price-file artifacts/benchmarks/routerarena/model_profiles.yaml \
  --mapping artifacts/benchmarks/routerarena/candidate-mapping.json \
  --as-of 2026-12-31 \
  --source https://github.com/RouteWorks/RouterArena/blob/00cb25a470165b846a24bf3f2112d22dfc5758ce/model_cost/model_profiles.yaml \
  --out artifacts/benchmarks/routerarena/manifest.json
npm run bench:routerarena:run-manifest -- \
  --manifest artifacts/benchmarks/routerarena/manifest.json \
  --out artifacts/benchmarks/routerarena/run-manifest.json --split sub_10 \
  --dataset-hash 96842944d14c981ef833e7cbcedb4bc1e2ce694d2433fe89b0706ab59f555a40 \
  --source-commit 00cb25a470165b846a24bf3f2112d22dfc5758ce \
  --benchmark-name RouterArena --seed 13 --repeats 1 --status completed
# inside pinned worktree /tmp/ra-upstream-sub10 with the A3MRouter adapter registered:
HOME=/tmp/a3m-bench-home python3 router_inference/generate_prediction_file.py a3m-router sub_10 --no-optimality
HOME=/tmp/a3m-bench-home python3 router_inference/check_config_prediction_files.py a3m-router sub_10

# Terminal-Bench harness smoke test (oracle agent, no model inference)
/tmp/tb-venv/bin/tb datasets download -d terminal-bench-core==0.1.1
/tmp/tb-venv/bin/tb run -d terminal-bench-core==0.1.1 --n-tasks 5 --agent oracle --output-path /tmp/tb-runs
```

### 10.3 Result files and SHA-256 hashes

Artifacts live under the gitignored `artifacts/benchmarks/` directory (never commit raw prompts, completions, ground truth or licensed data).

| File | SHA-256 |
|---|---|
| `llmrouterbench-report.json` | `5fe4ec42e6ab8d9d08302258c08bee025649df4a468a0d12632c2982de2cfe80` |
| `llmrouterbench-report.md` | `7383242c6670464ea00d7adee08f86717578acbe5d997de984a5281bc775a6c7` |
| `routerarena-selection-report.json` | `e8bc581bcfd3811c765eed3e988a7ea4b630bb5ec7262fb58b1f8455b450481b` |
| `routerarena-selection-report.md` | `3c8860f6447e3444d6983648742821e48b167693d0981153034be0d0072a6308` |
| `routerarena/manifest.json` | `b8efc72c3e269a9e60813568c8e7cd022c84265648b8cc2c34ca879d71427409` |
| `routerarena/model_profiles.yaml` | `ebd8cf1fa2969dc3b8d6812478fec4344f19f1e30f3fb7ea2ee503ba83c27d9c` |
| `routerarena/router_data_10.json` | `96842944d14c981ef833e7cbcedb4bc1e2ce694d2433fe89b0706ab59f555a40` |
| `routerarena/a3m-router-sub_10-predictions.json` | `e32a5834ae976e3135aec94fbf9c813bb86ab971cd908862f33e462cc2efc697` |
| `routerarena/a3m-router-full-predictions.json` | `43f5c3ef131ecaec4378701cd514bfdaa402c9c416ae0dad0cbab80b3ffae597` |
| `routerarena/a3m-router-robustness-predictions.json` | `36a26fa1944eb2412c82145b67a179000d0f50ae9992f317bfdf3bb0c48f976f` |
| `terminal-bench-report.json` | `d26c1a29a43be86ac0d4e8ba1ffef274a72df14fa000e7503b95b0990c1c13c4` |
| `swe-bench-pro-v2-report.json` | `c134fede70fba01404d6b94cca8f25f97e9b80d7e515ad4ccdfb724c6092b9d0` |
| `comparison-table.md` | `50ac7ea9704b1230464ae340f44812d89da492ee1c6548e98df901ff0e1dea1e` |

### 10.4 Real outcome tables (LLMRouterBench)

- Evaluated: 22 slices; skipped: 8; failed: 0.
- Lifts available on 21 slices: mean -0.0736, median -0.0517, 4 better, 14 worse, 3 tied.
- Best: korbench/test +0.0755; worst: gpqa/test -0.3125.
- Skipped slices: arc-agi/v1, hle/subset_500, hle/test, mmlupro/test_3000, simpleqa/subset_500, simpleqa/test, swe-bench/verified, tau2/test (below 20 complete models or 50 tasks).

| Dataset / split | Tasks | Complete models | Random expected | Cheapest eligible | Best fixed (train split) | Oracle (diagnostic) | A3M memory selected-only | A3M coverage | Lift vs best fixed | Gap to oracle |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| aime/hybrid | 60 | 38 | 0.4640 | 0.6667 | 0.8750 | 0.9667 | 0.5833 | 1.0000 | -0.2917 | 0.3833 |
| arcc/test | 1172 | 20 | 0.8602 | 0.9382 | 0.9403 | 0.9744 | 0.9424 | 1.0000 | 0.0021 | 0.0320 |
| arenahard/test | 750 | 35 | 0.3159 | 0.0171 | 0.8347 | 0.9880 | 0.7797 | 0.9867 | -0.0321 | 0.2083 |
| arenahard_coding/test | 253 | 33 | 0.2757 | 0.0204 | 0.8052 | 0.9960 | 0.7260 | 0.9902 | -0.0517 | 0.2700 |
| arenahard_creative_writing/test | 250 | 33 | 0.3829 | 0.0206 | 0.9195 | 1.0000 | 0.9438 | 1.0000 | 0.0256 | 0.0562 |
| arenahard_math/test | 247 | 33 | 0.2280 | 0.0104 | 0.6623 | 0.9514 | 0.6757 | 0.9798 | 0.0000 | 0.2757 |
| bbh/test | 1080 | 20 | 0.6090 | 0.8264 | 0.8843 | 0.9944 | 0.8241 | 1.0000 | -0.0602 | 0.1704 |
| emorynlp/test | 697 | 20 | 0.3485 | 0.3441 | 0.3441 | 0.7590 | n/a | 0.0000 | n/a | n/a |
| finqa/test | 1147 | 20 | 0.5963 | 0.6972 | 0.7473 | 0.8832 | 0.6731 | 0.7930 | -0.0934 | 0.2101 |
| gpqa/test | 198 | 38 | 0.5258 | 0.4750 | 0.7875 | 1.0000 | 0.4750 | 1.0000 | -0.3125 | 0.5250 |
| humaneval/test | 164 | 22 | 0.5721 | 0.6212 | 0.9242 | 0.9878 | 0.7879 | 1.0000 | -0.1364 | 0.1999 |
| kandk/test | 700 | 20 | 0.3356 | 0.4786 | 0.7464 | 0.9957 | 0.6429 | 1.0000 | -0.1036 | 0.3529 |
| korbench/test | 1250 | 20 | 0.3720 | 0.5360 | 0.5800 | 0.7792 | 0.7925 | 0.1060 | 0.0755 | -0.0133 |
| livecodebench/test | 1055 | 38 | 0.4878 | 0.6066 | 0.8578 | 0.9213 | 0.7204 | 1.0000 | -0.1374 | 0.2009 |
| livemathbench/test | 121 | 35 | 0.5277 | 0.7551 | 0.7755 | 0.8512 | 0.7551 | 1.0000 | -0.0204 | 0.0961 |
| math500/test | 500 | 20 | 0.7010 | 0.9450 | 0.9150 | 0.9880 | 0.9450 | 1.0000 | 0.0300 | 0.0430 |
| mathbench/test | 150 | 20 | 0.6357 | 0.9167 | 0.9167 | 1.0000 | 0.9167 | 1.0000 | 0.0000 | 0.0833 |
| mbpp/test | 974 | 20 | 0.5222 | 0.6103 | 0.7436 | 0.9374 | 0.7429 | 0.9974 | 0.0000 | 0.1944 |
| medqa/test | 1273 | 20 | 0.6123 | 0.7353 | 0.8333 | 0.9843 | 0.6696 | 0.8843 | -0.1752 | 0.3147 |
| meld/test | 1232 | 20 | 0.4755 | 0.4726 | 0.5619 | 0.8799 | 0.5082 | 0.9939 | -0.0531 | 0.3717 |
| mmlupro/test_1000 | 1001 | 36 | 0.6386 | 0.6758 | 0.8529 | 0.9690 | 0.6701 | 0.9676 | -0.1830 | 0.2989 |
| winogrande/valid | 1267 | 20 | 0.6878 | 0.8028 | 0.8323 | 0.9968 | 0.8043 | 0.9980 | -0.0277 | 0.1925 |

### 10.5 RouterArena selection-only (all three tracks)

- 21 A3M profile records inventoried (`artifacts/benchmarks/routerarena/a3m-profiles.json`).
- Pinned RouterArena commit `00cb25a470165b846a24bf3f2112d22dfc5758ce`; price file `model_cost/model_profiles.yaml` SHA-256 `ebd8cf1fa2969dc3b8d6812478fec4344f19f1e30f3fb7ea2ee503ba83c27d9c`.
- Candidates (4): `openai/gpt-oss-120b`, `google/gemini-2.5-flash`, `MiniMax-M3`, `gpt-oss-20b`.
- Official selection-only checks passed for all three tracks (`generate_prediction_file.py --no-optimality` exit 0, `check_config_prediction_files.py` exit 0: ALL CHECKS PASSED):

| Track | Predictions | Distinct models | Top model share | Effective number of models | Distribution |
|---|---:|---:|---:|---:|---|
| sub_10 | 809 | 3 | 0.943 | 1.293 | MiniMax-M3: 763, gpt-oss-20b: 26, google/gemini-2.5-flash: 20 |
| full | 8400 | 3 | 0.952 | 1.254 | MiniMax-M3: 7995, google/gemini-2.5-flash: 209, gpt-oss-20b: 196 |
| robustness | 420 | 3 | 0.933 | 1.323 | MiniMax-M3: 392, gpt-oss-20b: 22, google/gemini-2.5-flash: 6 |

- **Not an official score.** The adapter is legacy-stateless only (it is not evidence about the memory challenger), RouterArena is evaluation-only (no training/tuning), and the official inference/scoring stage (paid model calls) was not run.
- Prediction file SHA-256: sub_10 `e32a5834ae976e3135aec94fbf9c813bb86ab971cd908862f33e462cc2efc697`, full `43f5c3ef131ecaec4378701cd514bfdaa402c9c416ae0dad0cbab80b3ffae597`, robustness `36a26fa1944eb2412c82145b67a179000d0f50ae9992f317bfdf3bb0c48f976f`.

### 10.6 Terminal-Bench smoke test

- 5 tasks requested; 4 produced trial results and all 4 resolved (tb reported accuracy 1.0); `eval-mteb` produced no result (17m Docker compose build in the log).
- Oracle agent only — **not A3M routing, not a benchmark score**.

### 10.7 Known limitations

See `artifacts/benchmarks/benchmark-limitations.md` and `cost-estimate.md`. In short: the LLMRouterBench split reuses evaluation outcomes (exploratory); `legacy_a3m` is unavailable offline; RouterArena is legacy-stateless only; Terminal-Bench is a harness smoke test; SWE-bench Pro V2 is blocked; no paid inference was run; the local dogfood policy is not independent of the candidate code.
