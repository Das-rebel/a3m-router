/**
 * Evidence calibration on chronological holdouts (ADR-011).
 */

import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_CALIBRATION_DEFAULTS,
  EVIDENCE_CALIBRATION_SCHEMA_VERSION,
  applyEvidenceCalibration,
  calibrateEvidence,
  freshnessWeight,
  retrievalRelevanceWeight,
  type CalibrationObservation,
} from '../../src/learning/evidenceCalibration';

function obs(
  i: number,
  predicted: number,
  actual: 0 | 1,
  day: number,
  similarity?: number
): CalibrationObservation {
  return {
    timestamp: new Date(Date.UTC(2026, 0, day, 0, 0, 0)).toISOString(),
    predictedSuccessProbability: predicted,
    actualSuccess: actual,
    ...(similarity !== undefined ? { similarity } : {}),
    taskId: `t${i}`,
  };
}

describe('retrievalRelevanceWeight', () => {
  it('is 0 at or below the minimum similarity', () => {
    expect(retrievalRelevanceWeight(null)).toBe(0);
    expect(retrievalRelevanceWeight(undefined)).toBe(0);
    expect(retrievalRelevanceWeight(0)).toBe(0);
    expect(retrievalRelevanceWeight(0.05, 0.1, 0.6)).toBe(0);
  });

  it('is 1 at or above full-weight similarity', () => {
    expect(retrievalRelevanceWeight(0.6, 0.1, 0.6)).toBe(1);
    expect(retrievalRelevanceWeight(0.95, 0.1, 0.6)).toBe(1);
  });

  it('is linear in between so weak matches are not full-strength evidence', () => {
    expect(retrievalRelevanceWeight(0.35, 0.1, 0.6)).toBeCloseTo(0.5, 10);
    expect(retrievalRelevanceWeight(0.2, 0.1, 0.6)).toBeLessThan(1);
    expect(retrievalRelevanceWeight(0.2, 0.1, 0.6)).toBeGreaterThan(0);
  });
});

describe('freshnessWeight', () => {
  it('is 1 at age 0 and for unknown age', () => {
    expect(freshnessWeight(0)).toBe(1);
    expect(freshnessWeight(null)).toBe(1);
    expect(freshnessWeight(undefined)).toBe(1);
    expect(freshnessWeight(-5)).toBe(1);
  });

  it('is 0.5 at one half-life and decreases with age', () => {
    const half = EVIDENCE_CALIBRATION_DEFAULTS.freshnessHalfLifeMs;
    expect(freshnessWeight(half, half)).toBeCloseTo(0.5, 10);
    expect(freshnessWeight(2 * half, half)).toBeCloseTo(0.25, 10);
    expect(freshnessWeight(half * 10, half)).toBeLessThan(freshnessWeight(half, half));
  });

  it('handles a non-positive half-life', () => {
    expect(freshnessWeight(0, 0)).toBe(1);
    expect(freshnessWeight(1, 0)).toBe(0);
  });
});

