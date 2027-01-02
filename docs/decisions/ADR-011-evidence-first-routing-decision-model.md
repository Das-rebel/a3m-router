# ADR-011: Evidence-first routing decision model, not a replacement judge

- Status: Accepted (architecture and safety invariants)
- Date: 2026-12-31
- Owners: A3M maintainers
- Informs: ADR-001, ADR-002, ADR-003, ADR-005, ADR-008, ADR-009
- Replaces: no current production selector; it does not authorise a routing rollout

## Context

A3M previously exposed `jev-auto` as a model-selection mode. That decision head has already been removed. In the current gateway, `jev-auto` is a deprecated compatibility alias for `auto`; it follows the same legacy heuristic path. There is no active Jev inference or decision model in the production routing path.

The production `auto` route is still a handcrafted heuristic in `src/routing/advancedRouter.ts`. The legacy `updateModelProfile()` helper also previously allowed unverified caller ratings to change a model's quality prior; that quality update is now deprecated and disabled. It combines keyword/regex task features, manually assigned model strengths and quality scores, price tiers, complexity weights and a diversity adjustment. The V4 memory challenger is shadow-only. The separate Monte Carlo shadow policy samples a process-local posterior, but this route has no complete durable, authenticated feedback-update path for that posterior. Neither experimental policy currently has evidence to replace the production selector. The branch now includes `src/routing/decisionPolicy.ts`: a versioned policy contract, shared eligibility gate, registry and legacy/memory/cheapest/random built-ins. It is exported and test-covered, but `routeQuery()` still calls the legacy heuristic directly and records its challengers separately; the registry is not yet the central request-time route path. Its current output selects a candidate, not an execution topology such as single-call, fallback or parallel ensemble. [ADR-012](ADR-012-preserve-router-execution-product.md) preserves the gateway and execution surface and records these next integration seams.

Recent benchmark evidence does not justify a promotion:

- LLMRouterBench offline exploratory sweep: mean memory selected-only lift of -7.36 percentage points versus the training-split best-fixed comparator across 21 slices with comparable lift; 4 better, 14 worse, 3 tied. The release exposes evaluation splits, so its internal 60/40 reuse is exploratory, not an independent holdout.
- RouterArena selection-only adapter is legacy-stateless and concentrated 93.3–95.2% on MiniMax-M3 across its three tracks. It is not an official scored run and does not evaluate the memory policy.
- The Terminal-Bench run used an oracle agent, not A3M routing. SWE-bench Pro V2 has not run.
- The synthetic memory evaluation remains below its gate. No paid inference has been run for the external agent benchmarks.

These observations argue against replacing the heuristic with another unvalidated single-model judge. The immediate goal is a better decision architecture and fair policy comparison, not a cosmetic new model name.

## Decision

### 1. Retire Jev as a decision-model dependency

- Do not reintroduce the old Jev decision head or use `jev-auto` as the name of a new capability.
- Keep `jev-auto` as a deprecated request-compatibility alias of `auto` for the current compatibility window.
- Document clearly that `auto` is currently heuristic and that memory routing is shadow-only.
- New decision policies must be named by their actual policy/version, not by a legacy alias.

### 2. Adopt a layered, pluggable Evidence-First Decision Model (EFDM)

The routing decision is a pipeline with separately testable layers. No single classifier or weighted score may bypass a hard gate.

1. **Eligibility and policy gate**
   - Filter unavailable providers, credential failures, safety/policy restrictions, required modality, tool/streaming support, context window, provider restrictions and caller budget before any ranking.
   - A candidate outside the caller's explicit pool is never selectable.
   - Unknown price is not zero and cannot satisfy an explicit estimated-cost ceiling. Configured estimates are not a guarantee of the provider's final billed amount.
   - Capability values remain unknown until explicitly declared or observed. Never manufacture `supportsTools` or `supportsStreaming`.
2. **Task and workflow context**
   - Start with deterministic, privacy-minimising features and structured request metadata.
   - Preserve session/workflow stage, tool requirements, current model, cache state, remaining time/budget and typed failure signals.
   - An optional small local classifier may help only when deterministic classification is ambiguous and the decision could change. It must emit a versioned schema and calibrated confidence, have a strict timeout, and fail back to the deterministic path. It is not a default additional inference call.
