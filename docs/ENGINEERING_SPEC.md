# A3M Engineering Spec (Canonical)

This file defines the current gateway contract and points to the accepted target architecture.
Marketing and launch content are non-canonical; if there is a conflict, this file wins.

## Product direction

A3M's product thesis is to become the **evidence layer for multi-model AI operations**:
a self-hosted, customer-controlled system that learns which provider and exact model versions
complete which kinds of work, using task-specific success contracts and provenance-bearing
execution evidence.

The intended moat is customer-owned, version-aware workload memory, not provider count,
classification, generic adaptive routing or a particular selection algorithm. The product
vision, competitive boundary, initial use-case wedges and proof criteria are in
[PRODUCT_VISION.md](PRODUCT_VISION.md).

The technical target is the [Router Memory Architecture](ROUTER_MEMORY_ARCHITECTURE.md)
and [ADR-001](decisions/ADR-001-experience-driven-router.md). Durable episodes and typed,
scoped evidence are authoritative; retrieval, statistical summaries, capability graphs and
any task-to-model table are derived, rebuildable projections.

**Implementation status:** the V4 branch records durable request/attempt memory and contains
a logging-only memory challenger. Production routing remains the legacy heuristic. The
challenger is not activated until independently verified real-workload evaluation passes
pre-registered gates.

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
2. CI executes both `tests/` and the V3 `test/` suite, plus the full `tsc --noEmit` type check (`npm run typecheck`) and ESLint (`npm run lint`).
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
