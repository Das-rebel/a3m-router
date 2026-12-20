/**
 * Stage D: Bayesian Monte Carlo decision core.
 * Deterministic, no network, no provider calls.
 */

import { describe, expect, it } from 'vitest';
import {
  CANDIDATE,
} from './helpers/decisionFixtures';
import { filterEligible, projectedCostUsd, type Candidate, type EligibilityContext } from '../src/decision/candidateEligibility';
import {
  PosteriorStore,
  betaMean,
  posteriorKey,
  sampleBeta,
  statsStdDev,
} from '../src/decision/posteriorStore';
import { SeededRandom, hashSeed } from '../src/decision/seededRandom';
import { dominantNiche, runMonteCarlo } from '../src/decision/monteCarloEngine';
import { selectThompson } from '../src/decision/thompsonSampler';
import { estimateValueOfInformation, shouldTakeAction } from '../src/decision/valueOfInformation';
import { BudgetController } from '../src/decision/budgetController';
import { cvar, quantile } from '../src/decision/utilityEstimator';
import { deriveTaskContext } from '../src/intelligence/taskContext';

const ctx = deriveTaskContext({ messageText: 'debug this typescript stack trace', streaming: false });
const baseCtx: EligibilityContext = { estimatedInputTokens: 100, riskClass: 'low' };

function cand(over: Partial<Candidate> = {}): Candidate {
  return { ...CANDIDATE, ...over };
}

