/**
 * Ensemble marginal contribution by seeded Monte Carlo permutation sampling.
 *
 * For an ensemble S, delta_i = value(S ∪ {i}) − value(S). The sampler walks
 * random permutations (Fisher–Yates, not sort(() => Math.random() - 0.5)) and
 * averages each player's incremental value, returning a 95% interval and the
 * sample count. `value` must be an independent task utility or verifier score;
 * agreement with the first model is not ground truth. Cost is reported, never
 * folded into value.
 */

import { SeededRandom, type RandomSource } from '../decision/seededRandom';

export interface MarginalContributionOptions {
  samples: number;
  seed: number;
  /** Independent task value of a subset. Must be deterministic. */
  value: (subset: ReadonlySet<string>) => number;
  /** Optional resource cost per player, reported separately. */
  costUsd?: (player: string) => number;
  rng?: RandomSource;
}

export interface MarginalContribution {
  player: string;
  estimate: number;
  ci95: [number, number];
  samples: number;
  costUsd: number;
}

/** In-place Fisher–Yates using the supplied reproducible source. */
export function fisherYates<T>(items: T[], rng: RandomSource): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function estimateMarginalContributions(
  players: string[],
  opts: MarginalContributionOptions
): MarginalContribution[] {
  const samples = Math.max(1, Math.floor(opts.samples));
  const rng = opts.rng ?? new SeededRandom(opts.seed);
  const deltas = new Map<string, number[]>(players.map((p) => [p, []]));

  for (let s = 0; s < samples; s++) {
    const order = fisherYates(players, rng);
    const prefix = new Set<string>();
    let base = opts.value(prefix);
    for (const p of order) {
      prefix.add(p);
      const withP = opts.value(prefix);
      deltas.get(p)!.push(withP - base);
      base = withP;
    }
  }

  return players.map((p) => {
    const xs = deltas.get(p)!;
    const n = xs.length;
    const mean = xs.reduce((a, b) => a + b, 0) / n;
    const variance = n > 1 ? xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
    const half = 1.96 * Math.sqrt(variance / n);
    return {
      player: p,
      estimate: mean,
      ci95: [mean - half, mean + half],
      samples: n,
      costUsd: opts.costUsd?.(p) ?? 0,
    };
  });
}
