/**
 * Posterior predictive state for each (candidate, niche).
 *
 * Model quality and provider availability are deliberately SEPARATE
 * posteriors: a healthy connection says nothing about answer correctness.
 *
 * Priors are Beta(1, 1) (uniform). They are intentionally weak and documented
 * rather than tuned: an unobserved candidate must look uncertain, not good.
 */

import type { RandomSource } from './seededRandom';
// Canonical candidate identity lives in src/identity/candidateIdentity.ts and is
// re-exported here for backward compatibility with existing importers.
export { candidateIdentity } from '../identity/candidateIdentity';

export interface BetaState {
  alpha: number;
  beta: number;
  /** Raw number of observations. */
  samples: number;
  /** Samples discounted by evaluator reliability. */
  effectiveSamples: number;
  lastUpdateMs: number;
  evidenceSource: string;
}

export interface RunningStats {
  n: number;
  mean: number;
  m2: number;
  min: number;
  max: number;
  lastUpdateMs: number;
}

export const BETA_PRIOR = { alpha: 1, beta: 1 } as const;
export const POSTERIOR_SCHEMA_VERSION = 'posterior-v1';

export function betaMean(s: BetaState): number {
  return s.alpha / (s.alpha + s.beta);
}

export function betaVariance(s: BetaState): number {
  const a = s.alpha;
  const b = s.beta;
  const t = a + b;
  return (a * b) / (t * t * (t + 1));
}

/**
 * Sample Beta(a, b) via two Gamma draws. Marsaglia–Tsang for shape >= 1,
 * with the standard shape+k boost followed by a power correction for shape < 1.
 */
