/**
 * Probabilistic calibration of predicted task-quality scores.
 *
 * Inputs are (predicted probability, binary outcome) pairs from VERIFIED
 * outcomes only. Metrics:
 * - Brier score (mean squared error),
 * - log loss (clipped to avoid infinities),
 * - reliability curve over documented equal-width bins,
 * - ECE computed from that documented binning (not binning-free).
 *
 * Empty input returns NaN rather than a fake zero.
 */

export interface CalibrationPoint {
  /** Predicted probability of success, clamped to [0,1]. */
  predicted: number;
  /** 0 or 1 from an independent verifier. */
  outcome: 0 | 1;
  /** Optional importance weight. */
  weight?: number;
}

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

function clean(points: CalibrationPoint[]): CalibrationPoint[] {
  return points
    .filter((p) => Number.isFinite(p.predicted) && (p.outcome === 0 || p.outcome === 1))
    .map((p) => ({ predicted: clamp01(p.predicted), outcome: p.outcome, weight: p.weight != null && p.weight > 0 ? p.weight : 1 }));
}

export function brierScore(points: CalibrationPoint[]): number {
  const ps = clean(points);
  if (ps.length === 0) return Number.NaN;
  let num = 0;
  let den = 0;
  for (const p of ps) {
    num += (p.weight ?? 1) * (p.predicted - p.outcome) ** 2;
    den += p.weight ?? 1;
  }
  return num / den;
}

export function logLoss(points: CalibrationPoint[], eps = 1e-12): number {
  const ps = clean(points);
  if (ps.length === 0) return Number.NaN;
  let num = 0;
  let den = 0;
  for (const p of ps) {
    const q = Math.min(1 - eps, Math.max(eps, p.predicted));
    const w = p.weight ?? 1;
    num += -w * (p.outcome === 1 ? Math.log(q) : Math.log(1 - q));
    den += w;
  }
  return num / den;
}

export interface ReliabilityBin {
  lo: number;
  hi: number;
  count: number;
  meanPredicted: number;
  observed: number;
}

/**
 * Equal-width bins. Defaults to 10 bins over [0,1]; the edges are part of the
 * result so an ECE number is never reported without its binning.
 */
export function reliabilityCurve(points: CalibrationPoint[], binCount = 10): ReliabilityBin[] {
  const ps = clean(points);
  const bins = Math.max(1, Math.floor(binCount));
  const out: ReliabilityBin[] = Array.from({ length: bins }, (_, i) => ({
    lo: i / bins,
    hi: (i + 1) / bins,
    count: 0,
    meanPredicted: 0,
    observed: 0,
  }));
  for (const p of ps) {
    const idx = Math.min(bins - 1, Math.floor(p.predicted * bins));
    const b = out[idx];
    const w = p.weight ?? 1;
    const prev = b.count;
    b.count += w;
    b.meanPredicted = (b.meanPredicted * prev + p.predicted * w) / b.count;
    b.observed = (b.observed * prev + p.outcome * w) / b.count;
  }
  return out;
}

export function expectedCalibrationError(points: CalibrationPoint[], binCount = 10): number {
  const bins = reliabilityCurve(points, binCount);
  const total = bins.reduce((a, b) => a + b.count, 0);
  if (total === 0) return Number.NaN;
  return bins.reduce((acc, b) => acc + (b.count / total) * Math.abs(b.observed - b.meanPredicted), 0);
}
