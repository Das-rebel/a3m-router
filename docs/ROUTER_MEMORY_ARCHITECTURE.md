# A3M Router Memory Architecture (V4 Direction)

Status: **accepted target architecture; V4 implementation in progress**.
This document defines the technical architecture for the product thesis in
[Product Vision](PRODUCT_VISION.md). A3M remains a router and execution layer: the legacy
heuristic is the production incumbent, optional ensemble execution remains a separate
capability, and memory-driven selection stays shadow-only until it passes representative
evaluation and rollout gates. The pluggable policy interface is implemented and exported, but
is not yet the central request-time route path.

## 1. Product thesis

**A3M should route and execute AI work across providers and agent workflows, then learn from
observed, verifiable outcomes so each customer's future routing becomes more successful and
economical under that customer's control.**

The product position is the **self-hosted, adaptive multi-model router and execution layer for
AI workflows**. The gateway, provider adapters, failover and optional ensemble are the adoption
and execution surface; the compounding intelligence asset is the customer's version-aware,
task-specific execution memory.

The intended USP is customer-owned execution memory that connects task-specific success
contracts to real provider/model attempts, verified outcomes and explainable routing. The
moat hypothesis is workload-specific evidence that compounds for each customer, not a secret
routing algorithm or an assumed cross-customer network effect.

Auto-routing, cost/latency optimisation, semantic classification and adaptive policies are
established market capabilities. They are not sufficient differentiation by themselves. See
[Product Vision](PRODUCT_VISION.md) for the market boundary, target users, initial use-case
wedges, product principles and proof requirements.

For the learned policy, a task-to-model table is not the source of truth. Any learned table or
capability projection is a materialised, replaceable cache derived from evidence memory. The
existing deterministic heuristic remains a separate incumbent and cold-start/fallback policy;
it is not silently re-labelled as learned memory.

## 1.1 What must make the product different

The architecture should enable the following customer-visible properties:

- **Outcome contracts:** task-specific checks establish what completion means, within the
  exact scope those checks can validate.
- **Execution provenance:** the memory connects requests, attempts, retries, fallbacks,
  provider/model versions, cost, latency and verifier evidence.
- **Evidence discipline:** transport, usability and task quality stay separate; missing
  verification remains unknown; related episodes do not become fake independent samples.
- **Customer control:** memory is self-hosted by default, privacy-conscious, inspectable,
  exportable, deletable and replayable.
- **Decision receipts:** the router can explain eligibility, evidence retrieved, confidence,
  uncertainty, exclusions and fallback reasoning.

These are product requirements and moat hypotheses, not claims of complete parity today.
The current activation status and remaining proof obligations are maintained in
[Product Vision](PRODUCT_VISION.md) and the [V4 implementation report](IMPLEMENTATION_REPORT_V4.md).

## 2. Architectural principles

1. **Evidence memory is authoritative for learning; routing policies are replaceable.**
   Episodes and verified evidence are the durable source of learned experience. Fast capability
   projections may be rebuilt from them. The deterministic legacy route remains the incumbent
   and safe cold-start policy until a memory policy proves incremental value.
2. **A request and a provider attempt are different entities.** Retries and fallbacks create
   separate attempt records linked to one logical request.
3. **Evidence is typed and scoped.** HTTP success, syntactic validity, deterministic
   verification, independent evaluation and user feedback are not interchangeable labels.
4. **Unknown is not failure; unverified is not success.** Missing outcomes never become
   negative labels. Unverified output does not update task-quality estimates.
5. **Transport, response usability and task quality remain separate.**
6. **Model identity is canonical and versioned.** Provider, model and model version must
   resolve to one stable candidate identity everywhere: discovery, eligibility, selection,
   events, replay and reporting.
7. **Hard constraints precede ranking.** Availability, context, tool/stream support, policy,
   provider allow-lists, deadlines and budget cannot be traded away for a higher score.
8. **Memory retrieval must not fabricate confidence.** Similarity is relevance, not proof.
   Related evidence is discounted and uncertainty remains visible.
9. **Privacy by default.** Do not persist raw prompts, completions, credentials or headers in
   the learning ledger by default. Store task features, privacy-safe fingerprints, outcomes
   and provenance. Embeddings and retained payloads require explicit configuration,
   retention and deletion controls.
10. **Learning must be replayable and auditable.** Every applied update is attributable to
    evidence, schema version and policy version.
11. **Experimental intelligence never destabilises the gateway.** Memory and policy failures
    degrade to a safe existing route, with explicit diagnostics.
12. **Candidate choice and execution topology are distinct.** Select a model and separately
    decide whether the workflow should use a single call, sequential fallback, bounded parallel
    ensemble or staged agent execution. Topology changes must be evaluated on full trajectory
    cost and verified outcome.

## 3. Memory architecture

### 3.1 Episodic memory

