/**
 * Evidence calibration on chronological holdouts (ADR-011).
 *
 * The memory policy's confidence, retrieval relevance, freshness and
 * uncertainty must be calibrated on a clean chronological holdout before the
 * evidence is allowed to affect selection:
 *
 *   - `calibrateEvidence(observations)` splits observations by TIME (earliest
 *     first = calibration, latest = holdout; no future data leaks into
 *     calibration), fits a linear confidence recalibration
 *     `p' = clamp(a*p + b, 0, 1)` by minimising Brier score on the calibration
 *     set, builds a retrieval-relevance weight table from similarity bins, and
 *     reports freshness (stale evidence) and uncertainty metrics (Brier, log
 *     loss, expected calibration error) before and after calibration.
 *   - `applyEvidenceCalibration(model, predicted, similarity?, ageMs?)` maps a
 *     raw predicted probability to a calibrated probability and a retrieval
 *     relevance weight in [0, 1]. Weak matches never get full weight.
 *   - `freshnessWeight(halfLifeMs, ageMs)` = 0.5 ^ (age / halfLife), so older
 *     evidence contributes less and is never treated as fresh.
 *
 * Every metric is computed on VERIFIED outcomes only; invalid observations are
 * dropped and reported, never silently counted.
 */

import {
  brierScore,
  expectedCalibrationError,
  logLoss,
  type CalibrationPoint,
} from '../evaluation/calibration';

export const EVIDENCE_CALIBRATION_SCHEMA_VERSION = 'evidence-calibration-v1';

export const EVIDENCE_CALIBRATION_DEFAULTS = {
  calibrationFraction: 0.5,
  minSimilarity: 0.1,
  fullWeightSimilarity: 0.6,
  similarityBins: 5,
  freshnessHalfLifeMs: 30 * 24 * 60 * 60 * 1000, // 30 days
  reliabilityBins: 10,
} as const;

export interface CalibrationObservation {
  /** When the outcome was observed (ISO-8601). Defines the chronological order. */
  timestamp: string;
  /** Predicted probability of verified success, 0..1. */
  predictedSuccessProbability: number;
  /** Observed verified outcome: 1 = success, 0 = failure. */
  actualSuccess: 0 | 1;
  /** Retrieval similarity of the evidence used, 0..1 (optional). */
  similarity?: number | null;
  /** Age of the evidence used, in ms (optional; derived from timestamp when omitted). */
  evidenceAgeMs?: number | null;
  candidateId?: string;
  taskId?: string;
}

export interface SimilarityBin {
  lo: number;
  hi: number;
  observations: number;
  meanSimilarity: number | null;
  observedSuccessRate: number | null;
  /** Retrieval weight assigned to this bin (0 at/below minSimilarity, 1 at/above full). */
  weight: number;
}

export interface EvidenceCalibrationModel {
  schemaVersion: typeof EVIDENCE_CALIBRATION_SCHEMA_VERSION;
  calibrationSize: number;
  holdoutSize: number;
  droppedObservations: number;
  calibrationPeriod: { startedAt: string | null; endedAt: string | null };
  holdoutPeriod: { startedAt: string | null; endedAt: string | null };
  /** Linear confidence recalibration: p' = clamp(a*p + b, 0, 1). */
  confidence: { a: number; b: number; degenerate: boolean };
  /** Similarity -> retrieval relevance weight table. */
  retrievalRelevance: {
    minSimilarity: number;
    fullWeightSimilarity: number;
    bins: SimilarityBin[];
  };
  freshness: {
    halfLifeMs: number;
    staleObservations: number;
    /** Timestamp of the newest observation, the reference for age when none is given. */
    referenceTimestamp: string | null;
  };
  metrics: {
    calibration: { brier: number | null; logLoss: number | null; ece: number | null };
    holdoutBefore: { brier: number | null; logLoss: number | null; ece: number | null };
    holdoutAfter: { brier: number | null; logLoss: number | null; ece: number | null };
  };
}