describe('calibrateEvidence', () => {
  it('declares its schema and defaults', () => {
    expect(EVIDENCE_CALIBRATION_SCHEMA_VERSION).toBe('evidence-calibration-v1');
    expect(EVIDENCE_CALIBRATION_DEFAULTS.calibrationFraction).toBe(0.5);
  });

  it('splits chronologically: earliest observations calibrate, later ones are the holdout', () => {
    const observations = [
      // deliberately out of order in the input
      obs(3, 0.8, 1, 4),
      obs(1, 0.8, 1, 1),
      obs(4, 0.8, 0, 5),
      obs(2, 0.8, 0, 2),
    ];
    const model = calibrateEvidence(observations, { calibrationFraction: 0.5 });
    expect(model.calibrationSize).toBe(2);
    expect(model.holdoutSize).toBe(2);
    expect(model.calibrationPeriod.startedAt).toBe(obs(1, 0, 0, 1).timestamp);
    expect(model.calibrationPeriod.endedAt).toBe(obs(2, 0, 0, 2).timestamp);
    expect(model.holdoutPeriod.startedAt).toBe(obs(3, 0, 0, 4).timestamp);
    expect(model.holdoutPeriod.endedAt).toBe(obs(4, 0, 0, 5).timestamp);
  });

  it('drops invalid observations and reports the count', () => {
    const bad = [
      { timestamp: 'not-a-date', predictedSuccessProbability: 0.5, actualSuccess: 1 },
      { timestamp: '2026-01-01T00:00:00.000Z', predictedSuccessProbability: 2, actualSuccess: 0 },
      { timestamp: '2026-01-01T00:00:00.000Z', predictedSuccessProbability: 0.5, actualSuccess: 1 },
    ] as unknown as CalibrationObservation[];
    const model = calibrateEvidence(bad);
    expect(model.droppedObservations).toBe(2);
    expect(model.calibrationSize + model.holdoutSize).toBe(1);
  });

  it('handles an empty set without inventing metrics', () => {
    const model = calibrateEvidence([]);
    expect(model.calibrationSize).toBe(0);
    expect(model.holdoutSize).toBe(0);
    expect(model.confidence.degenerate).toBe(true);
    expect(model.confidence.a).toBe(1);
    expect(model.confidence.b).toBe(0);
    expect(model.metrics.calibration.brier).toBeNull();
    expect(model.metrics.holdoutBefore.brier).toBeNull();
    expect(model.metrics.holdoutAfter.brier).toBeNull();
    expect(model.freshness.referenceTimestamp).toBeNull();
  });

  it('marks a single-class calibration set as degenerate and uses the identity map', () => {
    const model = calibrateEvidence([
      obs(1, 0.6, 1, 1),
      obs(2, 0.7, 1, 2),
      obs(3, 0.8, 1, 3),
      obs(4, 0.9, 1, 4),
    ]);
    expect(model.confidence.degenerate).toBe(true);
    expect(model.confidence.a).toBe(1);
    expect(model.confidence.b).toBe(0);
  });

  it('reduces Brier score on a chronological holdout when calibration predictions are overconfident', () => {
    // Calibration period: predicted 0.9 but only ~1/3 actually succeed.
    const calibration: CalibrationObservation[] = [];
    for (let i = 0; i < 30; i++) {
      calibration.push(obs(i, 0.9, i % 3 === 0 ? 1 : 0, 1 + i));
    }
    // Holdout: same overconfident predictions.
    const holdout: CalibrationObservation[] = [];
    for (let i = 0; i < 20; i++) {
      holdout.push(obs(100 + i, 0.9, i % 3 === 0 ? 1 : 0, 40 + i));
    }
    const model = calibrateEvidence([...calibration, ...holdout], { calibrationFraction: 0.6 });
    expect(model.confidence.degenerate).toBe(false);
    expect(model.metrics.holdoutBefore.brier).not.toBeNull();
    expect(model.metrics.holdoutAfter.brier).not.toBeNull();
    expect(model.metrics.holdoutAfter.brier!).toBeLessThan(model.metrics.holdoutBefore.brier!);
    // The fitted map pulls 0.9 down toward the observed rate.
    expect(model.confidence.a * 0.9 + model.confidence.b).toBeLessThan(0.9);
  });

  it('does not let the holdout change the fitted calibration (no future leakage)', () => {
    const calibration = Array.from({ length: 10 }, (_, i) =>
      obs(i, 0.8, i % 2 === 0 ? 1 : 0, 1 + i)
    );
    const holdoutA = [obs(100, 0.8, 1, 20), obs(101, 0.8, 1, 21)];
    const holdoutB = [obs(100, 0.8, 0, 20), obs(101, 0.8, 0, 21)];
    const a = calibrateEvidence([...calibration, ...holdoutA], { calibrationFraction: 10 / 12 });
    const b = calibrateEvidence([...calibration, ...holdoutB], { calibrationFraction: 10 / 12 });
    expect(a.confidence).toEqual(b.confidence);
    expect(a.retrievalRelevance).toEqual(b.retrievalRelevance);
  });

  it('builds an empirical retrieval-relevance table from calibration-time similarities only', () => {
    const observations = [
      obs(1, 0.8, 1, 1, 0.05),
      obs(2, 0.8, 0, 2, 0.15),
      obs(3, 0.8, 1, 3, 0.75),
      obs(4, 0.8, 0, 4, 0.95),
      // holdout similarity must not enter the bins
      obs(5, 0.8, 1, 10, 0.55),
    ];
    const model = calibrateEvidence(observations, {
      calibrationFraction: 0.8,
      similarityBins: 5,
    });
    const bins = model.retrievalRelevance.bins;
    expect(bins).toHaveLength(5);
    expect(bins.reduce((sum, b) => sum + b.observations, 0)).toBe(4);
    // bin 0 (0..0.2) has both low-sim observations; weight is 0 there because below minSimilarity 0.1
    const lowBin = bins[0];
    expect(lowBin.observations).toBe(2);
    expect(lowBin.weight).toBe(retrievalRelevanceWeight(0.1));
    // weights are monotone non-decreasing with similarity
    for (let i = 1; i < bins.length; i++) {
      expect(bins[i].weight).toBeGreaterThanOrEqual(bins[i - 1].weight);
    }
    // the highest bin has full weight
    expect(bins[4].weight).toBe(1);
    expect(bins[4].observations).toBe(1);
  });

  it('counts stale observations relative to the newest observation', () => {
    const half = 10 * 24 * 60 * 60 * 1000; // 10 days
    const nowMs = Date.parse('2026-02-01T00:00:00.000Z');
    const old = {
      timestamp: new Date(nowMs - 25 * 24 * 60 * 60 * 1000).toISOString(),
      predictedSuccessProbability: 0.5,
      actualSuccess: 1 as const,
    };
    const fresh = {
      timestamp: new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
      predictedSuccessProbability: 0.5,
      actualSuccess: 0 as const,
    };
    const model = calibrateEvidence([old, fresh], {
      freshnessHalfLifeMs: half,
      referenceTimestamp: '2026-02-01T00:00:00.000Z',
    });
    expect(model.freshness.staleObservations).toBe(1);
    expect(model.freshness.referenceTimestamp).toBe('2026-02-01T00:00:00.000Z');
  });

  it('is deterministic', () => {
    const observations = [
      obs(1, 0.9, 1, 1, 0.2),
      obs(2, 0.7, 0, 2, 0.7),
      obs(3, 0.5, 1, 3, 0.4),
      obs(4, 0.3, 0, 4, 0.9),
    ];
    expect(calibrateEvidence(observations)).toEqual(calibrateEvidence(observations));
  });
});

