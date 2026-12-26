# A3M Engineering Spec (Canonical)

This file defines the current gateway contract and points to the accepted target architecture.
Marketing and launch content are non-canonical; if there is a conflict, this file wins.

## Product direction

A3M is moving toward an **experience-driven, memory-based model router**. It should build
and maintain a routing policy from the workload it actually serves and show the evidence
behind its decisions.

Durable episodic memory and typed, scoped evidence will be authoritative. Semantic task
retrieval and a capability graph will relate prior experiences. Posterior statistics and
any task-to-model table are derived, rebuildable projections, not the source of truth.

The accepted target design, rollout gates and Sfoltire-inspired adaptations are in
[docs/ROUTER_MEMORY_ARCHITECTURE.md](ROUTER_MEMORY_ARCHITECTURE.md) and
[ADR-001](decisions/ADR-001-experience-driven-router.md).

**Implementation status:** this is an accepted direction, not a claim that the gateway is
already memory-driven. Production routing remains the legacy heuristic until the new learning
path is durable, verified, evaluated and safely rolled out.

## Current production routing contract

- Entry point: `routeQuery(prompt: string, available_models?: string[], budget_multiplier?: number)`
- Output includes primary model, fallbacks, confidence, estimated cost/latency, features
  and provider type.
- `model="auto"` currently uses the legacy heuristic router.
- Provider retries, health-aware failover, cost accounting and the OpenAI-compatible proxy
  remain the gateway's operational foundation.

## Reliability and hard constraints

- Transient provider failures may be retried within configured bounds.
- Health-aware fallback must preserve the identity of the provider/model that actually served
  the request.
- Availability, context window, tool/stream support, provider allow-lists, policy, budget and
  deadline are hard eligibility constraints for future learned routing.
- A memory, retrieval, verifier or experimental-policy failure must not break a valid
  gateway request. Degrade safely to the legacy path and emit a diagnostic.

## Learning contract (target)

- One logical request has a stable request ID and one or more separately identified attempts.
- Candidate identity is canonical: provider + model + exact model version.
- Transport, response usability and task quality are distinct outcomes.
- Missing verification is unknown, never an implicit failure or success.
- Only appropriately scoped evidence updates task-quality estimates.
- Every update is idempotent, provenance-bearing and replayable.
- Raw prompts, completions, credentials and headers are excluded from the learning ledger by
  default. Retention and deletion must be implemented before persistent customer memory is
  enabled.

## Required validation gates

1. Build and existing unit/integration suites.
2. CI executes both `tests/` and the V3 `test/` suite.
3. Canonical candidate identity is consistent across discovery, eligibility, selection,
   events, replay and attribution.
4. Request/attempt/verification lifecycle integration tests cover retries, fallback,
   streaming completion and disconnects.
5. Durable storage passes idempotency, concurrency, crash recovery, retention and deletion
   tests.
6. Deterministic replay reproduces learned state.
7. Calibration and evidence-scope tests pass.
8. Offline repeated evaluation with a locked holdout demonstrates non-inferior verified
   task success and reports cost per verified success and latency.
9. Shadow/canary rollback is tested before learned routing becomes the default.

See [ROUTER_MEMORY_ARCHITECTURE.md](ROUTER_MEMORY_ARCHITECTURE.md) for the phased plan.
