# External Benchmark Integration Audit

Status: implementation audit updated after the first RouterArena adapter slice.
Date: 2026-12-27.
Target branch: `implementation/router-memory-phase-0-1`.

## Executive conclusion

A3M now has a RouterArena selection-only adapter core, an official `BaseRouter` plugin,
a JSONL Node bridge with startup handshake and exact candidate-pool parity checks, a pinned-price
manifest builder, and a read-only A3M profile inventory command (`npm run bench:routerarena:profiles`).
The Python and TypeScript adapters have fixture tests. On 2026-12-27 the adapter was run against an upstream RouterArena worktree (`00cb25a`) for `sub_10` (809 tasks), `full` (8,400 tasks) and `robustness` (420 tasks); all three prediction files passed `check_config_prediction_files.py` (`ALL CHECKS PASSED`). No paid model inference, official evaluation, leaderboard submission or scored result exists. See `docs/ROUTERARENA_LOCAL_RUN.md`.

Three constraints remain decisive:

1. Every RouterArena model alias must map explicitly to an available A3M profile and canonical provider/model/version identity. Incomplete or ambiguous cohorts fail closed.
2. Price parity is checked between the exact pinned RouterArena YAML and A3M's loaded `MODEL_PROFILES`. A candidate cohort that A3M cannot represent at the same rates must be excluded and reported, not approximated.
3. `A3M_DECISION_ENGINE=memory` does not make `routeQuery` return a memory decision. The V1 RouterArena adapter intentionally evaluates the legacy selector only. A memory-policy submission needs a separate frozen-snapshot adapter trained only from allowed non-RouterArena data.

No paid inference or leaderboard submission has been performed.

## 1. Existing A3M evaluation assets

| Asset | What it measures | What it does not prove |
|---|---|---|
| `npm run eval:golden` | Deterministic route snapshot regression | Model answer quality or external router rank |
| `npm run eval:routing` | Prompt feature / routing classifier checks | Live candidate-by-task output quality |
| `npm run eval:shadow` | Legacy versus budget-adjusted heuristic divergence and projected cost | Memory challenger quality or counterfactual task success |
| `npm run eval:memory` | Synthetic locked-holdout memory policy comparison | Real-world model superiority; current synthetic gate is a known negative |
| `npm run eval:memory -- --memory-dir <dir>` | Chronological diagnostics from observed A3M episodes | Outcomes for candidates never observed |
| `src/benchmark/modelTournament.ts` | Injected-executor all-candidate matrix, locked holdout, training-only memory, global/historical/legacy/structured/hybrid/oracle comparisons | A public leaderboard score until an official adapter and compatible outcomes are supplied |
| `npm run pi:inventory`, `pi:taxonomy`, `pi:adapter`, `pi:corpus` | Local Pi usage, privacy-safe observations, and replay-corpus provenance | A public benchmark or independently verified task success |

A3M already has a reusable memory challenger interface (`selectWithMemoryChallenger`), a durable episode store, and an all-candidate evaluation engine in
`src/benchmark/modelTournament.ts`. That harness accepts an injected executor, builds
training memory only from the training split, keeps a locked holdout, and compares historical,
global-best, optional legacy, structured-memory, hybrid-memory and oracle policies. Reuse it
for outcome-table evaluation instead of creating a second tournament engine. The legacy
production selector remains authoritative. Do not change that rollout contract for benchmark
convenience.

### Historical RouterArena submission and stale local tools

