# ADR-004: The request fingerprint is the request identity

- Status: **Accepted**
- Date: 2026-12-28
- Informs: [ADR-001](ADR-001-experience-driven-router.md), [ADR-002](ADR-002-heterogeneous-benchmark-corpora.md)
- Evidence: `src/learning/retrieval.ts`, `test/retrieval.test.ts` stages 6c and 6d

## Context

The memory challenger was observed picking a model with a 0.56 training success rate over one
with a 0.89 rate — a router that could not see its own evidence. Tracing it found the cause in
the retrieval layer.

The near-duplicate test was:

```ts
sameFingerprint || (sameStructure && lexicalSimilarity >= 0.92)
```

The second clause compares only **coarse signature fields**: intent, language, modality, output
contract, execution mode, risk class, tool use. Two genuinely different requests that share
those fields were therefore treated as duplicates of each other. In a homogeneous corpus, where
every task shares a structural key, **118 training episodes collapsed to 11**.

With 11 observations the challenger's verified-quality estimate stopped discriminating: five very
different models ended up with an *identical* lower bound (0.688, 11 successes, 0 failures), so
the ranking fell through to the cost tie-break and the challenger became "pick the cheapest model
that happened to succeed on the retrieved window".

## Decision

**The fingerprint is the request identity.**

- When both requests carry a fingerprint, distinct requests are **distinct observations**, even
  when they share a coarse structural key.
- The structural-plus-lexical heuristic is retained only as a fallback for legacy episodes that
  carry no fingerprint at all, where no request identity exists.
- Near-duplicate collapsing must never silently shrink the evidence window below the point where
  a candidate's quality can be estimated.

Measured effect on the same-task lift over the training-best single model (success objective):
`bbh/test` -0.2546 to -0.0046, `gpqa/test` -0.1625 to -0.0625.

## Consequences

- The memory's quality signal is informative again, which is what makes the heterogeneous-pool
  result in ADR-002 possible.
- Pinned by two regression tests: distinct requests sharing a structural key are not collapsed,
  and legacy fingerprint-less episodes still collapse structurally.
- The general rule for this codebase: **any retrieval stage whose output window can collapse makes
  every downstream ranking degenerate into a tie-break.** Assert the window size, not just the
  aggregate.
- Production impact is expected to be small — in live traffic, repeated client requests do share a
  fingerprint and are still collapsed as intended.

## Non-goals

- Changing the structural key or the signature fields.
- Widening retrieval thresholds to inflate the evidence window.
