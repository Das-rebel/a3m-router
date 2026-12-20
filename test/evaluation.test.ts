/**
 * Stage G (offline): evaluation contracts, seeded marginal contribution,
 * shadow recording and the synthetic policy benchmark.
 */

import { describe, expect, it } from 'vitest';
import {
  classifyTransport,
  classifyUsability,
  composeOutcome,
  taskOutcomeFromVerifier,
} from '../src/evaluation/outcomeEvaluator';
import { VerifierRegistry, type Verifier } from '../src/evaluation/verifierRegistry';
import { PairwiseLedger, validatePairwise, type PairwiseOutcome } from '../src/evaluation/pairwisePreference';
import { estimateMarginalContributions, fisherYates } from '../src/evaluation/marginalContribution';
import { SeededRandom } from '../src/decision/seededRandom';
import { buildShadowRecord, summarizeShadow } from '../src/decision/shadowRecorder';
import {
  BENCHMARK_POLICIES,
  makeSyntheticWorld,
  runSyntheticBenchmark,
} from '../src/benchmark/decisionBenchmark';

describe('outcome dimensions stay independent', () => {
  it('classifies transport separately from usability and task', () => {
    expect(classifyTransport(200)).toBe('success');
    expect(classifyTransport(429)).toBe('rate_limited');
    expect(classifyTransport(503)).toBe('provider_error');
    expect(classifyTransport(undefined, 'timeout')).toBe('timeout');
    expect(classifyTransport(undefined, 'abort')).toBe('cancelled');
    expect(classifyUsability('')).toBe('empty');
    expect(classifyUsability('  ok ')).toBe('usable');
    expect(classifyUsability('x', { hasToolCalls: true })).toBe('tool_call');
    expect(classifyUsability('x', { malformed: true })).toBe('malformed');
  });

  it('never turns a missing label into failure', () => {
    expect(taskOutcomeFromVerifier(undefined)).toBe('unverified');
    expect(taskOutcomeFromVerifier({ verified: true })).toBe('success');
    expect(taskOutcomeFromVerifier({ verified: false, score: 0.4 })).toBe('partial');
    expect(taskOutcomeFromVerifier({ verified: false, score: 0 })).toBe('failure');
  });

  it('forces task=unverified when transport failed', () => {
    expect(composeOutcome('timeout', 'empty', 'success')).toEqual({
      transport: 'timeout',
      responseUsability: 'empty',
      task: 'unverified',
    });
  });
});

describe('verifier registry', () => {
  const det: Verifier<string> = {
    id: 'unit-tests',
    version: '1',
    kind: 'deterministic',
    reliabilityPrior: 0.9,
    verify: (s) => ({ verified: s === 'pass', score: s === 'pass' ? 1 : 0, confidence: 0.95 }),
  };
  const model: Verifier<string> = {
    id: 'm1',
    version: '1',
    kind: 'model',
    reliabilityPrior: 0.5,
    verify: () => ({ verified: true, score: 1, confidence: 0.4 }),
  };

  it('prefers deterministic verifiers and excludes model verifiers by default', async () => {
    const reg = new VerifierRegistry();
    reg.register(det);
    reg.register(model);
    const r = await reg.runBest('fail');
    expect(r.verified).toBe(false);
    expect(r.verifierId).toBe('unit-tests');
  });

  it('can include a model verifier explicitly', async () => {
    const reg = new VerifierRegistry();
    reg.register(model);
    expect((await reg.runBest('x')).verified).toBe(false);
    expect((await reg.runBest('x', { allowModelVerifier: true })).verified).toBe(true);
  });

  it('tracks reliability from agreements', () => {
    const reg = new VerifierRegistry();
    reg.register(det);
    const before = reg.reliabilityOf('unit-tests');
    reg.observeAgreement('unit-tests', false);
    expect(reg.reliabilityOf('unit-tests')).toBeLessThan(before);
  });

  it('catches verifier exceptions instead of throwing', async () => {
    const reg = new VerifierRegistry();
    reg.register({ ...det, id: 'boom', verify: () => { throw new Error('kaput'); } });
    const r = await reg.run('boom', 'x');
    expect(r.verified).toBe(false);
    expect(r.error).toContain('kaput');
  });

  it('does not let a model be its own sole verifier', () => {
    const reg = new VerifierRegistry();
    reg.register(model);
    expect(reg.isIndependent('m1', 'm1')).toBe(false);
    expect(reg.isIndependent('unit-tests', 'm1')).toBe(true);
  });
});

describe('pairwise preferences', () => {
  const p = (over: Partial<PairwiseOutcome> = {}): PairwiseOutcome => ({
    taskContextId: 'ctx',
    candidateA: 'a',
    candidateB: 'b',
    preference: 'A',
    evaluatorId: 'human',
    evaluatorVersion: '1',
    confidence: 0.8,
    ...over,
  });

  it('is supplementary, idempotent and ignores unknown', () => {
    const l = new PairwiseLedger();
    expect(l.record(p())).toBe(true);
    expect(l.record(p())).toBe(false);
    expect(l.record(p({ preference: 'unknown' }))).toBe(false);
    expect(l.all()).toHaveLength(1);
  });

  it('validates and rejects malformed records', () => {
    expect(validatePairwise(p({ candidateA: 'a', candidateB: 'a' }))).toContain('candidateA equals candidateB');
    expect(() => new PairwiseLedger().record(p({ confidence: 2 }))).toThrow();
  });

  it('aggregates confidence-weighted wins with smoothing', () => {
    const l = new PairwiseLedger();
    l.record(p());
    l.record(p({ taskContextId: 'ctx2' }));
    l.record(p({ taskContextId: 'ctx3', preference: 'B' }));
    const agg = l.aggregate();
    const a = agg.get('a')!;
    expect(a.wins).toBe(2);
    expect(a.losses).toBe(1);
    expect(a.effective).toBeCloseTo(2.4, 9);
    expect(a.winRate).toBeGreaterThan(0.5);
  });
});

