/**
 * Calibration, bootstrap, feedback attribution and the synthetic report.
 * Deterministic; no network.
 */

import { describe, expect, it } from 'vitest';
import {
  brierScore,
  expectedCalibrationError,
  logLoss,
  reliabilityCurve,
  type CalibrationPoint,
} from '../src/evaluation/calibration';
import { bootstrapCI, bootstrapPairedCI, meanStatistic } from '../src/evaluation/bootstrap';
import { FeedbackAttributor, type AttemptRef } from '../src/learning/feedbackAttribution';
import { runBenchmarkReport } from '../src/benchmark/report';
import { makeSyntheticWorld } from '../src/benchmark/decisionBenchmark';

describe('calibration', () => {
  it('rewards correct confident predictions', () => {
    const perfect: CalibrationPoint[] = [
      { predicted: 1, outcome: 1 },
      { predicted: 0, outcome: 0 },
    ];
    expect(brierScore(perfect)).toBe(0);
    expect(logLoss(perfect)).toBeLessThan(1e-6);
  });

  it('penalises wrong confident predictions', () => {
    expect(brierScore([{ predicted: 1, outcome: 0 }])).toBe(1);
    expect(logLoss([{ predicted: 1, outcome: 0 }])).toBeGreaterThan(10);
  });

  it('returns NaN for empty input instead of a fake zero', () => {
    expect(Number.isNaN(brierScore([]))).toBe(true);
    expect(Number.isNaN(logLoss([]))).toBe(true);
    expect(Number.isNaN(expectedCalibrationError([]))).toBe(true);
  });

  it('clamps invalid probabilities and ignores non-finite ones', () => {
    expect(brierScore([{ predicted: 5, outcome: 1 }])).toBe(0);
    expect(Number.isNaN(brierScore([{ predicted: Number.NaN, outcome: 1 }]))).toBe(true);
  });

  it('documents its binning in the reliability curve', () => {
    const bins = reliabilityCurve(
      [
        { predicted: 0.05, outcome: 0 },
        { predicted: 0.95, outcome: 1 },
      ],
      10
    );
    expect(bins).toHaveLength(10);
    expect(bins[0]).toMatchObject({ lo: 0, hi: 0.1, count: 1, observed: 0 });
    expect(bins[9].observed).toBe(1);
    const wellCalibrated = expectedCalibrationError([
      { predicted: 0.05, outcome: 0 },
      { predicted: 0.95, outcome: 1 },
    ]);
    const badlyCalibrated = expectedCalibrationError([
      { predicted: 0.95, outcome: 0 },
      { predicted: 0.05, outcome: 1 },
    ]);
    expect(wellCalibrated).toBeLessThan(badlyCalibrated);
    expect(badlyCalibrated).toBeGreaterThanOrEqual(0);
  });
});

describe('bootstrap', () => {
  it('is deterministic for a seed and brackets the estimate', () => {
    const xs = [0.2, 0.4, 0.6, 0.8, 1.0];
    const a = bootstrapCI(xs, meanStatistic, { samples: 500, seed: 7 });
    const b = bootstrapCI(xs, meanStatistic, { samples: 500, seed: 7 });
    expect(a).toEqual(b);
    expect(a.lo).toBeLessThanOrEqual(a.estimate);
    expect(a.hi).toBeGreaterThanOrEqual(a.estimate);
    expect(a.samples).toBe(500);
  });

  it('handles empty input without inventing a value', () => {
    const r = bootstrapCI([], meanStatistic, { seed: 1 });
    expect(Number.isNaN(r.estimate)).toBe(true);
  });

  it('narrows as sample size grows', () => {
    const small = bootstrapCI([0, 1, 0, 1], meanStatistic, { seed: 2, samples: 300 });
    const big = bootstrapCI(Array.from({ length: 400 }, (_, i) => (i % 2)), meanStatistic, { seed: 2, samples: 300 });
    expect(big.hi - big.lo).toBeLessThan(small.hi - small.lo);
  });
});

