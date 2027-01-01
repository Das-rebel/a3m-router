/**
 * Monte Carlo decision engine.
 *
 * For each eligible candidate it draws S samples from the posterior predictive
 * distributions (quality, transport, latency, cost) and scores a task-specific
 * utility. It then reports expected utility, the probability of being the best
 * candidate, a credible interval, downside risk (CVaR), expected cost/latency
 * and expected task success.
 *
 * This is posterior predictive sampling over candidate OUTCOMES, not dropout
 * over weights. It is seeded and therefore replayable.
 */

import type { TaskContext } from '../intelligence/taskContext';
import type { Candidate } from './candidateEligibility';
import { projectedCostUsd } from './candidateEligibility';
import type { PosteriorStore } from './posteriorStore';
import { posteriorKey } from './posteriorStore';
import { SeededRandom, type RandomSource } from './seededRandom';
import {
  cvar,
  deriveUtilityWeights,
  mean,
  quantile,
  riskSeverityForClass,
  utility,
  utilityScales,
  type UtilityWeights,
} from './utilityEstimator';

export const MONTE_CARLO_POLICY_VERSION = 'mc-v1';
/** Modest sample count for ordinary decisions; raise only for ambiguous rankings. */
export const DEFAULT_MC_SAMPLES = 32;
export const MAX_MC_SAMPLES = 256;

export interface MonteCarloConfig {
  samples?: number;
  seed?: number;
  weights?: Partial<UtilityWeights>;
  /** Used when no latency observations exist for a candidate. */
  priorLatencyMs?: number;
  estimatedOutputTokens?: number;
}

export interface CandidateSummary {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  expectedUtility: number;
  probBest: number;
  utilityP10: number;
  utilityP90: number;
  cvar10: number;
  expectedCostUsd: number;
  expectedLatencyMs: number;
  expectedTaskSuccess: number;
}

export interface MonteCarloResult {
  candidates: CandidateSummary[];
  bestCandidateId: string | null;
  samples: number;
  seed: number;
  policyVersion: string;
  weights: UtilityWeights;
}

/** Dominant niche for a task, for keying posteriors. */
export function dominantNiche(weights: Record<string, number>): string {
  let best = 'general';
  let bestW = -Infinity;
  for (const [k, v] of Object.entries(weights)) {
    if (v > bestW || (v === bestW && k < best)) {
      best = k;
      bestW = v;
    }
  }
  return best;
}

interface DrawContext {
  store: PosteriorStore;
  rng: RandomSource;
  key: string;
  candidate: Candidate;
  inputTokens: number;
  outputTokens: number;
  priorLatencyMs: number;
  scales: { costUsd: number; latencyMs: number };
  weights: UtilityWeights;
  /** The task's risk class, used for the task-level risk severity. */
  riskClass?: string;
}

function drawUtility(d: DrawContext): { u: number; cost: number; latency: number; success: number } {
  const quality = d.store.sampleQuality(d.key, d.rng);
  const transport = d.store.sampleTransport(d.key, d.rng);
  const sampledLatency = d.store.sampleLatencyMs(d.key, d.rng);
  const sampledCost = d.store.sampleCostUsd(d.key, d.rng);
  const latency = Number.isFinite(sampledLatency) ? sampledLatency : d.priorLatencyMs;
  const cost = Number.isFinite(sampledCost)
    ? sampledCost
    : projectedCostUsd(d.candidate, d.inputTokens, d.outputTokens);
  // Transport is charged exactly once, inside utility(). The risk term is the
  // TASK's risk severity, never `1 - transport`.
  const riskSeverity = riskSeverityForClass(d.riskClass);
  const u = utility(
    { quality, transport, costUsd: cost, latencyMs: latency, riskSeverity },
    d.weights,
    d.scales
  );
  return { u, cost, latency, success: quality * transport };
}

export function runMonteCarlo(
  eligible: Candidate[],
  ctx: TaskContext,
  store: PosteriorStore,
  config: MonteCarloConfig = {}
): MonteCarloResult {
  const samples = Math.min(MAX_MC_SAMPLES, Math.max(1, Math.floor(config.samples ?? DEFAULT_MC_SAMPLES)));
  const seed = config.seed ?? 0;
  const rng = new SeededRandom(seed);
  const weights: UtilityWeights = { ...deriveUtilityWeights(ctx), ...config.weights };
  const scales = utilityScales(ctx);
  const niche = dominantNiche(ctx.nicheWeights);
  const inputTokens = ctx.contextSizeTokens ?? 0;
  const outputTokens = config.estimatedOutputTokens ?? inputTokens;
  const priorLatencyMs = config.priorLatencyMs ?? ctx.latencyTargetMs ?? 5_000;

  // Stable order: decisions must not depend on registry iteration order.
  const ordered = [...eligible].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const perCandidate = new Map<string, { u: number[]; cost: number[]; latency: number[]; success: number[] }>();
  for (const c of ordered) {
    const d: DrawContext = {
      store,
      rng,
      key: posteriorKey(c.id, niche),
      candidate: c,
      inputTokens,
      outputTokens,
      priorLatencyMs,
      scales,
      weights,
      riskClass: ctx.riskClass,
    };
    const acc = { u: [] as number[], cost: [] as number[], latency: [] as number[], success: [] as number[] };
    for (let s = 0; s < samples; s++) {
      const draw = drawUtility(d);
      acc.u.push(draw.u);
      acc.cost.push(draw.cost);
      acc.latency.push(draw.latency);
      acc.success.push(draw.success);
    }
    perCandidate.set(c.id, acc);
  }

  // Probability of being best, computed per sample index (paired draws).
  const bestCounts = new Map<string, number>(ordered.map((c) => [c.id, 0]));
  for (let s = 0; s < samples; s++) {
    let bestId: string | null = null;
    let bestU = -Infinity;
    for (const c of ordered) {
      const u = perCandidate.get(c.id)!.u[s];
      if (u > bestU || (u === bestU && bestId !== null && c.id < bestId)) {
        bestU = u;
        bestId = c.id;
      }
    }
    if (bestId) bestCounts.set(bestId, (bestCounts.get(bestId) ?? 0) + 1);
  }

  const candidates: CandidateSummary[] = ordered.map((c) => {
    const acc = perCandidate.get(c.id)!;
    return {
      candidateId: c.id,
      provider: c.provider,
      model: c.model,
      modelVersion: c.modelVersion,
      expectedUtility: mean(acc.u),
      probBest: (bestCounts.get(c.id) ?? 0) / samples,
      utilityP10: quantile(acc.u, 0.1),
      utilityP90: quantile(acc.u, 0.9),
      cvar10: cvar(acc.u, 0.1),
      expectedCostUsd: mean(acc.cost),
      expectedLatencyMs: mean(acc.latency),
      expectedTaskSuccess: mean(acc.success),
    };
  });

  let bestCandidateId: string | null = null;
  let bestExpected = -Infinity;
  for (const c of candidates) {
    if (c.expectedUtility > bestExpected || (c.expectedUtility === bestExpected && (bestCandidateId === null || c.candidateId < bestCandidateId))) {
      bestExpected = c.expectedUtility;
      bestCandidateId = c.candidateId;
    }
  }

  return { candidates, bestCandidateId, samples, seed, policyVersion: MONTE_CARLO_POLICY_VERSION, weights };
}
