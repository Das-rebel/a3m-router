# Research Evidence for A3M Router V3

These are **design inputs**, not endorsements and not claims that any system
implements A3M's architecture. Bibliographic metadata below was written from
knowledge and was **not re-verified online in this session**; confirm every arXiv id
and claim against the primary source before citing it in a paper.

| Source | Mechanism used here | Applicability | Limitations |
|---|---|---|---|
| RouteLLM (Ong et al., 2024) — https://github.com/lm-sys/RouteLLM | Learn routing from preference/quality data with cost trade-offs | Justifies separating quality from cost in the utility, and using pairwise evidence | Preference-trained routers need large labelled data; A3M has none yet, so priors remain uninformed |
| RouterBench (Hu et al., 2024) | Evaluation protocol across models/tasks with quality and cost | Frames the benchmark programme and the oracle upper bound | Static offline benchmark cannot capture online exploration or drift |
| Thompson (1933); Chapelle & Li (2011), "An Empirical Evaluation of Thompson Sampling" | Posterior sampling for exploration | Core selection policy; exploration emerges from uncertainty | Assumes a parametric likelihood; Beta-Binomial is only approximate for real task outcomes |
| Dueling bandits (Yue, Broder, Kleinberg & Joachims, 2012) | Pairwise preference learning without universal gold labels | Basis for the planned `PairwiseOutcome` model | Requires noisy-comparison assumptions; pairwise evidence must not be double-counted with absolute scores |
| Value of information (Howard, 1966) | Expected gain of an action minus its cost | `valueOfInformation.ts` for escalation/parallel calls | Exact VOI needs nested expectation; A3M uses a caller-supplied approximation |
| Test-time compute scaling (Snell et al., 2024) | Spend more compute only when it has expected value | Justifies the adaptive harness modes | Optimal allocation depends on a task-specific verifier; without one, extra compute is unverifiable |
| Moonshot Kimi K2 technical report (2025) | Long-horizon agentic execution, tool use | Harness design inspiration | Internal MoE expert routing is **not** external provider selection; do not conflate them |
| Agent harness patterns (Kimi/Anthropic/OpenAI engineering docs) | Task ownership, bounded tools, checkpoints, budgets, resumability | Stage F planner controls | Vendor-specific; A3M keeps its own bounded, provider-agnostic contracts |
| Optimal foraging / response thresholds (ecology literature) | Niche specialisation, adaptation, exploration | Hill-form activation with learned thresholds | Biological analogy is motivational only; the Hill curve is a candidate model, not a validated law |

## What A3M borrows vs. what is original

Borrowed: posterior sampling (bandits), quality/cost trade-off framing (RouteLLM,
RouterBench), VOI as a stopping rule, bounded-harness controls.

A3M-specific: the combination of (a) niche-keyed, version-isolated posteriors over
provider *and* model identity, (b) strict separation of transport from task quality in
both the posterior and the ecology, (c) an append-only replayable ledger as the single
source of learning, and (d) hard-gate-before-utility decisions.

## Evidence A3M does **not** yet have

- No measured calibration or task-success improvement on real workloads.
- No verifier with an established reliability estimate.
- No online deployment data. All current results are unit/property tests.