3. **Evidence estimator**
   - Estimate independently verified task completion directly from task-level outcomes.
   - Keep verified task quality, transport reliability, response usability, cost, latency, safety, verifier provenance and freshness as separate dimensions.
   - Do not assume those dimensions are independent and multiply their point estimates as a proxy for task success unless an empirical calibration study validates that factorisation.
   - Use exact provider/model/version identity. Unknown versions remain unknown and do not silently inherit a newer or older version's reputation.
   - Use hierarchical shrinkage for sparse task niches: exact candidate-version/task-family evidence first, then cautious broader priors. Broad priors must not be presented as customer-specific proof.
   - Similarity is retrieval relevance, not proof. Weak lexical/fuzzy matches must not count as full-strength independent task outcomes. Calibrate retrieval weighting and duplicate handling on a clean chronological holdout before allowing it to affect selection.
4. **Decision policy**
   - Policies implement a common interface and receive the same eligible candidate set, task context, evidence snapshot, constraints and pricing snapshot.
   - Policies return a selected candidate, ranked fallbacks, calibrated confidence/uncertainty, reason codes, estimated full-workflow cost, and the evidence IDs used.
   - The decision objective is lexicographic: satisfy safety/capability/budget constraints; meet the registered quality or non-inferiority floor; then minimise expected cost per independently verified completed task under latency and deadline constraints.
   - Include retries, fallback calls, model switching and lost prompt-cache value in workflow cost. Do not optimise one request in isolation when it is a step in a longer task.
   - When evidence is insufficient, back off to the pre-registered incumbent (currently legacy A3M), not to an arbitrary cheap model.
5. **Session and agent-stage controller**
   - Default to session affinity when the workflow benefits from stable context or provider prompt caching.
   - Before switching providers/models, consider increasing reasoning effort or allowing a bounded repair attempt where the workflow and policy permit it.
   - Switch when there is a typed signal: provider outage/rate limit, repeated tool-call failure, no progress, failed verifier/checkpoint, context exhaustion, latency/deadline breach or budget guard.
   - Keep stage state explicit: plan, act/tool, observe, repair, verify, finalise. A coding agent's task should be judged at the verifier boundary, not at a successful HTTP response.
   - Record the cost and outcome of the complete trajectory, not only the final model request.

### 3. Compare decision-model candidates; do not crown one in advance

Keep the following as explicit experimental policies behind the same interface:

| Candidate | Role in A3M evaluation | Trade-off / limitation |
|---|---|---|
| Legacy A3M heuristic | Production incumbent and rollback | Fast and local, but hand-tuned feature/quality rules and static model tags need calibration. |
| A3M evidence/memory policy | Customer-specific challenger | Most aligned with A3M's differentiation, but current benchmark results are negative/inconclusive and retrieval/evidence calibration needs work. |
| RouteLLM-style pairwise router | Lightweight trained baseline for choosing between stronger and cheaper models | A useful low-latency baseline; its pairwise training setup is not by itself a complete multi-candidate, version-aware, workflow-memory solution. |
| RouterDC-style dual-contrastive router | Trainable multi-candidate/query-to-model ranking baseline | More directly tests a learned task-to-model representation; needs permitted training data, calibration, version handling and lifecycle controls. |
| Small classifier / router model | Optional classifier for ambiguous tasks or candidate preference | Adds inference cost/latency and can be miscalibrated. It must demonstrate positive value of information over deterministic features. |
| Session/stage-aware policy inspired by NeMo Switchyard | Coding and tool-agent workflow controller | Targets multi-step agent state, tool results and recovery; not a drop-in general chat router. |
| Thompson/Bayesian bandit | Low-risk exploration policy after evidence ingestion is trustworthy | Can manage uncertainty, but is unsafe as a substitute for verified task-quality data or hard policy gates. |

External comparison references:

- OpenRouter Auto Router: https://openrouter.ai/docs/guides/routing/routers/auto-router
- OpenRouter Auto Code: https://openrouter.ai/blog/announcements/auto-and-auto-code-routers/
- LiteLLM Auto Routing: https://docs.litellm.ai/docs/proxy/auto_routing
- RouteLLM: https://github.com/lm-sys/RouteLLM
- RouterDC: https://arxiv.org/abs/2409.19898
- NVIDIA NeMo Switchyard: https://docs.nvidia.com/nemo/agent-toolkit/latest/switchyard/index.html

