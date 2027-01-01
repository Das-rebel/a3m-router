# ADR-005: A router's selection objective must match the criterion it is judged by

- Status: **Accepted**
- Date: 2026-12-28
- Informs: [ADR-001](ADR-001-experience-driven-router.md), [ADR-003](ADR-003-gate-measures-only-decided-tasks.md)
- Evidence: [LLMROUTERBENCH_MULTI_SLICE_RESULTS.md](../LLMROUTERBENCH_MULTI_SLICE_RESULTS.md), [CONFIGURATION.md](../CONFIGURATION.md)

## Context

The memory challenger ranked candidates by **lowest expected cost per verified success**. The
rollout gate measures **success-rate lift** against baselines, with cost as a separate,
secondary criterion (a ratio bound). The two were measuring different things.

The consequence was visible in the measurements: the challenger was cheap and less successful.
On `gpqa/test` the default objective produced a lift of -0.3125 against the training-best single
model, and it selected a model with a 0.70 training rate over one with 0.85 — a choice that
looked like noise until the cause was found (ADR-004). Switching to a success-maximising
objective moved `bbh/test` from -0.2546 to -0.0046 and `gpqa/test` from -0.1625 to -0.0625.

## Decision

**The selection objective is explicit, configurable, and must be stated whenever a policy is
judged against a criterion.**

**Amendment (2026-12-31, aligned with ADR-011): the objective is lexicographic and quality
constrained.** Every policy must first satisfy the hard safety, capability, version, budget and
quality constraints, then minimise expected full-workflow cost per independently verified
completion. A policy must not select a candidate that fails the registered quality floor (or the
non-inferiority margin) merely because it is cheaper. ADR-011's decision objective is the
governing hierarchy; `cost_per_verified_success` is the *ranking* step inside it, not a licence to
accept a lower verified success rate below the registered floor. A cost-first deployment is still
possible, but only as an explicitly registered operating mode with its own accepted trade-off.

- `ChallengerConstraints.objective` takes `cost_per_verified_success` (default) or
  `verified_success`.
  - `cost_per_verified_success` picks the eligible candidate with the lowest expected cost per
    verified success, breaking ties on verified quality. It optimises spend and can accept a lower
    success rate.
  - `verified_success` picks the eligible candidate with the highest verified-quality lower
    bound, breaking ties on transport reliability, then usability, then lower cost. It optimises
    task success.
- `A3M_MEMORY_OBJECTIVE` sets it from the environment. An invalid value is reported, not
  silently defaulted.
- Every benchmark result names the objective it was measured under.

## Consequences

- A cost-optimising deployment is legitimate and remains the default for spend optimisation, but
  it must not be judged by a success-rate criterion.
- The success objective is the one comparable to a training-best single model, and it is the
  objective used for the reported benchmark numbers.
- The quality bar (`A3M_MEMORY_MIN_VERIFIED_QUALITY`) is a hard eligibility filter, not a
  preference. Measured behaviour is an on/off switch rather than a dial: raising it from 0.5 to
  0.7 on `bbh/test` moved the challenger from selecting to backing off on every holdout task.
  That is recorded so the knob is not mistaken for a tuning surface.

## Non-goals

- Selecting a model below the registered quality floor to save money.
- Claiming that either objective is universally better without a registered quality constraint.