describe('seeded randomness', () => {
  it('is reproducible and in [0,1)', () => {
    const a = new SeededRandom(42);
    const b = new SeededRandom(42);
    for (let i = 0; i < 100; i++) {
      const x = a.next();
      expect(x).toBe(b.next());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
  it('different seeds differ', () => {
    expect(new SeededRandom(1).next()).not.toBe(new SeededRandom(2).next());
  });
  it('hashSeed is stable', () => {
    expect(hashSeed('abc')).toBe(hashSeed('abc'));
    expect(hashSeed('abc')).not.toBe(hashSeed('abd'));
  });
});

describe('beta posterior', () => {
  it('prior mean is 0.5 and samples stay in [0,1]', () => {
    const s = new PosteriorStore();
    const rng = new SeededRandom(7);
    expect(betaMean(s.getQuality('k'))).toBeCloseTo(0.5, 9);
    for (let i = 0; i < 200; i++) {
      const x = s.sampleQuality('k', rng);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1);
    }
  });

  it('updates with reliability weighting', () => {
    const s = new PosteriorStore();
    s.updateQuality('k', true, { weight: 0.5 });
    const q = s.getQuality('k');
    expect(q.alpha).toBeCloseTo(1.5, 9);
    expect(q.samples).toBe(1);
    expect(q.effectiveSamples).toBeCloseTo(0.5, 9);
  });

  it('sample mean approximates the analytic mean', () => {
    const s = new PosteriorStore();
    for (let i = 0; i < 3; i++) s.updateQuality('k', true);
    s.updateQuality('k', false);
    const rng = new SeededRandom(123);
    let sum = 0;
    const n = 20000;
    for (let i = 0; i < n; i++) sum += s.sampleQuality('k', rng);
    expect(sum / n).toBeCloseTo(betaMean(s.getQuality('k')), 2);
  });

  it('isolates model versions through the key', () => {
    const s = new PosteriorStore();
    const v1 = posteriorKey('prov/model@1', 'coding');
    const v2 = posteriorKey('prov/model@2', 'coding');
    s.updateQuality(v1, true);
    expect(s.getQuality(v2).samples).toBe(0);
    expect(s.getQuality(v2).alpha).toBe(1);
  });

  it('tracks latency with Welford stats', () => {
    const s = new PosteriorStore();
    for (const ms of [100, 200, 300]) s.updateLatency('k', ms);
    const snap = s.snapshot('k');
    expect(snap.latencyMs.mean).toBeCloseTo(200, 6);
    expect(snap.latencyMs.stdDev).toBeCloseTo(100, 6);
    expect(statsStdDev(snap.latencyMs)).toBeCloseTo(100, 6);
  });

  it('returns NaN latency/cost when unobserved (no invented prior)', () => {
    const s = new PosteriorStore();
    expect(Number.isNaN(s.sampleLatencyMs('none', new SeededRandom(1)))).toBe(true);
    expect(Number.isNaN(s.sampleCostUsd('none', new SeededRandom(1)))).toBe(true);
  });
});

describe('candidate eligibility (hard gates)', () => {
  it('rejects each hard constraint', () => {
    const cases: Array<[Partial<Candidate>, EligibilityContext, string]> = [
      [{ available: false }, baseCtx, 'unavailable'],
      [{ maxContextTokens: 10 }, baseCtx, 'context_too_small'],
      [{ supportsTools: false }, { ...baseCtx, requiresTools: true }, 'tools_unsupported'],
      [{ supportsStreaming: false }, { ...baseCtx, streaming: true }, 'streaming_unsupported'],
      [{}, { ...baseCtx, allowedProviders: ['other'] }, 'provider_not_allowed'],
      [{}, { ...baseCtx, riskClass: 'high', restrictedProviders: ['prov'] }, 'policy_restricted'],
      [{}, { ...baseCtx, remainingBudgetUsd: 1e-9 }, 'over_budget'],
      [{ costPer1kInputUsd: Number.NaN }, baseCtx, 'invalid_pricing'],
    ];
    for (const [over, c, reason] of cases) {
      const r = filterEligible([cand(over)], c);
      expect(r.eligible).toHaveLength(0);
      expect(r.rejected[0].reason).toBe(reason);
    }
  });

  it('property: no eligible candidate ever violates a gate', () => {
    const rng = new SeededRandom(99);
    for (let i = 0; i < 100; i++) {
      const c = cand({
        available: rng.next() > 0.3,
        maxContextTokens: rng.next() > 0.5 ? Math.floor(rng.uniform(0, 5000)) : undefined,
        supportsTools: rng.next() > 0.5,
        costPer1kInputUsd: rng.uniform(0, 1),
      });
      const ec: EligibilityContext = {
        estimatedInputTokens: Math.floor(rng.uniform(0, 2000)),
        riskClass: rng.next() > 0.5 ? 'high' : 'low',
        requiresTools: rng.next() > 0.5,
        remainingBudgetUsd: rng.next() > 0.5 ? rng.uniform(0, 1) : undefined,
      };
      const r = filterEligible([c], ec);
      for (const e of r.eligible) {
        expect(e.available).toBe(true);
        if (ec.requiresTools) expect(e.supportsTools).not.toBe(false);
        if (ec.remainingBudgetUsd != null) {
          expect(projectedCostUsd(e, ec.estimatedInputTokens, ec.estimatedInputTokens)).toBeLessThanOrEqual(ec.remainingBudgetUsd + 1e-12);
        }
        expect(Number.isFinite(e.costPer1kInputUsd)).toBe(true);
      }
    }
  });
});

describe('monte carlo engine', () => {
  const cs = [cand({ id: 'a', model: 'a' }), cand({ id: 'b', model: 'b', costPer1kInputUsd: 0.5 }), cand({ id: 'c', model: 'c', costPer1kInputUsd: 0.01 })];

  it('is deterministic for a fixed seed and changes with another seed', () => {
    const s = new PosteriorStore();
    const r1 = runMonteCarlo(cs, ctx, s, { seed: 5, samples: 64 });
    const r2 = runMonteCarlo(cs, ctx, s, { seed: 5, samples: 64 });
    expect(r1.candidates.map((c) => c.expectedUtility)).toEqual(r2.candidates.map((c) => c.expectedUtility));
    expect(r1.bestCandidateId).toBe(r2.bestCandidateId);
    const r3 = runMonteCarlo(cs, ctx, s, { seed: 6, samples: 64 });
    expect(r3.candidates.map((c) => c.expectedUtility)).not.toEqual(r1.candidates.map((c) => c.expectedUtility));
  });

  it('probBest is a probability distribution', () => {
    const s = new PosteriorStore();
    s.updateQuality(posteriorKey('a', dominantNiche(ctx.nicheWeights)), true);
    const r = runMonteCarlo(cs, ctx, s, { seed: 11, samples: 64 });
    const total = r.candidates.reduce((acc, c) => acc + c.probBest, 0);
    expect(total).toBeCloseTo(1, 9);
    for (const c of r.candidates) {
      expect(c.probBest).toBeGreaterThanOrEqual(0);
      expect(c.probBest).toBeLessThanOrEqual(1);
      expect(c.utilityP10).toBeLessThanOrEqual(c.utilityP90);
      expect(c.cvar10).toBeLessThanOrEqual(c.expectedUtility + 1e-12);
    }
  });

  it('handles zero and one candidate', () => {
    const s = new PosteriorStore();
    expect(runMonteCarlo([], ctx, s, { seed: 1 }).bestCandidateId).toBeNull();
    const one = runMonteCarlo([cand({ id: 'only' })], ctx, s, { seed: 1, samples: 8 });
    expect(one.bestCandidateId).toBe('only');
    expect(one.candidates[0].probBest).toBe(1);
  });

  it('rewards verified quality and never rewards cost alone', () => {
    const s = new PosteriorStore();
    const niche = dominantNiche(ctx.nicheWeights);
    for (let i = 0; i < 30; i++) s.updateQuality(posteriorKey('a', niche), true);
    const r = runMonteCarlo(cs, ctx, s, { seed: 3, samples: 128 });
    const byId = new Map(r.candidates.map((c) => [c.candidateId, c]));
    expect(byId.get('a')!.expectedTaskSuccess).toBeGreaterThan(byId.get('b')!.expectedTaskSuccess);
  });

  it('caps sample count', () => {
    const r = runMonteCarlo(cs, ctx, new PosteriorStore(), { samples: 100000 });
    expect(r.samples).toBe(256);
  });
});

describe('thompson selection', () => {
  const cs = [cand({ id: 'z' }), cand({ id: 'a' }), cand({ id: 'm' })];
  it('is reproducible for a fixed seed', () => {
    const s = new PosteriorStore();
    const a = selectThompson(cs, ctx, s, 77);
    const b = selectThompson(cs, ctx, s, 77);
    expect(a.candidate!.id).toBe(b.candidate!.id);
    expect(a.sampledUtilities).toEqual(b.sampledUtilities);
  });
  it('returns null with no candidates', () => {
    expect(selectThompson([], ctx, new PosteriorStore(), 1).candidate).toBeNull();
  });
  it('explores: a strong posterior is preferred but uncertainty keeps others possible', () => {
    const s = new PosteriorStore();
    const niche = dominantNiche(ctx.nicheWeights);
    for (let i = 0; i < 50; i++) s.updateQuality(posteriorKey('a', niche), true);
    const picks = new Set<string>();
    for (let seed = 0; seed < 50; seed++) picks.add(selectThompson(cs, ctx, s, seed).candidate!.id);
    expect(picks.has('a')).toBe(true);
  });
});

describe('value of information', () => {
  const base = { currentBestExpectedUtility: 0.5, lambdaCost: 0.25, costScaleUsd: 0.01 };
  it('is positive only when expected gain exceeds cost', () => {
    expect(estimateValueOfInformation({ ...base, expectedBestAfterAction: 0.6, actionCostUsd: 0.001 })).toBeGreaterThan(0);
    expect(estimateValueOfInformation({ ...base, expectedBestAfterAction: 0.51, actionCostUsd: 0.01 })).toBeLessThan(0);
  });
  it('never takes a non-positive action', () => {
    expect(shouldTakeAction({ ...base, expectedBestAfterAction: 0.5, actionCostUsd: 0.01 })).toBe(false);
  });
});

describe('budget controller', () => {
  it('enforces every cap', () => {
    let clock = 0;
    const b = new BudgetController({ maxCostUsd: 0.01, maxModelCalls: 2, maxToolCalls: 1, maxWallClockMs: 1000 }, () => clock);
    expect(b.exhausted()).toBeNull();
    b.recordModelCall(0.004);
    b.recordModelCall(0.004);
    expect(b.exhausted()).toBe('model-calls-exhausted');
    expect(b.canAffordModelCall(0.001)).toBe(false);
    clock = 2000;
    expect(b.exhausted()).toBe('deadline-exceeded');
  });
  it('reports cost exhaustion', () => {
    const b = new BudgetController({ maxCostUsd: 0.005 });
    b.recordModelCall(0.006);
    expect(b.exhausted()).toBe('budget-exhausted');
  });
  it('ignores non-finite cost', () => {
    const b = new BudgetController({ maxCostUsd: 1 });
    b.recordModelCall(Number.NaN);
    expect(b.snapshot.costUsdSpent).toBe(0);
  });
});

describe('stat helpers', () => {
  it('handle empty input', () => {
    expect(cvar([], 0.1)).toBe(0);
    expect(quantile([], 0.5)).toBe(0);
  });
  it('cvar is the mean of the worst tail', () => {
    expect(cvar([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 0.1)).toBe(0);
    expect(cvar([10, 1, 2, 3, 4, 5, 6, 7, 8, 9], 0.1)).toBeCloseTo(1, 9);
  });
});
