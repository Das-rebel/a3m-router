> **Historical V3 implementation plan.** This plan records the V3 build sequence and is retained for traceability. The accepted V4 delivery sequence is [IMPLEMENTATION_PLAN_V4.md](IMPLEMENTATION_PLAN_V4.md); the target architecture is [ROUTER_MEMORY_ARCHITECTURE.md](ROUTER_MEMORY_ARCHITECTURE.md).

# A3M Router V3 Implementation Plan

Rollback for every stage: revert the stage commit. The V3 decision engine is not on the
request path, so reverting it cannot change production routing.

| Stage | Scope | State |
|---|---|---|
| A | Audit, baseline, lifecycle trace | **done** (`docs/research/AUDIT_V3.md`) |
| B | Shared ecosystem instance; transport vs quality; typed disconnect | **done** |
| C | JEV removal | **done** |
| D | Posterior store, Monte Carlo, Thompson, VOI, budget | **done** |
| E | Niche ecology, ledger, updater, replay | **done** |
| F | Execution harness (planner, bounded loop, parallel, tools, checkpoints) | **done** (not wired to the request path) |
| G | Evaluation + synthetic benchmark (offline core) | **done**; live shadow rollout and canary **pending** |

## Dependencies

- F depends on D (planner uses `runMonteCarlo`, `BudgetController`) and on a verifier
  contract from the evaluation layer.
- Production wiring depends on F and G, and must remain behind
  `A3M_DECISION_ENGINE=legacy|shadow|canary|adaptive` with `legacy` as the default.

## Acceptance gates before any production routing

- [x] Clean build and full test suite
- [x] No active JEV references in source, scripts, package hooks or docs
- [x] Deterministic replay reproduces state
- [x] Event updates idempotent
- [ ] Fallback/streaming attribution integration tests through the harness
- [ ] Hard constraints never violated in property tests on the real candidate set
- [ ] Posterior calibration measured (Brier, log loss, reliability)
- [ ] Not materially worse than baseline on verified task success
- [ ] Cost per successful task and latency reported
- [ ] Shadow evaluation stable
- [ ] Rollback to heuristic routing tested

## Feature flags (planned, not yet read by code)

```
A3M_DECISION_ENGINE=legacy|shadow|canary|adaptive   # default legacy
A3M_ECOLOGY_ENABLED=0|1                              # default 0
A3M_ADAPTIVE_HARNESS_ENABLED=0|1                     # default 0
A3M_LEARNING_STORE=memory|sqlite|postgres            # default memory
A3M_DECISION_MC_SAMPLES=<32..256>                    # default 32
```

Values must be validated at startup and fail safe to `legacy`.

## Rollout

1. legacy baseline
2. shadow decisions recorded, actual provider unchanged
3. offline replay comparison
4. small opt-in canary
5. expand only after gates pass
6. immediate rollback switch
