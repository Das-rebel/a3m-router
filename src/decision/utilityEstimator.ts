/**
 * Task-conditioned utility. Weights are explicit, bounded and derived from the
 * request's own constraints; a weighted score never overrides a hard gate
 * (those are applied in candidateEligibility before this runs).
 */

import type { TaskContext } from '../intelligence/taskContext';

export interface UtilityWeights {
  lambdaCost: number;
  lambdaLatency: number;
  lambdaRisk: number;
}

export const DEFAULT_UTILITY_WEIGHTS: UtilityWeights = {
  lambdaCost: 0.25,
  lambdaLatency: 0.15,
  lambdaRisk: 0.6,
};

export interface UtilityInputs {
  /** Posterior-predicted probability of meeting acceptance criteria, [0,1]. */
  quality: number;
  /** Transport availability draw, [0,1]. */
  transport: number;
  costUsd: number;
  latencyMs: number;
  /**
   * Severity of the task's risk class, [0,1].
   *
   * This is a TASK property, not a candidate property. Transport reliability
   * must NOT be folded in here: transport already enters the utility exactly
   * once, through the delivery probability `quality * transport`. Scoring
   * `1 - transport` a second time as a risk penalty double-counted transport
   * and distorted candidate rankings.
   */
  riskSeverity: number;
}

/**
 * Map a risk class to a severity in [0,1].
 *
 * A high-risk task demands more quality, because a wrong answer there is
 * more costly than a slow one.
 */
export function riskSeverityForClass(riskClass: string | undefined): number {
  switch (riskClass) {
    case 'restricted':
      return 1;
    case 'high':
      return 0.5;
    case 'medium':
      return 0.25;
    default:
      return 0;
  }
}

export interface UtilityScales {
  costUsd: number;
  latencyMs: number;
}

/** Normalisation scales so that cost/latency terms are comparable to quality. */
export function utilityScales(ctx: TaskContext, fallbackCostUsd = 0.01): UtilityScales {
  return {
    costUsd: Math.max(ctx.budgetUsd ?? fallbackCostUsd, 1e-6),
    latencyMs: Math.max(ctx.latencyTargetMs ?? 10_000, 1),
  };
}

/**
 * Weights from constraints, each clamped to [0,1]:
 * - a stated budget raises cost sensitivity,
 * - a stated latency target raises latency sensitivity,
 * - higher risk classes raise risk sensitivity,
 * - a high quality target lowers cost sensitivity (quality matters more).
 */
export function deriveUtilityWeights(ctx: TaskContext): UtilityWeights {
  const riskBoost = ctx.riskClass === 'restricted' ? 0.3 : ctx.riskClass === 'high' ? 0.2 : ctx.riskClass === 'medium' ? 0.1 : 0;
  const budgetBoost = ctx.budgetUsd != null ? 0.2 : 0;
  const latencyBoost = ctx.latencyTargetMs != null ? 0.15 : 0;
  const qualityPull = ctx.qualityTarget >= 0.9 ? 0.15 : 0;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return {
    lambdaCost: clamp(DEFAULT_UTILITY_WEIGHTS.lambdaCost + budgetBoost - qualityPull),
    lambdaLatency: clamp(DEFAULT_UTILITY_WEIGHTS.lambdaLatency + latencyBoost),
    lambdaRisk: clamp(DEFAULT_UTILITY_WEIGHTS.lambdaRisk + riskBoost),
  };
}

/**
 * Expected utility of one candidate.
 *
 * Transport reliability enters EXACTLY ONCE, as the probability that a
 * response is actually delivered: `quality * transport`. It is never also
 * charged as a separate risk penalty — that double count penalised
 * unreliable candidates twice and made the ranking misleading.
 *
 * The risk term is a task-level severity that raises the price of low
 * quality on riskier tasks. It is independent of the candidate.
 */
export function utility(i: UtilityInputs, w: UtilityWeights, s: UtilityScales): number {
  const expectedQuality = i.quality * i.transport;
  const riskSeverity = Number.isFinite(i.riskSeverity)
    ? Math.min(1, Math.max(0, i.riskSeverity))
    : 0;
  return (
    expectedQuality -
    w.lambdaCost * (i.costUsd / s.costUsd) -
    w.lambdaLatency * (i.latencyMs / s.latencyMs) -
    w.lambdaRisk * riskSeverity * (1 - i.quality)
  );
}

/** Lower-tail mean (worst `tail` fraction) of a utility sample. */
export function cvar(samples: number[], tail = 0.1): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const k = Math.max(1, Math.ceil(sorted.length * tail));
  let sum = 0;
  for (let i = 0; i < k; i++) sum += sorted[i];
  return sum / k;
}

export function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}