describe('marginal contribution', () => {
  it('Fisher–Yates is a seeded permutation', () => {
    const a = fisherYates([1, 2, 3, 4, 5], new SeededRandom(9));
    const b = fisherYates([1, 2, 3, 4, 5], new SeededRandom(9));
    expect(a).toEqual(b);
    expect([...a].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('recovers exact additive values', () => {
    const w: Record<string, number> = { a: 0.2, b: 0.5, c: 0.3 };
    const out = estimateMarginalContributions(['a', 'b', 'c'], {
      samples: 500,
      seed: 3,
      value: (s) => [...s].reduce((acc, k) => acc + w[k], 0),
    });
    for (const m of out) {
      expect(m.estimate).toBeCloseTo(w[m.player], 9);
      expect(m.ci95[0]).toBeLessThanOrEqual(m.estimate + 1e-12);
      expect(m.ci95[1]).toBeGreaterThanOrEqual(m.estimate - 1e-12);
      expect(m.samples).toBe(500);
    }
  });

  it('reports non-zero uncertainty when value is noisy', () => {
    const out = estimateMarginalContributions(['a', 'b'], {
      samples: 200,
      seed: 1,
      value: (s) => (s.has('a') ? 1 : 0) * (s.has('b') ? 0.5 : 1),
    });
    const a = out.find((m) => m.player === 'a')!;
    expect(a.ci95[1] - a.ci95[0]).toBeGreaterThan(0);
  });

  it('handles no players', () => {
    expect(estimateMarginalContributions([], { samples: 10, seed: 1, value: () => 0 })).toEqual([]);
  });
});

describe('shadow recording never selects', () => {
  it('records agreement without returning a choice', () => {
    const r = buildShadowRecord({
      requestId: 'r1',
      legacyCandidateId: 'a',
      shadowCandidateId: 'a',
      mode: 'shadow',
      policyVersion: 'mc-v1',
      samples: 32,
      seed: 5,
      legacyUtility: 0.4,
      shadowUtility: 0.5,
      nowMs: 0,
    });
    expect(r.agreement).toBe(true);
    expect(r.utilityDelta).toBeCloseTo(0.1, 12);
    // The record contains no "selected" field a request path could act on.
    expect('selectedCandidateId' in r).toBe(false);
  });

  it('summarizes mismatches', () => {
    const mk = (legacy: string, shadow: string) =>
      buildShadowRecord({ requestId: 'r', legacyCandidateId: legacy, shadowCandidateId: shadow, mode: 'shadow', policyVersion: 'v', samples: 8, seed: 1, nowMs: 0 });
    const s = summarizeShadow([mk('a', 'a'), mk('a', 'b'), mk('b', 'b')]);
    expect(s.total).toBe(3);
    expect(s.agreementRate).toBeCloseTo(2 / 3, 12);
    expect(s.byShadowCandidate).toEqual({ a: 1, b: 2 });
  });
});

describe('synthetic benchmark', () => {
  const world = makeSyntheticWorld(7, 6, 200);

  it('runs every policy deterministically and labels results synthetic', () => {
    for (const policy of BENCHMARK_POLICIES) {
      const a = runSyntheticBenchmark(world, policy, 11);
      const b = runSyntheticBenchmark(world, policy, 11);
      expect(a.synthetic).toBe(true);
      expect(a).toEqual(b);
      expect(a.tasks).toBe(200);
      expect(a.successRate).toBeGreaterThanOrEqual(0);
      expect(a.successRate).toBeLessThanOrEqual(1);
      expect(Number.isFinite(a.meanRegret)).toBe(true);
      expect(a.constraintViolations).toBe(0);
    }
  });

  it('oracle has zero regret by construction', () => {
    expect(runSyntheticBenchmark(world, 'oracle', 11).meanRegret).toBeCloseTo(0, 12);
  });

  it('a better policy is not worse than random on average across seeds', () => {
    const avg = (policy: 'random' | 'thompson' | 'mc_ecology' | 'oracle') =>
      [1, 2, 3, 4, 5].reduce((acc, s) => acc + runSyntheticBenchmark(world, policy, s).meanRegret, 0) / 5;
    expect(avg('oracle')).toBeLessThanOrEqual(avg('random'));
    expect(avg('mc_ecology')).toBeLessThanOrEqual(avg('random') + 1e-12);
  });

  it('cost policy spends no more than the random policy on the same seed', () => {
    expect(runSyntheticBenchmark(world, 'cost', 3).totalCostUsd).toBeLessThanOrEqual(
      runSyntheticBenchmark(world, 'random', 3).totalCostUsd
    );
  });
});
