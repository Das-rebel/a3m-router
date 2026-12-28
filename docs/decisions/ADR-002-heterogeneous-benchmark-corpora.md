# ADR-002: Measure routing policies on heterogeneous corpora

- Status: **Accepted**
- Date: 2026-12-28
- Informs: [ADR-001](ADR-001-experience-driven-router.md) (experience-driven, memory-based router)
- Evidence: [LLMROUTERBENCH_MULTI_SLICE_RESULTS.md](../LLMROUTERBENCH_MULTI_SLICE_RESULTS.md)

## Context

The first LLMRouterBench measurement used one slice of one dataset (`aime/hybrid`). On it, the
memory challenger tied a training-best single model and the conclusion recorded was that
evidence-driven routing does not beat static model selection.

That measurement was made on a **homogeneous corpus**. Every task in a single-dataset slice
shares a structural key — intent, language, execution mode, risk class, tool use — so evidence
retrieval has no feature on which to discriminate between tasks. A direct measurement confirmed
the consequence: the challenger selected **one or two candidates for the entire slice** and
performed at or below the training-best model.

Production request traffic is not homogeneous. It mixes maths, code, science and reading
comprehension in one stream, which is precisely the condition under which a task-conditioned
router can be better than one globally best model.

Measured on these single-dataset corpora, per-intent routing (the best model per intent bucket,
fitted on training tasks only) beats a single global best model by at most 0.0151 and is *worse*
on `gpqa/test`. So the ceiling for any task-discriminative router on that data is near zero — the
earlier conclusion was largely a property of the corpus, not of the router.

## Decision

**A routing policy may only be evaluated on a corpus whose task types genuinely differ.** A
single-dataset slice is a valid diagnostic but is not evidence about task-conditioned routing.

Concretely:

- `combineLlmRouterBenchSlices()` merges slices into one pool, re-indexing tasks so indices from
  different slices cannot collide and preserving task signatures so retrieval can still tell the
  slices apart.
- `RunLlmRouterBenchTournamentInput.combineSlices` runs a tournament over the combined pool.
- Every reported result names whether the corpus was homogeneous or heterogeneous, because the
  two answer different questions.

Measured on the combined pools (success objective, same-task lift over the training-best single
model, with a seeded paired bootstrap over the same task subset):

| Pool | Tasks | Models | global | memory | lift | 95% CI | cost ratio | distinct picks |
|---|---:|---:|---:|---:|---:|---|---:|---:|
| all five slices | 2199 | 20 | 0.6523 | 0.6777 | 0.0184 | [-0.0103, 0.0460] | 0.86 | 7 |
| four slices | 2139 | 20 | 0.6554 | 0.6842 | 0.0213 | [0.0047, 0.0367] | 0.78 | 7 |
| three slices | 1442 | 20 | 0.7851 | 0.7799 | -0.0052 | [-0.0399, 0.0312] | 0.72 | 5 |
| two slices | 362 | 22 | 0.7931 | 0.8483 | 0.0552 | [0.0000, 0.1103] | 1.28 | 2 |

## Consequences

- On a heterogeneous corpus the memory challenger **discriminates**: it selects seven different
  candidates instead of the one or two it collapses to on a homogeneous slice, and it is cheaper
  per verified success in three of the four compositions.
- The lift is small — about two points — and **it is not statistically established**. The
  five-slice composition's interval crosses zero, and only one of four compositions tried
  separates from zero. With four compositions tried, one significant result is roughly what
  multiple comparisons produce by chance. The honest statement is therefore *suggestive, not
  established*, and this ADR supersedes the earlier wording that called it "the first measured
  evidence that memory routing beats static selection".
- Reporting the interval is what revealed this. A bare point estimate of +0.0184 reads as a win;
  the paired bootstrap shows it is not separable from zero. Every reported lift now carries its
  interval (`bootstrapPairedCI`, seed 1337, 2000 samples).
- The rollout gate still returns `fail`, on `lift_over_historical_model` (see ADR-003). The margin
  is small and comes from one corpus.
- Production routing stays legacy-authoritative and the memory challenger stays shadow-only
  (ADR-001). This decision changes how the policy is *measured*, not whether it is *promoted*.
- The next benchmark must use task types with larger gaps (long-context versus code versus
  tool-use with substantial minority groups), several pool compositions rather than one, and a
  different train/holdout seed.

## Non-goals

- Claiming a production advantage from these numbers.
- Treating the historical-model baseline as a target to beat (ADR-003).
