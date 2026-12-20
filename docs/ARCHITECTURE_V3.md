# A3M Router V3 Architecture

Status: decision/learning core implemented; harness and production wiring not yet.
The existing gateway, provider registry, retries, health, cost accounting and SDKs are
unchanged unless listed below.

## Layers

| Layer | Module(s) | State |
|---|---|---|
| Task understanding | `src/intelligence/taskContext.ts` | implemented |
| Decision | `src/decision/*` | implemented |
| Ecology | `src/ecology/*` | implemented |
| Learning | `src/learning/*` | implemented |
| Harness | `src/harness/*` | implemented (unwired) |
| Evaluation | `src/evaluation/*` | **not implemented** |

## Decision data flow

```
request
  → deriveTaskContext()        TaskContext{niceWeights, complexity, risk, budget, latency}
  → filterEligible()           HARD gates (availability, context, tools, policy, budget)
  → PosteriorStore             per (candidate@version, niche): quality | transport | latency | cost
  → runMonteCarlo()            S posterior-predictive draws → utility → probBest, CVaR, E[cost]
  → selectThompson()           one draw per candidate, argmax, deterministic tie-break
  → BudgetController           caps: cost, wall clock, model calls, tool calls
  → (harness: NOT IMPLEMENTED)
  → ledger + verification     → PosteriorStore / EcologicalMemory
```

## Invariants

1. **Hard gates precede utility.** `filterEligible` removes candidates; scoring never
   resurrects them.
2. **Transport ≠ quality.** `PosteriorStore` keeps separate Beta posteriors. An HTTP success
   updates transport only.
3. **Verified outcomes only.** `EcosystemRouter.recordTaskOutcome` and
   `EcologicalMemory.recordVerified` are the only quality-learning entry points.
4. **Version isolation.** Every key contains `modelVersion`; reputation never transfers.
5. **Unverified ≠ failure.** `taskOutcome: "unverified"` updates nothing.
6. **Replayable.** All sampling uses `SeededRandom`; decisions record their seed and
   policy version.
7. **One authoritative availability service.** `ProviderHealthManager` and
   `advancedRouter` share `globalEcosystemRouter`.

## Contracts

```ts
interface TaskContext { nicheWeights; complexity; reasoningDepth; toolRequirements;
  contextSizeTokens?; riskClass; qualityTarget; budgetUsd?; latencyTargetMs?; streaming;
  constraints }

interface Candidate { id; provider; model; modelVersion; costPer1kInputUsd;
  costPer1kOutputUsd; maxContextTokens?; available; supportsTools?; supportsStreaming?;
  policyLabels? }

interface LearningEvent { eventId; requestId; attemptId?; type; taskNiche;
  featureSchemaVersion; provider?; model?; modelVersion?; executionMode?;
  transportOutcome?; responseUsability?; taskOutcome?; verifierId?; verifierVersion?;
  verifierScore?; actualCost?; latencyMs?; fallbackUsed?; decisionPolicyVersion;
  timestamp }
```

## Known gaps

- The decision engine is **not yet wired into the request path**; production routing is
  still the pre-V3 heuristic. Wiring must be feature-flagged and shadow-tested.
- Harness exists but is not wired into the request path; no verifier registry,
  pairwise preference model or ensemble marginal-contribution estimator.
- Persistence is JSONL behind `LedgerStore`; no SQL backend or migrations yet.
- `docs/architecture/*.html` is a generated artifact and still shows the removed JEV node;
  the JSON source has been updated.