The point is to benchmark the policies, not to copy or claim parity with their complete commercial products. OpenRouter and LiteLLM are external comparison targets. A3M's differentiator must remain the customer-controlled, version-aware and verifier-backed execution evidence, not another prompt classifier or bandit formula.

### 4. Require a common experimental protocol

- Every policy receives the same task, session context, per-request eligible candidate pool, model versions, price snapshot, tools, context limits, retry budget and cache conditions.
- Compare at minimum: best fixed model, cheapest eligible model, random eligible, legacy A3M, A3M memory, A3M memory plus fallback, and any available published router baseline.
- Separate offline outcome-table ranking from live end-to-end agent execution. Never merge them into a single score.
- Respect upstream dataset licences and splits. RouterArena evaluation data must not be used for training, tuning, calibration or constructing memory. Do not train on LLMRouterBench evaluation splits.
- For end-to-end coding, use official Terminal-Bench and SWE-bench Pro V2 harnesses/verifiers. The controller signs the official verifier result outside the agent/candidate container.
- Report paired same-task results, confidence intervals, per-domain performance, selection coverage, cold-start behaviour, routing concentration, actual billed cost, cost per verified success, median/p95 completion time, cache hits/misses, switches and fallbacks.
- Record model/policy versions, data hashes, seeds, runtime and provenance in every report.

### 5. Keep decision models replaceable; keep the gateway stable

Introduce a versioned policy interface and registry rather than allowing a model choice to leak through the proxy code. A future model can be an ONNX/local classifier, a RouteLLM/RouterDC-style scorer, a Bayesian policy or a session-stage controller. The proxy should continue to consume the same route-decision contract.

Every policy must have:
- a deterministic fallback;
- a per-decision reason and evidence provenance;
- a reproducible version/config hash;
- bounded latency and resource budgets;
- explicit availability/capability/budget compliance;
- shadow logging and evaluation hooks;
- a rollback to legacy.

No LLM decision model is permitted to bypass these gates.

## Implementation consequences on PR #85

The following routing corrections are included on this branch:

- Shadow/memory challengers now receive only the models that passed the legacy selector's eligibility diagnostics.
- Tool and streaming capability are no longer asserted as `true` without provider metadata.
- Provider registration distinguishes a supplied price from the default zero placeholder; missing price is not treated as free.
- Cost-aware legacy scoring does not award an unknown-priced candidate the free-tier advantage.
- `routeBatch` accepts an optional explicit candidate pool, uses only the per-prompt eligible candidates, intersects eligible candidates for `same_model`, and fails closed when no known-priced eligible candidate meets an explicit `max_cost_per_prompt`.

The batch ceiling is calculated from configured USD-per-million estimates and approximate token counts; it is not a provider-side billing guarantee. These changes improve correctness and fail-safe behaviour. They do **not** demonstrate that a learned router is better. CI and routing tests must pass before the branch is considered ready.

## Rollout gates

- Production stays on legacy until a pre-registered, independent, adequately powered holdout shows a real advantage.
- Proposed commercial hurdle: at least 15% lower cost per independently verified successful task versus the incumbent, with no meaningful pass-rate degradation. The non-inferiority margin and sample size must be registered before holdout outcomes are observed.
- Require the memory challenger and any replacement policy to beat both best-fixed and legacy policies on matched tasks. No promotion from RouterArena selection-only predictions or self-dogfood.
- Start with one coding-agent design partner or a frozen A3M-owned workload with permitted data and objective acceptance criteria.
- The memory policy remains shadow-only until these gates pass. `activationAllowed` remains false.
- No paid inference without a written task/policy/repeat count, expected-call calculation, pinned price snapshot, min/expected/conservative spend estimate and explicit approval.

## Rejected alternatives