export interface EvidenceCalibrationOptions {
  calibrationFraction?: number;
  minSimilarity?: number;
  fullWeightSimilarity?: number;
  similarityBins?: number;
  freshnessHalfLifeMs?: number;
  reliabilityBins?: number;
  /** Reference "now" for freshness. Defaults to the newest observation. */
  referenceTimestamp?: string;
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

function numOrNull(x: number): number | null {
  return Number.isFinite(x) ? x : null;
}

/**
 * Retrieval relevance weight for a similarity score: 0 at or below
 * `minSimilarity`, 1 at or above `fullWeightSimilarity`, linear in between.
 * Weak matches never get full weight.
 */
export function retrievalRelevanceWeight(
  similarity: number | null | undefined,
  minSimilarity: number = EVIDENCE_CALIBRATION_DEFAULTS.minSimilarity,
  fullWeightSimilarity: number = EVIDENCE_CALIBRATION_DEFAULTS.fullWeightSimilarity
): number {
  if (similarity == null || !Number.isFinite(similarity)) return 0;
  if (fullWeightSimilarity <= minSimilarity) return similarity >= fullWeightSimilarity ? 1 : 0;
  return clamp01((similarity - minSimilarity) / (fullWeightSimilarity - minSimilarity));
}

/**
 * Exponential freshness weight: 1 at age 0, 0.5 at one half-life.
 * A negative age (future timestamp) is treated as age 0.
 */
export function freshnessWeight(
  ageMs: number | null | undefined,
  halfLifeMs: number = EVIDENCE_CALIBRATION_DEFAULTS.freshnessHalfLifeMs
): number {
  if (ageMs == null || !Number.isFinite(ageMs)) return 1;
  if (halfLifeMs <= 0) return ageMs <= 0 ? 1 : 0;
  const age = Math.max(0, ageMs);
  return Math.pow(0.5, age / halfLifeMs);
}

function pointsFrom(obs: CalibrationObservation[]): CalibrationPoint[] {
  return obs.map((o) => ({ predicted: clamp01(o.predictedSuccessProbability), outcome: o.actualSuccess }));
}

function metrics(points: CalibrationPoint[], bins: number) {
  if (points.length === 0) {
    return { brier: null, logLoss: null, ece: null };
  }
  return {
    brier: numOrNull(brierScore(points)),
    logLoss: numOrNull(logLoss(points)),
    ece: numOrNull(expectedCalibrationError(points, bins)),
  };
}

function fitLinearRecalibration(points: CalibrationPoint[]): { a: number; b: number; degenerate: boolean } {
  if (points.length === 0) return { a: 1, b: 0, degenerate: true };
  const outcomes = new Set(points.map((p) => p.outcome));
  if (outcomes.size < 2) return { a: 1, b: 0, degenerate: true };

  // Deterministic coarse-to-fine grid search minimising Brier score.
  let best = { a: 1, b: 0, score: Number.POSITIVE_INFINITY };
  const evalAB = (a: number, b: number): number => {
    let total = 0;
    for (const p of points) {
      const pred = clamp01(a * p.predicted + b);
      total += (pred - p.outcome) ** 2;
    }
    return total / points.length;
  };
  for (let a = 0; a <= 3.0001; a += 0.1) {
    for (let b = -0.5; b <= 0.5001; b += 0.05) {
      const score = evalAB(a, b);
      if (score < best.score - 1e-12) best = { a, b, score };
    }
  }
  // fine grid around the best coarse point
  const coarse = { ...best };
  for (let da = -0.1; da <= 0.1001; da += 0.01) {
    for (let db = -0.05; db <= 0.0501; db += 0.005) {
      const a = Math.max(0, coarse.a + da);
      const b = coarse.b + db;
      const score = evalAB(a, b);
      if (score < best.score - 1e-12) best = { a, b, score };
    }
  }
  return { a: Number(best.a.toFixed(4)), b: Number(best.b.toFixed(4)), degenerate: false };
}

/**
 * Calibrate confidence, retrieval relevance and freshness on a chronological
 * holdout split. Deterministic for a given input.
 */
export function calibrateEvidence(
  observations: CalibrationObservation[],
  options: EvidenceCalibrationOptions = {}
): EvidenceCalibrationModel {
  const calibrationFraction =
    options.calibrationFraction ?? EVIDENCE_CALIBRATION_DEFAULTS.calibrationFraction;
  const minSimilarity = options.minSimilarity ?? EVIDENCE_CALIBRATION_DEFAULTS.minSimilarity;
  const fullWeightSimilarity =
    options.fullWeightSimilarity ?? EVIDENCE_CALIBRATION_DEFAULTS.fullWeightSimilarity;
  const similarityBins =
    options.similarityBins ?? EVIDENCE_CALIBRATION_DEFAULTS.similarityBins;
  const halfLifeMs =
    options.freshnessHalfLifeMs ?? EVIDENCE_CALIBRATION_DEFAULTS.freshnessHalfLifeMs;
  const reliabilityBins =
    options.reliabilityBins ?? EVIDENCE_CALIBRATION_DEFAULTS.reliabilityBins;

  // ---- clean observations ----
  const usable: CalibrationObservation[] = [];
  let dropped = 0;
  observations.forEach((o) => {
    if (
      !o ||
      typeof o.timestamp !== 'string' ||
      Number.isNaN(Date.parse(o.timestamp)) ||
      typeof o.predictedSuccessProbability !== 'number' ||
      !Number.isFinite(o.predictedSuccessProbability) ||
      o.predictedSuccessProbability < 0 ||
      o.predictedSuccessProbability > 1 ||
      (o.actualSuccess !== 0 && o.actualSuccess !== 1)
    ) {
      dropped++;
      return;
    }
    usable.push(o);
  });

  // ---- chronological split: earliest first = calibration, latest = holdout ----
  const indexed = usable.map((o, i) => ({ o, i, t: Date.parse(o.timestamp) }));
  indexed.sort((a, b) => a.t - b.t || a.i - b.i);
  const cut = Math.floor(indexed.length * Math.min(1, Math.max(0, calibrationFraction)));
  const calibrationObs = indexed.slice(0, cut).map((x) => x.o);
  const holdoutObs = indexed.slice(cut).map((x) => x.o);

  const newest = indexed.length > 0 ? indexed[indexed.length - 1] : null;
  const referenceTs =
    options.referenceTimestamp && !Number.isNaN(Date.parse(options.referenceTimestamp))
      ? options.referenceTimestamp
      : newest
        ? newest.o.timestamp
        : null;
  const referenceMs = referenceTs ? Date.parse(referenceTs) : null;

  // ---- confidence recalibration ----
  const calibrationPoints = pointsFrom(calibrationObs);
  const fit = fitLinearRecalibration(calibrationPoints);
  const recalibrate = (p: number) => clamp01(fit.a * p + fit.b);

  const holdoutBeforePoints = pointsFrom(holdoutObs);
  const holdoutAfterPoints = holdoutObs.map((o) => ({
    predicted: recalibrate(clamp01(o.predictedSuccessProbability)),
    outcome: o.actualSuccess,
  }));

  // ---- retrieval relevance table ----
  const bins: SimilarityBin[] = [];
  const nBins = Math.max(1, Math.floor(similarityBins));
  for (let i = 0; i < nBins; i++) {
    const lo = i / nBins;
    const hi = (i + 1) / nBins;
    const inBin = calibrationObs.filter((o) => {
      const sim = o.similarity;
      if (typeof sim !== 'number' || !Number.isFinite(sim)) return false;
      return sim >= lo && (i === nBins - 1 ? sim <= hi : sim < hi);
    });
    const withSim = inBin
      .map((o) => o.similarity as number)
      .filter((v) => Number.isFinite(v));
    const successes = inBin.filter((o) => o.actualSuccess === 1).length;
    bins.push({
      lo,
      hi,
      observations: inBin.length,
      meanSimilarity:
        withSim.length > 0 ? withSim.reduce((a, b) => a + b, 0) / withSim.length : null,
      observedSuccessRate: inBin.length > 0 ? successes / inBin.length : null,
      weight: retrievalRelevanceWeight((lo + hi) / 2, minSimilarity, fullWeightSimilarity),
    });
  }

  // ---- freshness ----
  let staleObservations = 0;
  if (referenceMs != null) {
    for (const o of usable) {
      if (referenceMs - Date.parse(o.timestamp) > halfLifeMs) staleObservations++;
    }
  }

  return {
    schemaVersion: EVIDENCE_CALIBRATION_SCHEMA_VERSION,
    calibrationSize: calibrationObs.length,
    holdoutSize: holdoutObs.length,
    droppedObservations: dropped,
    calibrationPeriod: {
      startedAt: calibrationObs.length > 0 ? calibrationObs[0].timestamp : null,
      endedAt:
        calibrationObs.length > 0
          ? calibrationObs[calibrationObs.length - 1].timestamp
          : null,
    },
    holdoutPeriod: {
      startedAt: holdoutObs.length > 0 ? holdoutObs[0].timestamp : null,
      endedAt: holdoutObs.length > 0 ? holdoutObs[holdoutObs.length - 1].timestamp : null,
    },
    confidence: { a: fit.a, b: fit.b, degenerate: fit.degenerate },
    retrievalRelevance: {
      minSimilarity,
      fullWeightSimilarity,
      bins,
    },
    freshness: {
      halfLifeMs,
      staleObservations,
      referenceTimestamp: referenceTs,
    },
    metrics: {
      calibration: metrics(calibrationPoints, reliabilityBins),
      holdoutBefore: metrics(holdoutBeforePoints, reliabilityBins),
      holdoutAfter: metrics(holdoutAfterPoints, reliabilityBins),
    },
  };
}

export interface AppliedEvidenceCalibration {
  /** Calibrated probability of verified success, 0..1. */
  calibratedProbability: number;
  /** Retrieval relevance weight in [0,1] (0 when similar is absent/unknown). */
  retrievalWeight: number;
  /** Freshness weight in [0,1]. */
  freshnessWeight: number;
  /** Combined weight = retrievalWeight * freshnessWeight. */
  combinedWeight: number;
}

/**
 * Apply a calibration model to a new prediction.
 *
 * `similarity` and `ageMs` are optional: when missing, the retrieval relevance
 * weight is 0 (weak/unknown relevance is not full-strength evidence) and the
 * freshness weight is 1 (age unknown does not silently make evidence stale).
 */
export function applyEvidenceCalibration(
  model: EvidenceCalibrationModel,
  predictedSuccessProbability: number,
  opts: { similarity?: number | null; ageMs?: number | null } = {}
): AppliedEvidenceCalibration {
  const p = clamp01(predictedSuccessProbability);
  const calibratedProbability = clamp01(model.confidence.a * p + model.confidence.b);
  const retrievalWeight = retrievalRelevanceWeight(
    opts.similarity,
    model.retrievalRelevance.minSimilarity,
    model.retrievalRelevance.fullWeightSimilarity
  );
  const fw = freshnessWeight(opts.ageMs, model.freshness.halfLifeMs);
  return {
    calibratedProbability,
    retrievalWeight,
    freshnessWeight: fw,
    combinedWeight: retrievalWeight * fw,
  };
}
