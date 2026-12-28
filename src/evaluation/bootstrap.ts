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

/**
 * Paired bootstrap confidence interval for a difference of means.
 *
 * Both arrays are aligned element-wise (the same unit - a task, a user - in
 * both arms), and the resampling unit is the pair. Paired resampling is the
 * right unit here because the arms share the task, so the task's difficulty
 * cancels out; resampling the arms independently would overstate the
 * uncertainty.
 */
export function bootstrapPairedCI(
  treatment: number[],
  control: number[],
  opts: BootstrapOptions = {}
): BootstrapResult {
  const confidence = Math.min(0.999, Math.max(0.5, opts.confidence ?? 0.95));
  const samples = Math.max(1, Math.floor(opts.samples ?? 1000));
  const rng = new SeededRandom(opts.seed ?? 1);
  const n = Math.min(treatment.length, control.length);
  if (n === 0) {
    return { estimate: Number.NaN, lo: Number.NaN, hi: Number.NaN, samples, confidence };
  }
  const estimate = meanStatistic(treatment.slice(0, n)) - meanStatistic(control.slice(0, n));

  const draws: number[] = [];
  for (let s = 0; s < samples; s++) {
    let tSum = 0;
    let cSum = 0;
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng.next() * n);
      tSum += treatment[idx];
      cSum += control[idx];
    }
    draws.push(tSum / n - cSum / n);
  }
  draws.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  const lo = draws[Math.floor(alpha * (samples - 1))];
  const hi = draws[Math.ceil((1 - alpha) * (samples - 1))];
  return { estimate, lo, hi, samples, confidence };
}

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
