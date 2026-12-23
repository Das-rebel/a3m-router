# A3M Router V4 Delivery Plan: Router Memory

This plan supersedes the V3 production-wiring sequence. V3 modules remain available as
experimental foundations. The production request path remains on legacy routing until all
gates are satisfied.

| Phase | Scope | Exit condition |
|---|---|---|
| 0. Truth and identity | CI coverage, canonical candidate identity, event/task/evidence schemas, production lifecycle audit | Tests execute; all identity and lifecycle invariants are explicit |
| 1. Durable episodes | Request/attempt event wiring, persistent ledger, idempotency, concurrency, replay, privacy and retention | Real gateway attempts reconstruct identical state after restart |
| 2. Retrieval memory | Structured/lexical search, duplicate suppression, optional embeddings/vector search, adaptive retrieval weights | Relevant episodes retrieved with measured relevance and bounded latency |
| 3. Evidence graph | Verifier provenance/reliability, scoped claims, contradictions, staleness, task/model capability relationships | Every capability estimate can be traced to scoped evidence |
| 4. Memory policy | Evidence aggregation, uncertainty, fallback/backoff, decision explanation, derived capability projection | Held-out repeated evaluation safely matches or beats baselines |
| 5. Controlled rollout | Low-risk randomized canary, propensity logging, monitoring, rollback | Pre-registered success, calibration, cost and safety gates pass |

## Immediate engineering order

1. Repair CI so it runs both `npx vitest run tests/` and the separate `test/` suite.
2. Define one canonical versioned candidate ID and migrate selector/updater/replay/event keys.
3. Wire request-created, routing-decision, attempt-started/finished, fallback and verification
   events into the actual gateway lifecycle.
4. Ensure verifier reliability and evidence type reach the updater.
5. Implement a durable store with a safe multi-process concurrency model; JSONL remains a
   single-process/development option only.
6. Add deterministic replay and lifecycle tests before adding semantic retrieval.
7. Add retrieval in stages: exact/structured and lexical first; embeddings/vector and graph
   later, behind configuration.
8. Add evidence-aware aggregation and a memory-backed shadow policy.
9. Run offline repeated candidate-by-task evaluation with locked task-family/source holdouts.
10. Only then enable controlled low-risk canary traffic.

## Explicitly deferred

- Thompson sampling as the default policy.
- EXP3 or additional exploration layers.
- Ecology/pheromone influencing production decisions.
- Multi-model ensembles.
- Full adaptive execution harness.
- Copying or embedding Sfoltire AGPL source.

These can return as challengers only when they show incremental value over the memory-driven
policy on held-out customer-representative workloads.
