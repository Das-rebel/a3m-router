/**
 * Thompson sampling for candidate selection.
 *
 * One utility draw per candidate from its posterior predictive; the argmax is
 * selected. Exploration comes from posterior uncertainty itself, so there is
 * no separate exploration bonus to double-count. Ties are broken
 * deterministically by candidate id.
 */

import type { TaskContext } from '../intelligence/taskContext';
import type { Candidate } from './candidateEligibility';
import { projectedCostUsd } from './candidateEligibility';
import { dominantNiche } from './monteCarloEngine';
import type { PosteriorStore } from './posteriorStore';
import { posteriorKey } from './posteriorStore';
import { SeededRandom } from './seededRandom';
import {
  deriveUtilityWeights,
  riskSeverityForClass,
  utility,
  utilityScales,
} from './utilityEstimator';

export interface ThompsonSelection {
  candidate: Candidate | null;
  sampledUtilities: Record<string, number>;
  seed: number;
}

export function selectThompson(
  eligible: Candidate[],
  ctx: TaskContext,
  store: PosteriorStore,
  seed: number,
  estimatedOutputTokens = 0
): ThompsonSelection {
  if (eligible.length === 0) return { candidate: null, sampledUtilities: {}, seed };
  const rng = new SeededRandom(seed);
  const weights = deriveUtilityWeights(ctx);
  const scales = utilityScales(ctx);
  const niche = dominantNiche(ctx.nicheWeights);
  const inputTokens = ctx.contextSizeTokens ?? 0;
  const priorLatencyMs = ctx.latencyTargetMs ?? 5_000;

  const ordered = [...eligible].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sampledUtilities: Record<string, number> = {};
  let best: Candidate | null = null;
  let bestU = -Infinity;

  for (const c of ordered) {
    const key = posteriorKey(c.id, niche);
    const quality = store.sampleQuality(key, rng);
    const transport = store.sampleTransport(key, rng);
    const lat = store.sampleLatencyMs(key, rng);
    const cost = store.sampleCostUsd(key, rng);
    const latency = Number.isFinite(lat) ? lat : priorLatencyMs;
    const costUsd = Number.isFinite(cost) ? cost : projectedCostUsd(c, inputTokens, estimatedOutputTokens || inputTokens);
    const u = utility(
      {
        quality,
        transport,
        costUsd,
        latencyMs: latency,
        // Task-level severity. Transport is charged once, inside utility().
        riskSeverity: riskSeverityForClass(ctx.riskClass),
      },
      weights,
      scales
    );
    sampledUtilities[c.id] = u;
    if (u > bestU || (u === bestU && best !== null && c.id < best.id)) {
      bestU = u;
      best = c;
    }
  }
  return { candidate: best, sampledUtilities, seed };
}