- **Reintroduce Jev as the next judge:** rejected because the old decision head has been removed, and its alias has no strategic value. A new opaque judge would add a dependency without addressing weak evidence, cache/session economics, or benchmark failures.
- **Replace the heuristic immediately with a generic LLM classifier:** rejected because it adds recurring latency/cost and still predicts preference rather than verified task success.
- **Make Monte Carlo/Thompson sampling the production model:** rejected until authenticated outcomes update a durable posterior and the policy beats fixed/legacy baselines. Sampling from an uncalibrated prior is not learning.
- **Turn semantic retrieval on by default:** rejected until it demonstrably improves held-out task matching without allowing weak similarities to masquerade as verified evidence.
- **Optimise for diversity or algorithmic novelty:** rejected. A broader selection distribution is diagnostic; it is not user value unless verified task outcomes improve.

## Status

Architecture decision accepted. Implementation remains staged and evidence-gated. No model has been selected as the new production decision engine.

**Amendment (2026-12-31): registry integration status and runtime-input limitations.**

- **The registry is now the route path.** `routeQuery()` in `src/routing/advancedRouter.ts`
  evaluates the registry and selects through it; `routeQueryLegacy` is the exported legacy
  implementation that `legacy_heuristic` wraps. `legacy_heuristic` remains the **only**
  production-influencing policy. `memory_challenger`, `cheapest_eligible`, `random_eligible` and
  `stage_controller` are shadow-only and cannot change production routing.
- **Shadow recording is wired in.** Non-legacy policies record recommendations alongside the
  incumbent decision (`src/routing/decisionPolicyShadow.ts`, JSONL sink via
  `A3M_POLICY_SHADOW_LOG`), storing no prompt or completion text.
- **The runtime decision input is still incomplete.** `buildDecisionInput()` now carries the
  authoritative legacy eligible set, the task signature, the durable episodes and the derived
  query-neighbour index. It still does not carry verified task-success estimates, the current
  execution stage, session/model affinity, cache state and switching cost, or prompt/completion
  token estimates. It constructs candidates with `available: true` and does
  not reliably represent the legacy-eligible candidate set, so the shared eligibility gate can
  regard a candidate as eligible that the production router's diagnostics would exclude. Until
  this is closed, the shadow policies are evaluated against an impoverished input and their
  agreement rates are not comparable to production.
- **Four loosely coordinated systems exist.** The new registry, the legacy Monte Carlo shadow
  path, the legacy memory-challenger shadow path and the durable `LearningProjection` are
  separate implementations. They must converge on one runtime interface:
  `routeQuery()` -> authoritative eligibility -> canonical `DecisionInput` -> snapshot of
  customer memory -> registered policy portfolio -> shadow decision records -> later verified
  outcome linkage.
- **Holdout protocol must change.** The decision-policy tournament currently splits by a
  deterministic hash of task ids. The next evaluation must split by (1) source or task family
  group, (2) time where temporal evidence is relevant, (3) complete task/trajectory identity, and
  (4) a sealed holdout that is never used for tuning, calibration or retrieval. The LLMRouterBench
  result remains **exploratory** — some evaluation outcomes were reused internally for fitting and
  comparison — and must not become a training set for future A3M policies.
- **A benchmark report must declare its snapshot.** Every report names the exact upstream release,
  commit or archive digest, model coverage, selected slices, outcome provenance and the
  train/evaluation boundary. Figures describing different upstream releases must not be presented
  as the same snapshot without reconciliation.

**Portfolio expansion (deferred, registered).** The comparison table should eventually include
RouteFM (anonymous candidate pools and cold start), SaveRouter (cost of acquiring feedback),
TRACE-Router (task-level backend selection and session pinning versus per-step switching), and
human preference evidence as a *distinct evidence class* from objective verification. None of
these may be implemented before the evidence-boundary work in ADR-015 is complete.

- **Every decision carries a pinned price snapshot.** `DecisionInput.priceSnapshot`
  (`src/routing/priceSnapshot.ts`) records the prices in force, their source, the currency and a
  content hash, so a reported cost advantage can be reproduced.
- **Decisions leave a durable, outcome-linkable receipt.** `src/routing/decisionReceipt.ts`
  records a receipt per decision and links it to the verified outcome of the same task, so a
  shadow recommendation can later be compared against what actually happened.

See also [ADR-015](ADR-015-typed-evidence-and-trajectory-learning.md) for the typed-evidence and
trajectory-level learning rules that this decision depends on.
