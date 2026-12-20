/**
 * Niche-conditioned response thresholds.
 *
 * activation(m, niche) = stimulus^k / (stimulus^k + threshold^k)
 *
 * This is a CANDIDATE functional form (a Hill / Michaelis–Menten curve), not an
 * established fact; the tests pin its invariants so alternatives can be
 * compared later. It is evaluated in log space to stay numerically stable for
 * large stimuli or tiny thresholds.
 *
 * Thresholds are learned only from VERIFIED outcomes, with a minimum sample
 * requirement before the learned value is used for decisions.
 */

export function clampThreshold(t: number): number {
  if (!Number.isFinite(t)) return 0.5;
  return Math.min(1e6, Math.max(1e-6, t));
}

/** Numerically stable Hill activation. */
export function activation(stimulus: number, threshold: number, k = 2): number {
  if (!(stimulus > 0)) return 0;
  const t = clampThreshold(threshold);
  const kk = Math.max(1e-6, k);
  // 1 / (1 + exp(k*(ln t - ln s)))
  const z = kk * (Math.log(t) - Math.log(stimulus));
  if (z > 700) return 0;
  if (z < -700) return 1;
  return 1 / (1 + Math.exp(z));
}

export interface ThresholdState {
  threshold: number;
  samples: number;
  lastUpdateMs: number;
}

export class ResponseThresholdStore {
  private states = new Map<string, ThresholdState>();
  constructor(
    private readonly defaultThreshold = 0.5,
    private readonly minSamples = 5,
    private readonly learningRate = 0.1
  ) {}

  getState(key: string): ThresholdState {
    return this.states.get(key) ?? { threshold: this.defaultThreshold, samples: 0, lastUpdateMs: 0 };
  }

  /** Threshold used for decisions: the learned one only once it is supported. */
  effectiveThreshold(key: string): number {
    const s = this.getState(key);
    return s.samples >= this.minSamples ? s.threshold : this.defaultThreshold;
  }

  activationFor(key: string, stimulus: number, k = 2): number {
    return activation(stimulus, this.effectiveThreshold(key), k);
  }

  /**
   * Heuristic stochastic-approximation step on log-threshold: a success at a
   * given stimulus pulls the threshold down, a failure pushes it up. Step size
   * shrinks with sample count. This is deliberately simple and uncalibrated;
   * it must not be described as a fitted psychometric function.
   */
  observe(key: string, stimulus: number, success: boolean, nowMs = Date.now()): void {
    if (!(stimulus > 0)) return;
    const s = this.getState(key);
    const a = activation(stimulus, s.threshold);
    const lr = this.learningRate / (1 + Math.sqrt(s.samples));
    const logT = Math.log(clampThreshold(s.threshold));
    const nextLogT = logT + lr * (success ? -(1 - a) : a);
    this.states.set(key, {
      threshold: clampThreshold(Math.exp(nextLogT)),
      samples: s.samples + 1,
      lastUpdateMs: nowMs,
    });
  }

  reset(): void {
    this.states.clear();
  }
}