export function sampleGamma(shape: number, rng: RandomSource): number {
  if (!(shape > 0)) return 0;
  if (shape < 1) {
    // Gamma(shape) = Gamma(shape+1) * U^(1/shape)
    const u = rng.next();
    return sampleGamma(shape + 1, rng) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      // Box–Muller from two uniform draws.
      const u1 = Math.max(rng.next(), Number.EPSILON);
      const u2 = rng.next();
      x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng.next();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function sampleBeta(s: BetaState, rng: RandomSource): number {
  const x = sampleGamma(s.alpha, rng);
  const y = sampleGamma(s.beta, rng);
  const t = x + y;
  if (t <= 0) return betaMean(s);
  return Math.min(1, Math.max(0, x / t));
}

export function emptyStats(nowMs = 0): RunningStats {
  return { n: 0, mean: 0, m2: 0, min: Infinity, max: -Infinity, lastUpdateMs: nowMs };
}

/** Welford update: numerically stable mean/variance in one pass. */
export function addSample(s: RunningStats, value: number, nowMs: number): RunningStats {
  if (!Number.isFinite(value)) return s;
  const n = s.n + 1;
  const delta = value - s.mean;
  const mean = s.mean + delta / n;
  const m2 = s.m2 + delta * (value - mean);
  return {
    n,
    mean,
    m2,
    min: Math.min(s.min, value),
    max: Math.max(s.max, value),
    lastUpdateMs: nowMs,
  };
}

export function statsStdDev(s: RunningStats): number {
  return s.n > 1 ? Math.sqrt(Math.max(0, s.m2 / (s.n - 1))) : 0;
}

/** Key must include model version: reputation never transfers across versions. */
export function posteriorKey(candidateId: string, niche: string): string {
  return `${candidateId}::${niche}`;
}

export type Staleness = 'fresh' | 'stale';

export interface PosteriorSnapshot {
  key: string;
  schemaVersion: string;
  quality: BetaState & { mean: number; variance: number };
  transport: BetaState & { mean: number; variance: number };
  latencyMs: RunningStats & { stdDev: number };
  costUsd: RunningStats;
  lastUpdateMs: number;
  /** Age of the newest evidence at the time of the call. */
  ageMs: number;
  /** 'stale' when ageMs exceeds the documented threshold. */
  staleness: Staleness;
}

/** Default: a week without evidence marks a posterior stale (not wrong). */
export const DEFAULT_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export interface UpdateOptions {
  /** Evaluator reliability in [0,1]; discounts effectiveSamples. */
  weight?: number;
  evidenceSource?: string;
  nowMs?: number;
}

/**
 * In-memory posterior store behind a small interface so a durable
 * implementation (ledger-backed) can replace it without touching callers.
 */
export class PosteriorStore {
  private quality = new Map<string, BetaState>();
  private transport = new Map<string, BetaState>();
  private latency = new Map<string, RunningStats>();
  private cost = new Map<string, RunningStats>();

  private prior(nowMs: number): BetaState {
    return {
      alpha: BETA_PRIOR.alpha,
      beta: BETA_PRIOR.beta,
      samples: 0,
      effectiveSamples: 0,
      lastUpdateMs: nowMs,
      evidenceSource: 'prior',
    };
  }

  getQuality(key: string, nowMs = 0): BetaState {
    return this.quality.get(key) ?? this.prior(nowMs);
  }

  getTransport(key: string, nowMs = 0): BetaState {
    return this.transport.get(key) ?? this.prior(nowMs);
  }

  updateQuality(key: string, success: boolean, opts: UpdateOptions = {}): void {
    const nowMs = opts.nowMs ?? Date.now();
    const w = Math.min(1, Math.max(0, opts.weight ?? 1));
    const s = { ...this.getQuality(key, nowMs) };
    if (success) s.alpha += w;
    else s.beta += w;
    s.samples += 1;
    s.effectiveSamples += w;
    s.lastUpdateMs = nowMs;
    s.evidenceSource = opts.evidenceSource ?? s.evidenceSource;
    this.quality.set(key, s);
  }

  /**
   * Fractional (soft) quality evidence: a verifier score in [0,1] contributes
   * `score` to alpha and `1-score` to beta. This uses the score instead of
   * thresholding it into a lossy boolean. Weight is evaluator reliability.
   */
  updateQualityScore(key: string, score: number, opts: UpdateOptions = {}): void {
    const nowMs = opts.nowMs ?? Date.now();
    const s0 = Number.isFinite(score) ? Math.min(1, Math.max(0, score)) : 0;
    const w = Math.min(1, Math.max(0, opts.weight ?? 1));
    const s = { ...this.getQuality(key, nowMs) };
    s.alpha += w * s0;
    s.beta += w * (1 - s0);
    s.samples += 1;
    s.effectiveSamples += w;
    s.lastUpdateMs = nowMs;
    s.evidenceSource = opts.evidenceSource ?? s.evidenceSource;
    this.quality.set(key, s);
  }

  updateTransport(key: string, success: boolean, opts: UpdateOptions = {}): void {
    const nowMs = opts.nowMs ?? Date.now();
    const s = { ...this.getTransport(key, nowMs) };
    if (success) s.alpha += 1;
    else s.beta += 1;
    s.samples += 1;
    s.effectiveSamples += 1;
    s.lastUpdateMs = nowMs;
    s.evidenceSource = opts.evidenceSource ?? 'transport';
    this.transport.set(key, s);
  }

  updateLatency(key: string, latencyMs: number, nowMs = Date.now()): void {
    this.latency.set(key, addSample(this.latency.get(key) ?? emptyStats(nowMs), latencyMs, nowMs));
  }

  updateCost(key: string, costUsd: number, nowMs = Date.now()): void {
    this.cost.set(key, addSample(this.cost.get(key) ?? emptyStats(nowMs), costUsd, nowMs));
  }

  sampleQuality(key: string, rng: RandomSource, nowMs = 0): number {
    return sampleBeta(this.getQuality(key, nowMs), rng);
  }

  sampleTransport(key: string, rng: RandomSource, nowMs = 0): number {
    return sampleBeta(this.getTransport(key, nowMs), rng);
  }

  /**
   * Latency draw: log-normal around the observed mean with a coefficient of
   * variation derived from observed spread (clamped). With no data, returns
   * NaN so the caller can apply a documented prior instead of inventing one.
   */
  sampleLatencyMs(key: string, rng: RandomSource): number {
    const s = this.latency.get(key);
    if (!s || s.n === 0 || s.mean <= 0) return Number.NaN;
    const sd = statsStdDev(s);
    const cv = Math.min(1, Math.max(0.05, sd / s.mean));
    const sigma = Math.sqrt(Math.log(1 + cv * cv));
    const mu = Math.log(s.mean) - (sigma * sigma) / 2;
    const u1 = Math.max(rng.next(), Number.EPSILON);
    const u2 = rng.next();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return Math.exp(mu + sigma * z);
  }

  /** Cost draw: observed mean with multiplicative jitter (±20%) when data exists. */
  sampleCostUsd(key: string, rng: RandomSource): number {
    const s = this.cost.get(key);
    if (!s || s.n === 0) return Number.NaN;
    return Math.max(0, s.mean * (0.8 + 0.4 * rng.next()));
  }

  snapshot(key: string, nowMs = 0, staleAfterMs = DEFAULT_STALE_AFTER_MS): PosteriorSnapshot {
    const q = this.getQuality(key);
    const t = this.getTransport(key);
    const l = this.latency.get(key) ?? emptyStats();
    const c = this.cost.get(key) ?? emptyStats();
    const lastUpdateMs = Math.max(q.lastUpdateMs, t.lastUpdateMs, l.lastUpdateMs, c.lastUpdateMs);
    // nowMs = 0 means "no clock supplied": report fresh rather than a huge age.
    const ageMs = nowMs > 0 && lastUpdateMs > 0 ? Math.max(0, nowMs - lastUpdateMs) : 0;
    return {
      key,
      schemaVersion: POSTERIOR_SCHEMA_VERSION,
      quality: { ...q, mean: betaMean(q), variance: betaVariance(q) },
      transport: { ...t, mean: betaMean(t), variance: betaVariance(t) },
      latencyMs: { ...l, stdDev: statsStdDev(l) },
      costUsd: { ...c },
      lastUpdateMs,
      ageMs,
      staleness: ageMs > staleAfterMs ? 'stale' : 'fresh',
    };
  }

  /**
   * Discard evidence for a candidate whose identity, version, price or
   * capability changed. Matches by exact key or key prefix (e.g. every niche
   * for one candidate id: `invalidate('p/m@1')`).
   *
   * Returns the number of entries removed across all posteriors.
   */
  invalidate(keyOrPrefix: string): number {
    let removed = 0;
    const sweep = (m: Map<string, unknown>): void => {
      for (const k of [...m.keys()]) {
        if (k === keyOrPrefix || k.startsWith(`${keyOrPrefix}::`)) {
          m.delete(k);
          removed++;
        }
      }
    };
    sweep(this.quality);
    sweep(this.transport);
    sweep(this.latency);
    sweep(this.cost);
    return removed;
  }

  /** Export for durable snapshots / replay verification. */
  exportState(): { schemaVersion: string; quality: Record<string, BetaState>; transport: Record<string, BetaState>; latency: Record<string, RunningStats>; cost: Record<string, RunningStats> } {
    return {
      schemaVersion: POSTERIOR_SCHEMA_VERSION,
      quality: Object.fromEntries([...this.quality].map(([k, v]) => [k, { ...v }])),
      transport: Object.fromEntries([...this.transport].map(([k, v]) => [k, { ...v }])),
      latency: Object.fromEntries([...this.latency].map(([k, v]) => [k, { ...v }])),
      cost: Object.fromEntries([...this.cost].map(([k, v]) => [k, { ...v }])),
    };
  }

  /**
   * Restore a snapshot produced by `exportState()`.
   *
   * Rejects an unknown schema version. Entries are copied so the caller cannot
   * mutate the store through the snapshot object. Returns the number of entries
   * restored across all maps.
   */
  importState(state: {
    schemaVersion: string;
    quality: Record<string, BetaState>;
    transport: Record<string, BetaState>;
    latency: Record<string, RunningStats>;
    cost: Record<string, RunningStats>;
  }): number {
    if (!state || state.schemaVersion !== POSTERIOR_SCHEMA_VERSION) {
      throw new Error(
        `Unsupported posterior state schemaVersion: ${String(state?.schemaVersion)}`
      );
    }
    this.quality = new Map(
      Object.entries(state.quality ?? {}).map(([k, v]) => [k, { ...v }])
    );
    this.transport = new Map(
      Object.entries(state.transport ?? {}).map(([k, v]) => [k, { ...v }])
    );
    this.latency = new Map(
      Object.entries(state.latency ?? {}).map(([k, v]) => [k, { ...v }])
    );
    this.cost = new Map(
      Object.entries(state.cost ?? {}).map(([k, v]) => [k, { ...v }])
    );
    return this.quality.size + this.transport.size + this.latency.size + this.cost.size;
  }
}
