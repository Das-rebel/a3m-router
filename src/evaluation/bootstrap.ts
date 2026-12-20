/**
 * Seeded bootstrap confidence intervals.
 *
 * Used to report uncertainty instead of point estimates. Resampling uses the
 * shared reproducible PRNG, so a report is identical for a given seed.
 */

import { SeededRandom } from '../decision/seededRandom';

export interface BootstrapOptions {
  samples?: number;
  seed?: number;
  /** Two-sided confidence level, e.g. 0.95. */
  confidence?: number;
}

export interface BootstrapResult {
  estimate: number;
  lo: number;
  hi: number;
  samples: number;
  confidence: number;
}

export const meanStatistic = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

export function bootstrapCI(
  values: number[],
  statistic: (xs: number[]) => number = meanStatistic,
  opts: BootstrapOptions = {}
): BootstrapResult {
  const confidence = Math.min(0.999, Math.max(0.5, opts.confidence ?? 0.95));
  const samples = Math.max(1, Math.floor(opts.samples ?? 1000));
  const rng = new SeededRandom(opts.seed ?? 1);
  const n = values.length;
  const estimate = statistic(values);
  if (n === 0) return { estimate: Number.NaN, lo: Number.NaN, hi: Number.NaN, samples, confidence };

  const draws: number[] = [];
  for (let s = 0; s < samples; s++) {
    const resample: number[] = new Array(n);
    for (let i = 0; i < n; i++) resample[i] = values[Math.floor(rng.next() * n)];
    draws.push(statistic(resample));
  }
  draws.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  const lo = draws[Math.floor(alpha * (samples - 1))];
  const hi = draws[Math.ceil((1 - alpha) * (samples - 1))];
  return { estimate, lo, hi, samples, confidence };
}
