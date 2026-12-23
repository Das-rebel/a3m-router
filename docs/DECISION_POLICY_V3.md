> **Experimental V3 policy, not the target policy.** V4 makes durable experience memory and typed evidence authoritative; this Monte Carlo/posterior policy remains an optional challenger. See [Router Memory Architecture](ROUTER_MEMORY_ARCHITECTURE.md) and [ADR-001](decisions/ADR-001-experience-driven-router.md).

# A3M Router V3 Decision Policy

Policy version: `mc-v1` (Monte Carlo), `posterior-v1` (state schema).

## Utility

```
utility = quality·transport
          − λ_cost · (costUsd / budgetUsd)
          − λ_latency · (latencyMs / latencyTargetMs)
          − λ_risk · (1 − transport)
```

- `quality` and `transport` are independent posterior draws.
- Expected quality is gated by transport: a good model on an unavailable provider is
  worthless for this request.
- Normalisers fall back to `0.01 USD` and `10 000 ms` when the request states no
  budget/deadline.

### Default weights and derivation

| Weight | Default | Adjustments (clamped to [0,1]) |
|---|---|---|
| `λ_cost` | 0.25 | +0.20 with a stated budget; −0.15 when `qualityTarget ≥ 0.9` |
| `λ_latency` | 0.15 | +0.15 with a stated latency target |
| `λ_risk` | 0.60 | +0.10 medium, +0.20 high, +0.30 restricted risk class |

Weights are configuration, not learned parameters. They never override a hard gate.

## Priors

- Quality and transport: `Beta(1, 1)` (uniform). Deliberately weak: an unobserved
  candidate must look uncertain, not good.
- Latency: no invented prior. With no observations, sampling returns `NaN` and the
  engine uses `latencyTargetMs ?? 5000` ms. With observations, a log-normal with
  coefficient of variation clamped to `[0.05, 1]` derived from observed spread.
- Cost: no observations → deterministic projection from token estimate × price table;
  with observations, observed mean ± 20% jitter.

All priors, thresholds and weights are documented here and in code comments.

## Sampling

- S = 32 by default; 64–128 for ambiguous rankings; hard maximum 256.
- Paired draws per sample index, so `P(best)` is a proper distribution summing to 1.
- Seed: 32-bit, recorded per decision (`seed`, `policyVersion`). `SeededRandom`
  (mulberry32) is used everywhere; `Math.random()` is forbidden in decision code.

## Reported diagnostics

`expectedUtility`, `probBest`, `utilityP10/P90`, `cvar10` (mean of worst 10%),
`expectedCostUsd`, `expectedLatencyMs`, `expectedTaskSuccess`.

## Exploration

Thompson sampling only: uncertainty in the posterior *is* the exploration. No
additional EXP3 mix, diversity bonus or random epsilon is stacked on top, so
exploration is not double-counted. Ties are broken by ascending candidate id, and
candidates are iterated in sorted order so registry order cannot change a decision.

## Value of information

```
VOI(action) = E[best utility after action] − E[best utility now] − λ_cost·(actionCost / budget)
```

The caller supplies `expectedBestAfterAction` (e.g. from a second, tighter Monte Carlo
pass) instead of running a nested simulation. An action is taken only when VOI > 0,
budget remains, and policy allows it.

## Hard constraints

Applied before scoring: availability, context window, tool/streaming support, provider
allow-list, risk-class policy, and remaining budget. There is no weighted-score escape
hatch.