describe('applyEvidenceCalibration', () => {
  it('applies the fitted confidence map and retrieval/freshness weights', () => {
    const observations = [
      obs(1, 0.9, 1, 1),
      obs(2, 0.9, 0, 2),
      obs(3, 0.2, 0, 3),
      obs(4, 0.2, 0, 4),
    ];
    const model = calibrateEvidence(observations, { calibrationFraction: 0.75 });
    const out = applyEvidenceCalibration(model, 0.9, { similarity: 0.7, ageMs: 0 });
    expect(out.calibratedProbability).toBeGreaterThanOrEqual(0);
    expect(out.calibratedProbability).toBeLessThanOrEqual(1);
    expect(out.retrievalWeight).toBe(1);
    expect(out.freshnessWeight).toBe(1);
    expect(out.combinedWeight).toBe(1);
  });

  it('gives unknown similarity a retrieval weight of 0 (never full-strength evidence)', () => {
    const model = calibrateEvidence([obs(1, 0.5, 1, 1), obs(2, 0.5, 0, 2)]);
    const out = applyEvidenceCalibration(model, 0.5, { similarity: null, ageMs: 0 });
    expect(out.retrievalWeight).toBe(0);
    expect(out.combinedWeight).toBe(0);
  });

  it('reduces the combined weight as evidence ages', () => {
    const model = calibrateEvidence([obs(1, 0.5, 1, 1), obs(2, 0.5, 0, 2)]);
    const fresh = applyEvidenceCalibration(model, 0.5, { similarity: 0.8, ageMs: 0 });
    const old = applyEvidenceCalibration(model, 0.5, {
      similarity: 0.8,
      ageMs: model.freshness.halfLifeMs * 2,
    });
    expect(old.combinedWeight).toBeLessThan(fresh.combinedWeight);
    expect(old.combinedWeight).toBeCloseTo(fresh.combinedWeight * 0.25, 10);
  });

  it('clamps the calibrated probability to [0, 1]', () => {
    const model = calibrateEvidence([obs(1, 0.5, 1, 1), obs(2, 0.5, 0, 2)]);
    const low = applyEvidenceCalibration(model, -5);
    const high = applyEvidenceCalibration(model, 5);
    expect(low.calibratedProbability).toBe(0);
    expect(high.calibratedProbability).toBe(1);
  });
});