An episode represents one logical request and its complete attempt history. It includes:
- privacy-safe task signature and feature-schema version;
- request and decision identifiers;
- candidate set and eligibility reasons;
- selected candidate, decision-policy version and decision provenance;
- one record per provider attempt, including canonical candidate identity and model version;
- transport outcome, response usability, latency, actual cost and fallback relationship;
- verification result, verifier identity/version/reliability and evidence references;
- optional user feedback with its source and confidence;
- timestamps, retention class and idempotency keys.

Episodes are append-only facts. Corrections and later judgements are new linked events, not
silent mutation of historical observations.

### 3.2 Semantic task memory

Represent tasks as multi-dimensional signatures, not a single mutually exclusive niche.
Candidate dimensions include task intent, language, modality, context size, output contract,
tool requirements, risk class, complexity and execution mode. Embeddings may supplement
structured and lexical features when configured.

Retrieval should support multiple complementary signals:
- exact identifiers and structured attribute filters;
- lexical/full-text and fuzzy matching;
- semantic nearest-neighbour retrieval;
- temporal and current-state filters;
- graph relationships between task clusters, model versions, verifiers and outcomes.

Use query-adaptive retrieval weights. A code-symbol query, a near-duplicate task, a
cross-lingual request and a request asking about recent model behaviour should not be forced
through identical retrieval weights.

Deduplicate correlated or near-identical episodes and preserve useful diversity. A thousand
copies of one benchmark prompt must not count as a thousand independent demonstrations.

### 3.3 Evidence memory

Evidence is stored separately from estimates. Each observation has:
- evidence type and source;
- scope (task family, attributes, model version, execution mode);
- verifier and verifier version, where applicable;
- reliability/weight and reason for that weight;
- provenance and timestamp;
- status such as observed, validated, independently verified, contested, stale or superseded.

Evidence hierarchy is not a universal scalar. Deterministic validators are authoritative for
the property they test (e.g. JSON schema validity), but not for semantic correctness.
Independent model judging is supporting evidence, not ground truth. User feedback is
valuable but must retain its provenance and uncertainty.

Contradictions are retained and surfaced. New evidence may supersede an earlier estimate
without erasing the original episode.

### 3.4 Capability graph and derived projections

Maintain relationships among task clusters, task attributes, providers, model versions,
capabilities, verifiers and observed outcomes. Use these relationships to propagate context
carefully, with explicit scope and uncertainty.

A capability projection may be materialised for fast routing. It can contain estimates,
credible intervals, effective evidence counts, freshness, cost/latency distributions and
eligible fallbacks. It is generated from memory and can be rebuilt. It is not a second,
independent source of truth.

### 3.5 Statistical state

Keep compact statistical summaries (for example Beta posteriors for transport and verified
quality, plus latency/cost distributions) as derived indexes over evidence. Do not collapse
all outcome types into one quality score. Do not allow similarity-weighted pseudo-observations
to masquerade as independent samples; use hierarchical priors or explicit effective-sample
weighting and validate calibration.

## 4. Request-time decision flow

1. Validate the request and apply hard candidate eligibility gates.
2. Derive a privacy-safe, versioned task signature.
3. Retrieve relevant episodes and capability relationships.
4. Aggregate scoped evidence for each eligible candidate.
5. Estimate verified task success, transport reliability, response usability, cost and
   latency separately, including uncertainty and evidence freshness.
6. Apply the active candidate policy. If evidence is sparse or retrieval is weak, back off to
   the deterministic incumbent rather than inventing certainty.
7. Separately choose an execution topology: single call, bounded fallback, optional parallel
   ensemble or an explicit agent stage. The topology policy must obey the same budgets and
   capability constraints.
8. Record why the candidate and topology were selected, the alternatives considered and the
   evidence references used.
9. Execute with bounded retry/failover or the selected ensemble/stage strategy.
10. Record each provider/model attempt; verify the completed task where an appropriate
    verifier exists.
11. Append evidence and update derived indexes asynchronously or through a bounded,
    failure-isolated path.

The request path must have bounded retrieval latency, bounded result counts and strict
resource limits. Memory unavailability must not block a valid gateway request.

## 5. Learning and counterfactual evaluation

The router normally observes outcomes only for selected candidates. That creates selection
bias: unselected candidates' counterfactual outcomes are unknown. Memory alone cannot solve
this.

Seed and validate the system using offline candidate-by-task evaluations over representative
workloads, repeated runs and locked holdouts. Record actual model/provider versions, settings,
costs and latency. Split by task family/source to prevent leakage.

For live evaluation, use controlled randomised assignment only on eligible, low-risk traffic,
with assignment probabilities (propensities) and candidate sets recorded. Keep legacy routing
available for rollback. Shadow mode validates plumbing and prediction capture; it does not
prove that the unselected candidate would have performed better.

Primary product objective: minimise **cost per independently verified successful task**,
subject to hard quality, safety, compatibility, latency and budget constraints. Also report
task success, calibration, cost/query, latency p50/p95, fallback/escalation, constraint
violations and uncertainty. Do not optimise a benchmark score in isolation.

