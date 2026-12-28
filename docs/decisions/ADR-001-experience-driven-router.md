# ADR-001: Make A3M an experience-driven, memory-based router

- Status: **Accepted**
- Date: 2026-12-23
- Supersedes: the assumption that a static task-to-model routing table is the target policy
- Canonical architecture: [ROUTER_MEMORY_ARCHITECTURE.md](../ROUTER_MEMORY_ARCHITECTURE.md)
- Decision graph: [README.md](README.md) (index and findings ledger)

## Related decisions

- [ADR-002](ADR-002-heterogeneous-benchmark-corpora.md) — how the policy this decision describes
  must be measured.
- [ADR-003](ADR-003-gate-measures-only-decided-tasks.md) — what the acceptance gates measure.
- [ADR-004](ADR-004-fingerprint-is-request-identity.md) — request identity in retrieval.
- [ADR-005](ADR-005-objective-must-match-gate.md) — the selection objective and the criterion it
  is judged by.
- [ADR-006](ADR-006-release-publishing-pipeline.md) — operational: how releases are published.

## Context

A3M V3 introduced task context, posterior statistics, Monte Carlo/Thompson selection,
ecological memory, a learning ledger, replay, verification and an execution harness. These
modules are experimental and are not yet connected as a durable production learning loop.
The existing gateway still uses its legacy heuristic by default.

A static task-to-model table is attractive as a deterministic baseline, but it is not the
desired product architecture. It hides the evidence and cannot naturally represent task
similarity, changing model versions, contradictory observations, uncertainty or the context
behind a success/failure.

The Sfoltire repository demonstrates useful independent ideas: query-adaptive hybrid
retrieval, episodic event history, failed-attempt memory, provenance-aware truth/evidence,
temporal retrieval and diversity-aware selection. Sfoltire is AGPL-3.0-only; A3M is MIT.

## Decision

A3M will become an **experience-driven model router**. Durable episodic memory and typed,
scoped evidence are authoritative. A semantic task memory and capability graph retrieve and
relate prior experiences. Statistical capability summaries and any fast routing table are
derived, rebuildable projections.

Every logical request has one trace; every provider retry/fallback is a separate attempt.
The router distinguishes transport, response usability and verified task quality. It records
provenance and uncertainty, treats unverified as unknown, and never treats similarity alone
as proof.

The request-time policy retrieves relevant experience, aggregates scoped evidence for
eligible candidates, estimates quality/cost/latency with uncertainty, selects a model, and
records the evidence behind the decision. Hard constraints remain absolute.

A3M will adapt Sfoltire's architectural concepts independently. It will not copy or embed
AGPL source into the MIT codebase as part of this decision. Any separate AGPL service requires
a licensing review before distribution.

## Consequences

- The V3 ledger and posterior code become foundations to evolve, not the finished learning
  architecture.
- Production wiring, durable storage, retrieval and evidence provenance become first-class
  engineering work.
- The old static table may exist as a generated cache and evaluation baseline, never as
  authoritative memory.
- Offline all-candidate evaluation and controlled live exploration are required to address
  selection bias; shadow predictions alone are insufficient.
- Legacy routing remains the safe default until the acceptance gates are met.
- The first implementation work is correctness and observability, not adding more algorithms.

## Non-goals for the first delivery

- Porting Sfoltire wholesale or adding its unrelated code-agent features.
- Enabling Thompson, EXP3, ecological selection, ensembles or adaptive multi-step execution
  by default.
- Storing raw prompts/completions by default.
- Claiming adaptive routing gains before locked holdout evaluation.
