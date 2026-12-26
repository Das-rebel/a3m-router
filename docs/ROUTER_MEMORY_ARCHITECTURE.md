# A3M Router Memory Architecture (V4 Direction)

Status: **accepted target architecture; V4 implementation in progress**.
This document defines the technical architecture for the product thesis in
[Product Vision](PRODUCT_VISION.md). The production request path remains on the legacy
heuristic until memory-driven selection passes representative evaluation and rollout gates.
V3 decision, posterior, ecology, ledger and harness modules remain experimental foundations,
not a finished adaptive router.

## 1. Product thesis

**A3M should learn what works for each customer's AI workload from observed, verifiable
execution outcomes, then make routing decisions that are explainable and remain under that
customer's control.**

The product position is the **evidence layer for multi-model AI operations**. The gateway is
the execution and distribution surface; the compounding product asset is the customer's
version-aware, task-specific execution memory.

The intended USP is customer-owned execution memory that connects task-specific success
contracts to real provider/model attempts, verified outcomes and explainable routing. The
moat hypothesis is workload-specific evidence that compounds for each customer, not a secret
routing algorithm or an assumed cross-customer network effect.

Auto-routing, cost/latency optimisation, semantic classification and adaptive policies are
established market capabilities. They are not sufficient differentiation by themselves. See
[Product Vision](PRODUCT_VISION.md) for the market boundary, target users, initial use-case
wedges, product principles and proof requirements.

A task-to-model table is not the source of truth. Any table or routing projection is a
materialised, replaceable cache derived from memory. It must never become a manually curated
policy that is independent of the underlying evidence.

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

1. **Memory is authoritative; policy is derived.** Episodes and evidence are the durable
   source of learning. Fast capability projections may be rebuilt from them.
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
6. Select a candidate using the active policy. If evidence is sparse or retrieval is weak,
   back off to broader priors and a safe baseline rather than inventing certainty.
7. Record why the candidate was selected, the alternatives considered and the evidence
   references used.
8. Execute with existing bounded retry/failover behaviour.
9. Record each attempt separately; verify the result where an appropriate verifier exists.
10. Append evidence and update derived indexes asynchronously or through a bounded,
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

### Phase 0 — Establish the truth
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
- Compare legacy heuristic, global eligible baseline and memory-driven policy.
- Use repeated offline evaluations and locked holdouts.
- Report verified success, cost per successful task, calibration and latency.
- Keep the memory-driven policy in shadow until all gates pass.

### Phase 5 — Controlled rollout
- Randomised low-risk canary with propensities recorded.
- Expand only after pre-registered non-inferiority/success and safety gates pass.
- Preserve immediate rollback to legacy routing.

Bandits, ecology, ensembles and multi-step harness behaviour are later challengers, not
prerequisites. Each must beat the simpler memory-driven policy on held-out workload evidence.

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