## 6. Relationship to existing V3 modules

| Existing module | V4 disposition |
|---|---|
| LearningEvent / LedgerStore / replay | Evolve into the episodic event foundation |
| PosteriorStore | Retain as a derived statistical index, not authoritative memory |
| TaskContext | Evolve into a versioned multi-dimensional task signature |
| Feedback attribution | Retain and expand to evidence provenance |
| Verifier registry | Connect to typed evidence and verifier reliability |
| EcologicalMemory / pheromone | Experimental; no production influence until it proves incremental value |
| Monte Carlo / Thompson | Optional policy challengers after evidence plumbing and calibration |
| Harness / task loop | Optional execution capability; not required for basic memory-driven routing |
| Shadow decision | Replace empty process-local state with replayable memory-backed evaluation |
| DecisionPolicyRegistry | Common, exported candidate-policy interface with shared eligibility gate; integrate into the central request path without changing the legacy default |

Known V3 defects must be addressed before enabling learned routing:
- canonical candidate identity mismatch between updater and selector;
- shadow posterior is process-local and receives no production feedback/replay;
- verifier reliability is not consistently carried into posterior updates;
- current shadow winner is Monte Carlo expected utility, not Thompson sampling;
- CI must execute the separate V3 `test/` suite as well as existing `tests/` coverage.

## 7. Sfoltire-inspired capabilities

Sfoltire (AGPL-3.0-only) is a reference for architectural ideas, not a source-code dependency
or a component to copy into this MIT-licensed project without a separate legal decision.

Adaptable ideas:
- query-adaptive hybrid retrieval across exact, lexical, fuzzy, semantic and graph signals;
- episodic session/event history and explicit failed-attempt memory;
- provenance-aware evidence, contradiction and supersession handling;
- semantic deduplication and diversity-aware retrieval (MMR);
- temporal/current-state retrieval and explainable routing hints.

Do not port unrelated code-agent AST indexing, file-edit memory or KV-cache compression
without a demonstrated router use case. Prefer independent implementations of the concepts.
Any separately deployed AGPL service requires a licensing review of the combined product and
distribution model before adoption.

## 8. Delivery sequence and gates

### Phase 0 — Establish the truth and preserve the router surface
- Keep the legacy route, provider discovery, failover and optional ensemble as explicit baselines.
- Integrate the exported DecisionPolicyRegistry into the central request path with legacy as the only production policy.
- Keep candidate selection and execution-topology selection as separate interfaces.
- Fix CI coverage so V3 tests are actually executed.
- Define canonical candidate identity and migrate all keys/events consistently.
- Specify versioned request, attempt, evidence and task-signature schemas.
- Audit every production event hook and verifier attribution path.

### Phase 1 — Durable episodic learning
- Wire request/attempt lifecycle events into the gateway.
- Persist events safely with idempotency, concurrency guarantees, retention and deletion.
- Rebuild statistical state deterministically from the ledger.
- Add privacy-safe diagnostics and explicit degraded-mode reporting.

### Phase 2 — Retrieval memory
- Add structured/lexical retrieval and duplicate suppression first.
- Add optional local embeddings/vector retrieval and query-adaptive fusion.
- Add temporal retrieval and memory explanation traces.
- Measure retrieval relevance, latency and memory growth.

### Phase 3 — Evidence and capability graph
- Add evidence provenance, scoped verification, reliability and contradiction handling.
- Build model-version/task/capability relationships.
- Generate rebuildable capability projections from memory.

### Phase 4 — Memory-driven policy evaluation
- Compare legacy heuristic, best-fixed, cheapest, RouterEval-style neighbour retrieval and memory-driven policies.
- Evaluate single-route and optional ensemble/stage topologies separately with full trajectory accounting.
- Use repeated offline evaluations and locked holdouts.
- Report verified success, cost per successful task, calibration and latency.
- Keep the memory-driven policy in shadow until all gates pass.

### Phase 5 — Controlled rollout
- Randomised low-risk canary with propensities recorded.
- Expand only after pre-registered non-inferiority/success and safety gates pass.
- Preserve immediate rollback to legacy routing.

Thompson/bandit and ecological policies remain optional challengers. The parallel ensemble
executor already exists as an optional execution capability; its incremental value must be
measured separately from candidate selection. A full adaptive multi-step harness is not a
prerequisite for the gateway's core routing path.

## 9. Definition of done

A3M is not memory-driven merely because it writes events or computes embeddings. The
architecture is operational only when:
- production attempts are captured with canonical identities;
- verified evidence updates durable, replayable state;
- relevant prior episodes can influence a routing decision;
- the decision records retrieved evidence and uncertainty;
- the system can explain why evidence was relevant and how it was weighted;
- memory failure safely degrades without blocking the gateway;
- privacy, retention, deletion and multi-process guarantees are tested;
- memory-driven routing beats or safely matches the baseline on held-out workloads.