The historical A3M submission proposal to the router-evaluation project was closed
without merge. [Review the archived proposal record](https://github.com/RouteWorks/RouterArena/pull/144).
Its description set out expected performance around 76% accuracy and did not establish an
accepted official result. The upstream public ranking table inspected on 2026-12-27 does not
list A3M. Earlier publicity drafts used an unverified composite-score/accuracy pairing and
unsupported placement language. Those statements are not backed and have been removed.

Two checked-in scripts are not valid alternatives to the official adapter:
- `scripts/benchmark-local-routerarena.ts` synthesises a query from a cached answer's
  `global_index` and hard-codes the actual tier as `free`; it does not evaluate RouterArena
  prompts or answer quality.
- `scripts/routerarena_ensemble.js` calls six models per query and uses majority voting.
  That is a paid ensemble, not a router-selection policy, and it does not implement the
  official BaseRouter decision contract.

Do not run either script as an A3M RouterArena score. Preserve them only as historical code
until separately reviewed for archival/removal.

## 2. RouterArena integration audit

Upstream:
- Repository: https://github.com/RouteWorks/RouterArena
- Code license: Apache-2.0 (confirmed from upstream LICENSE).
- Dataset policy: evaluation-only. The upstream README explicitly prohibits training, fitting, calibration or tuning on RouterArena prompts, labels, templates, evaluation configs or other submissions' answers.
- Router plugin: subclass `router_inference.router.base_router.BaseRouter`; implement `_get_prediction(query) -> model_name`.
- Official generation: `router_inference/generate_prediction_file.py <router_name> <split>`.
- Splits: `sub_10` for smoke testing, `full` for complete local/official evaluation, and `robustness` for prompt-perturbation evaluation.
- Official prediction validation: `router_inference/check_config_prediction_files.py`.
- Inference/scoring are separate: `llm_inference/run.py` obtains model responses; `llm_evaluation/run.py` evaluates them. Generating route decisions alone is not a completed score.

### Safe adapter shape

Use the upstream BaseRouter and official prediction-file generator. Keep A3M's adapter in this repository or a clearly separated integration package; do not copy upstream evaluator code.

The plugin receives only the query string and returns one model name from its configured model list. It must not inspect the RouterArena dataset name, category, labels, score files, global index, prompt template metadata, or evaluation config when choosing a model.

A3M aliases must be defined in a checked-in example manifest, for example:

```json
{
  "routerarena_model_name": "gpt-4o-mini",
  "a3m_candidate_id": "openrouter/openai/gpt-4o-mini@<explicit-or-unknown-version>"
}
```

The example above is illustrative only; the actual A3M candidate ID must be verified against a user's installed provider configuration. Never guess model aliases or versions.

At adapter startup:
- verify that every RouterArena candidate has exactly one explicit A3M mapping;
- verify that each A3M candidate exists and is eligible in the isolated runtime profile;
- fail closed on missing mappings or duplicate aliases;
- report the common candidate pool and coverage;
- map the selected A3M candidate back to the exact RouterArena model name in its config;
- record the decision policy, candidate-pool hash, price-manifest hash and A3M commit.

### Cost and candidate-pool fairness

RouterArena expects model prices in its own `model_cost/model_profiles.yaml` and evaluates model-generated responses after routing. A3M's current catalogue comments describe manually configured estimates and state that pricing is not fully verified.

The A3M adapter must not silently mix:
- RouterArena's inference price manifest;
- A3M's stale or manually configured provider costs;
- current provider prices;
- a different model pool.

The run must pin a dated price manifest and configure A3M's routing profile to the same rates where its policy uses price. Actual billed cost remains measured by the official inference pipeline when available.

**Confirmed A3M code issue:** `routeQueryLegacy` computes its dynamic cost percentiles from `Object.values(profiles)`, i.e. the full configured profile catalogue, while a benchmark caller may pass a narrower `available_models` list. This makes the decision context depend on models outside the benchmark candidate pool. The pool-change diversity reset also currently references the full profile set. Fix or explicitly eliminate these dependencies before claiming a fair RouterArena score.

### Spend controls

- Run the official `sub_10` decision-generation stage first.
- Do not run `llm_inference/run.py` until the user approves a cost estimate and model pool.
- The official prediction generator can add optimality rows for other models in the pool on `sub_10` and `full`; these increase inference calls. Surface that multiplier in every estimate.
- For robustness-only route-flip measurements, use the official robustness path; do not launch extra completions unless required by the protocol.
- Pin the RouterArena git SHA and exact split files.

### Dataset licensing

The RouterArena repository code is Apache-2.0. That does not by itself establish redistribution rights for all datasets or cached model outputs. Read the Hugging Face dataset card and task-specific terms before copying, storing, publishing or redistributing any dataset rows or outputs.

## 3. LLMRouterBench integration audit

Upstream:
- Repository: https://github.com/ynulihao/LLMRouterBench
- Repository README states MIT licensing for original project code and benchmark contributions, while the LICENSE explicitly says third-party datasets/code retain their own licenses.
- The repository advertises 33 models, 21+ datasets, 10 routing baselines, 400K+ instances and performance-only plus performance-cost settings.
- Standardized data fields include dataset/split/model/record identifiers, prompt, prediction, ground truth, score, token counts and cost.
- `BaselineDataLoader` supports iterator loading and `split_by_dataset_then_prompt`; the latter keeps all model records for the same prompt on one side of the split and supports OOD datasets.

### Recommended evaluation method

Use the benchmark's normalized per-model records as an offline outcome table. The router sees only the task input and the eligible candidate list. It must not see test-set scores, cached answers or outcome labels before choosing.

For the memory challenger:
- construct memory only from the approved training split;
- convert a dataset score to verification evidence only through a dataset-specific adapter with documented score semantics;
- retain source dataset, split, verifier/scorer and score provenance;
- do not treat incomparable benchmark scores as one universal quality label;
- evaluate on the untouched test split and report in-domain/OOD separately.

For the global best-single baseline, select the model using training/validation only. Calculate the per-instance oracle only after all candidate outcomes are available, and report it as an upper bound.

Candidate-pool parity is a hard requirement. The 33-model advertised pool is not automatically the A3M-supported pool. Start with one small cohort whose candidates are actually available through A3M. Report missing candidates and a distinct cohort if exact parity is impossible.

Do not mirror third-party datasets into the A3M repository. Use upstream loaders or a locally provisioned, license-compliant data directory. Pin the upstream SHA and file/dataset hashes.

## 4. AutoBench integration audit

Source: https://www.autobench.org/reports

The public October 23, 2026 report describes a pre-registered router audit on 252 long-form questions, 17 router configurations, billed prices and 10,000 resamples. The public report is evidence about the published experiment, not proof that the underlying task data and runner are openly redistributable.

Action:
- request/verify access to the exact frozen data and protocol before calling an experiment an official reproduction;
- if unavailable, implement a clearly labelled independent replication of the methodology on a permitted dataset;
- use actual billed costs and paired bootstrap intervals;
- keep best fixed-model and cheapest-eligible baselines;
- do not claim an AutoBench leaderboard result without its accepted protocol and artifact.

## 5. Agent-work benchmarks

These are model/workflow benchmarks, not pure router leaderboards. They must be run with the same agent harness, system prompt, tools, context policy, turn/action limits, sandbox and verifier across all router policies.

| Benchmark | Best A3M use | Integration caveat |
|---|---|---|
| BFCL V4 | Function selection, arguments, multi-turn and agentic tool execution | Distinguish native tool support from prompt-based function-call workarounds; pin BFCL evaluator/data commit |
| Terminal-Bench 3.0 | Terminal and engineering workflow completion | Pin Harbor and task release; isolate task and verifier containers; high live-inference cost |
| SWE-Bench Pro V2 | Long-horizon software engineering | Use V2's locked protocol and pristine re-grading; document remaining verifier risks |
| tau-bench 2.0 | Multi-turn airline, retail and telecom task completion | Start with frozen English text tasks; pin the 2.0 task set; keep post-hoc quality judges separate from task reward |

Do not headline SWE-bench Verified as a frontier coding score; use SWE-Bench Pro V2. Do not compare A3M plus one agent harness with another vendor's full proprietary agent.

## 6. Implementation status and remaining constraints

### 6.1 Candidate-pool isolation: implemented

`src/routing/advancedRouter.ts` now scopes:
- cost percentiles to eligible models from the explicit candidate list;
- budget reference to that same requested candidate list;
- adaptive provider statistics to eligible candidates;
- diversity-history reset identity to the configured candidate pool, not the complete local catalogue.

Regression tests in `tests/routing/routerScoring.test.ts` cover out-of-pool high-cost models and diversity-state isolation. This is also a general route correctness fix, not a RouterArena-only workaround.

A separate pure candidate-profile API is still a possible follow-up. The current RouterArena adapter deliberately uses the real legacy selector and a dedicated temporary A3M provider configuration, while failing closed when its exact model/price mapping is not represented.

### 6.2 Separate policies honestly

- `legacy`: run the legacy selector over the benchmark candidate manifest.
- `memory`: call `selectWithMemoryChallenger` directly with the frozen memory snapshot and candidate manifest. Do not use `A3M_DECISION_ENGINE=memory` as if it made `routeQuery` return the challenger choice. The initial RouterArena adapter supports `legacy-stateless` only.
- `global`, `cheapest`, `random`: benchmark-only baselines with frozen/seeded definitions.

No benchmark task or test outcome may be written back to training memory during evaluation. Record a snapshot hash and open the memory store read-only, or load/export an immutable snapshot before evaluation.

### 6.3 Benchmark audit record

Each run records A3M commit, upstream commit, dataset split/hash, candidate manifest/hash, price snapshot, policy version/config, prompt/decision hash, per-query selected candidate, unsupported/missing candidate coverage, router overhead, inference cost and verifier/scorer provenance.

Do not persist raw benchmark prompts or completions in A3M's default durable evidence memory. Any raw artifacts required by an upstream evaluator stay in its approved local benchmark directory with its own access controls and retention policy.

## 7. Implementation status and next steps

1. [Done] Confirm upstream RouterArena BaseRouter, prediction generator, official prediction checker, model price schema and evaluation-only restriction.
2. [Done] Correct candidate-pool cost/budget/score/diversity isolation and add regression tests.
3. [Done] Add TypeScript RouterArena manifest validation and stateless legacy selection adapter.
4. [Done] Add Node JSONL bridge, Python BaseRouter plugin, startup handshake, exact RouterArena model-pool parity, explicit candidate-mapping example and manifest builder.
5. [Done] Add read-only A3M profile inventory (`bench:routerarena:profiles`) and tests for TypeScript selection, manifest building, malformed aliases/date formats, Python bridge startup and pool mismatch.
6. [Done] Install the plugin into a pinned local RouterArena checkout (`routeworks/main` `00cb25a`), construct a supported common candidate cohort (4 shared models), build the manifest and generate/validate `sub_10`, `full` and `robustness` predictions. See `docs/ROUTERARENA_LOCAL_RUN.md`.
7. [Done] Inspected output coverage (809 / 8,400 / 420), selection distribution, model-name validity, candidate-pool hash and determinism (two `sub_10` runs byte-identical). No provider inference was needed for this stage. See `docs/ROUTERARENA_LOCAL_RUN.md`.
8. [Approval required] Estimate call count and spend before RouterArena's separate inference/evaluation stages. Estimates are recorded in `docs/ROUTERARENA_LOCAL_RUN.md` (RouterArena `sub_10`: 809 calls, `full`: 8,400 calls, `robustness`: 420 calls; estimated inference cost at 512 output tokens: $0.56 / $5.83 / $0.28). No paid inference has been run.
9. [Done] Added LLMRouterBench offline outcome-table adapter with prompt-level train/test isolation and reuse of `src/benchmark/modelTournament.ts`. See `docs/LLMROUTERBENCH_ADAPTER.md` (measured `aime/hybrid` slice: 60 tasks, 38 complete models; hybrid memory 0.8750 equals global baseline 0.8750 with higher cost; gate `insufficient_evidence` due to no historical baseline).
10. Reproduce AutoBench only if exact protocol/data access is verified; otherwise label it an independent replication.
11. Add BFCL V4 and Terminal-Bench 3.0 adapters; then SWE-Bench Pro V2 and tau-bench 2.0.
12. Publish per-benchmark scorecards separately, with confidence intervals and common-pool coverage.
13. Keep production routing legacy until independent, representative evaluation and controlled rollout gates pass.

## 8. Commands planned but not implemented

The following are roadmap commands, not current working package scripts:
- `npm run eval:routerarena`
- `npm run eval:llmrouterbench`
- `npm run eval:autobench`
- `npm run eval:agents -- --benchmark <name>`
- `npm run eval:report:rank`

Use dry-run and fixture-only tests in CI. Never place live model inference or large dataset downloads in ordinary CI.