describe('paired bootstrap', () => {
  it('is deterministic for a seed and brackets the estimate', () => {
    const treatment = [1, 1, 0, 1, 0, 1, 1, 0];
    const control = [1, 0, 0, 0, 0, 1, 0, 0];
    const a = bootstrapPairedCI(treatment, control, { samples: 500, seed: 11 });
    const b = bootstrapPairedCI(treatment, control, { samples: 500, seed: 11 });
    expect(a).toEqual(b);
    expect(a.lo).toBeLessThanOrEqual(a.estimate);
    expect(a.hi).toBeGreaterThanOrEqual(a.estimate);
    expect(a.samples).toBe(500);
    expect(a.confidence).toBeCloseTo(0.95);
  });

  it('reports a zero difference with a degenerate interval when the arms match', () => {
    const xs = [0, 1, 0, 1, 1, 0];
    const r = bootstrapPairedCI(xs, xs, { samples: 300, seed: 3 });
    expect(r.estimate).toBeCloseTo(0);
    expect(r.lo).toBeCloseTo(0);
    expect(r.hi).toBeCloseTo(0);
  });

  it('treats the pair as the resampling unit, so a shared task effect cancels', () => {
    // Every task is hard for the control arm and easy for the treatment arm:
    // the paired difference is large and tight, because the shared task
    // difficulty cancels instead of adding variance.
    const treatment = [1, 1, 1, 1, 1, 1, 1, 1];
    const control = [0, 0, 0, 0, 0, 0, 0, 0];
    const r = bootstrapPairedCI(treatment, control, { samples: 300, seed: 5 });
    expect(r.estimate).toBeCloseTo(1);
    expect(r.lo).toBeCloseTo(1);
    expect(r.hi).toBeCloseTo(1);
  });

  it('handles empty input without inventing a value', () => {
    const r = bootstrapPairedCI([], [], { seed: 1 });
    expect(Number.isNaN(r.estimate)).toBe(true);
    expect(Number.isNaN(r.lo)).toBe(true);
  });

  it('aligns the arms to the shorter length', () => {
    const r = bootstrapPairedCI([1, 1, 0], [0], { samples: 100, seed: 2 });
    expect(Number.isFinite(r.estimate)).toBe(true);
  });
});

describe('feedback attribution', () => {
  const attempt = (over: Partial<AttemptRef> = {}): AttemptRef => ({
    attemptId: 'at1',
    requestId: 'r1',
    candidateId: 'c1',
    provider: 'p',
    model: 'm',
    modelVersion: '1',
    niche: { coding: 1 },
    transportOutcome: 'success',
    timestampMs: 10,
    ...over,
  });

  it('attributes a signal exactly once', () => {
    const a = new FeedbackAttributor([attempt()]);
    const first = a.attribute({ feedbackId: 'f1', requestId: 'r1', kind: 'positive' });
    expect(first).toMatchObject({ attemptId: 'at1', taskOutcome: 'success', weight: 1 });
    expect(a.attribute({ feedbackId: 'f1', requestId: 'r1', kind: 'positive' })).toBeNull();
    expect(a.attributedCount).toBe(1);
  });

  it('prefers the explicit attempt and otherwise the latest', () => {
    const a = new FeedbackAttributor([attempt({ attemptId: 'old', timestampMs: 1 }), attempt({ attemptId: 'new', timestampMs: 5 })]);
    expect(a.attribute({ feedbackId: 'f1', requestId: 'r1', kind: 'negative' })?.attemptId).toBe('new');
    expect(a.attribute({ feedbackId: 'f2', requestId: 'r1', attemptId: 'old', kind: 'correction' })?.attemptId).toBe('old');
  });

  it('never turns a transport failure into task evidence', () => {
    const a = new FeedbackAttributor([attempt({ transportOutcome: 'timeout' })]);
    const r = a.attribute({ feedbackId: 'f1', requestId: 'r1', kind: 'negative' });
    expect(r).toMatchObject({ taskOutcome: 'unverified', weight: 0 });
    expect(r!.reason).toContain('transport');
  });

  it('ignores neutral feedback and unknown requests', () => {
    const a = new FeedbackAttributor([attempt()]);
    expect(a.attribute({ feedbackId: 'f1', requestId: 'r1', kind: 'none' })).toBeNull();
    expect(a.attribute({ feedbackId: 'f2', requestId: 'nope', kind: 'positive' })).toBeNull();
  });

  it('clamps confidence into a usable weight', () => {
    const a = new FeedbackAttributor([attempt()]);
    expect(a.attribute({ feedbackId: 'f1', requestId: 'r1', kind: 'positive', confidence: 5 })!.weight).toBe(1);
    expect(a.attribute({ feedbackId: 'f2', requestId: 'r1', kind: 'positive', confidence: -2 })!.weight).toBe(0);
  });
});

describe('synthetic benchmark report', () => {
  const world = makeSyntheticWorld(7, 6, 120);

  it('is deterministic, labelled synthetic, and covers every policy', () => {
    const a = runBenchmarkReport(world, [1, 2, 3]);
    const b = runBenchmarkReport(world, [1, 2, 3]);
    expect(a).toEqual(b);
    expect(a.synthetic).toBe(true);
    expect(a.seeds).toEqual([1, 2, 3]);
    expect(a.rows.length).toBe(8);
    expect(a.markdown).toContain('SYNTHETIC');
    expect(a.markdown).toContain('not');
    for (const r of a.rows) {
      expect(r.constraintViolations).toBe(0);
      expect(r.successRate.lo).toBeLessThanOrEqual(r.successRate.hi);
      expect(r.meanRegret.lo).toBeLessThanOrEqual(r.meanRegret.hi);
    }
  });

  it('oracle dominates random on mean regret', () => {
    const rows = runBenchmarkReport(world, [1, 2, 3, 4, 5]).rows;
    const oracle = rows.find((r) => r.policy === 'oracle')!;
    const random = rows.find((r) => r.policy === 'random')!;
    expect(oracle.meanRegret.mean).toBe(0);
    expect(oracle.meanRegret.mean).toBeLessThanOrEqual(random.meanRegret.mean);
  });
});
