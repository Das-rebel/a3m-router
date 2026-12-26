/**
 * V4 Phase 5: offline evaluation harness tests.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ROLLOUT_GATES,
  MEMORY_BENCHMARK_POLICIES,
  MEMORY_BENCHMARK_SCHEMA_VERSION,
  MEMORY_BENCHMARK_SUITE_SCHEMA_VERSION,
  createMemoryBenchmarkWorld,
  evaluateRolloutGates,
  expectedVerifiedSuccess,
  formatMemoryBenchmarkReport,
  latentOutcome,
  runMemoryBenchmark,
  runMemoryBenchmarkSuite,
  splitHoldout,
  taskCostUsd,
  type MemoryBenchmarkPolicy,
  type PolicyAggregate,
} from '../src/benchmark/memoryBenchmark';
import { isCandidateIdentity } from '../src/identity/candidateIdentity';
import { decisionEngineMode } from '../src/routing/shadowDecision';

describe('benchmark world and locked holdout', () => {
  it('creates a deterministic synthetic world with canonical identities', () => {
    const w1 = createMemoryBenchmarkWorld({ seed: 7, candidateCount: 4, taskCount: 40 });
    const w2 = createMemoryBenchmarkWorld({ seed: 7, candidateCount: 4, taskCount: 40 });
    expect(JSON.stringify(w1)).toBe(JSON.stringify(w2));
    expect(w1.schemaVersion).toBe(MEMORY_BENCHMARK_SCHEMA_VERSION);
    expect(w1.synthetic).toBe(true);
    expect(w1.candidates).toHaveLength(4);
    expect(w1.tasks).toHaveLength(40);
    for (const c of w1.candidates) {
      expect(isCandidateIdentity(c.candidateId)).toBe(true);
      expect(c.legacyKey).toBe(`${c.provider}/${c.model}`);
      expect(c.transportReliability).toBeGreaterThanOrEqual(0.92);
      expect(c.transportReliability).toBeLessThanOrEqual(0.99);
    }
    expect(createMemoryBenchmarkWorld({ seed: 8, candidateCount: 4, taskCount: 40 })).not.toEqual(w1);
  });

  it('splits a disjoint locked holdout and hashes its ids deterministically', () => {
    const world = createMemoryBenchmarkWorld({ seed: 7, candidateCount: 4, taskCount: 40 });
    const split = splitHoldout(world, 0.4, 13);
    expect(split.training.length + split.holdout.length).toBe(40);
    expect(split.holdout.length).toBe(16);
    expect(new Set(split.holdoutIds).size).toBe(split.holdoutIds.length);
    expect(split.holdoutHash).toBe(splitHoldout(world, 0.4, 13).holdoutHash);
    expect(split.holdoutHash).toMatch(/^[0-9a-f]{64}$/);
    expect(splitHoldout(world, 0.4, 14).holdoutHash).not.toBe(split.holdoutHash);

    const holdoutIds = new Set(split.holdout.map((t) => t.taskId));
    expect(split.training.every((t) => !holdoutIds.has(t.taskId))).toBe(true);
  });
});

describe('latent verified outcomes', () => {
  const world = createMemoryBenchmarkWorld({ seed: 7, candidateCount: 4, taskCount: 20 });
  const task = world.tasks[0];
  const cand = world.candidates[0];

  it('is deterministic per repeat seed', () => {
    expect(latentOutcome(task, cand, 1000, 'holdout')).toEqual(latentOutcome(task, cand, 1000, 'holdout'));
  });

  it('separates transport failure (no verification, no cost) from usability and verification', () => {
    // Force a transport failure by picking a candidate with reliability < 1 and
    // searching seeds until one fails.
    const unreliable = { ...cand, transportReliability: 0.0 };
    const failed = latentOutcome(task, unreliable, 1000, 'holdout');
    expect(failed.transportOutcome).not.toBe('success');
    expect(failed.verification).toBeUndefined();
    expect(failed.actualCostUsd).toBe(0);

    const unusable = latentOutcome(task, { ...cand, usabilityRate: 0.0 }, 1000, 'holdout');
    expect(unusable.transportOutcome).toBe('success');
    expect(unusable.responseUsability).toBe('empty');
    expect(unusable.verification).toBeUndefined();

    const usable = latentOutcome(task, cand, 1000, 'holdout');
    if (usable.responseUsability === 'usable') {
      expect(usable.verification).toBeDefined();
      expect(usable.verification!.verifierScore).toBeGreaterThanOrEqual(0);
      expect(usable.verification!.verifierScore).toBeLessThanOrEqual(1);
      expect(usable.verification!.verifierId).toBe('offline-verifier');
    }
  });

  it('expected verified success accounts for transport and usability, not just quality', () => {
    const good = { ...cand, baseQuality: 1, nicheQuality: {}, transportReliability: 1, usabilityRate: 1 };
    const flaky = { ...good, transportReliability: 0.5 };
    expect(expectedVerifiedSuccess(good, task)).toBeGreaterThan(expectedVerifiedSuccess(flaky, task));
    expect(taskCostUsd(good, task)).toBeGreaterThan(0);
  });
});

describe('policy comparison on the holdout', () => {
  it('evaluates all policies, never uses holdout for training, and records selection bias', () => {
    const world = createMemoryBenchmarkWorld({ seed: 7, candidateCount: 4, taskCount: 400 });
    const run = runMemoryBenchmark(world, {
      repeatSeed: 1000,
      explorationRate: 0.5,
      holdoutFraction: 0.4,
    });    expect(Object.keys(run.evaluations).sort()).toEqual([...MEMORY_BENCHMARK_POLICIES].sort());
    expect(run.evaluations.legacy.metrics.tasks).toBe(run.holdoutIds.length);
    expect(run.evaluations.hybrid_memory.metrics.tasks).toBe(run.holdoutIds.length);
    expect(run.holdoutHash).toMatch(/^[0-9a-f]{64}$/);

    const candidateIds = new Set(world.candidates.map((c) => c.candidateId));
    for (const policy of MEMORY_BENCHMARK_POLICIES) {
      const m = run.evaluations[policy].metrics;
      expect(m.synthetic).toBe(true);
      expect(m.policy).toBe(policy);
      expect(m.verifiedSuccessRate).toBeGreaterThanOrEqual(0);
      expect(m.verifiedSuccessRate).toBeLessThanOrEqual(1);
      expect(m.transportSuccessRate).toBeGreaterThanOrEqual(0);
      expect(m.transportSuccessRate).toBeLessThanOrEqual(1);
      expect(m.usabilityRate).toBeGreaterThanOrEqual(0);
      expect(m.usabilityRate).toBeLessThanOrEqual(1);
      expect(m.totalCostUsd).toBeGreaterThanOrEqual(0);
      // Selection bias is visible: every chosen candidate is from the world.
      for (const id of Object.keys(m.selectionCounts)) expect(candidateIds.has(id)).toBe(true);
    }

    // The legacy policy must only pick candidates from the benchmark world
    // (real routeQuery constrained to the registered candidate pool).
    for (const c of run.evaluations.legacy.choices) {
      expect(c.candidateId == null || candidateIds.has(c.candidateId)).toBe(true);
    }

    // A memory policy with training exploration should not back off on every
    // holdout task.
    expect(run.evaluations.hybrid_memory.metrics.backoffCount).toBeLessThan(
      run.evaluations.hybrid_memory.metrics.tasks
    );
  }, 30000);

  it('repeated runs are deterministic for the same repeat seed and lock the same holdout', () => {
    const world = createMemoryBenchmarkWorld({ seed: 7, candidateCount: 4, taskCount: 60 });
    const a = runMemoryBenchmark(world, { repeatSeed: 1000 });
    const b = runMemoryBenchmark(world, { repeatSeed: 1000 });
    expect(a).toEqual(b);
    expect(a.holdoutHash).toBe(b.holdoutHash);
    expect(a.holdoutIds).toEqual(b.holdoutIds);
    // A different repeat seed resamples outcomes but keeps the SAME locked holdout.
    const c = runMemoryBenchmark(world, { repeatSeed: 1001 });
    expect(c.holdoutHash).toBe(a.holdoutHash);
    expect(c.holdoutIds).toEqual(a.holdoutIds);
  });
});

describe('suite aggregation and rollout gates', () => {
  it('aggregates repeats with 95% CIs and a stable holdout hash', () => {
    const suite = runMemoryBenchmarkSuite({
      worldSeed: 7,
      candidateCount: 4,
      taskCount: 100,
      holdoutFraction: 0.4,
      repeats: 2,
      repeatSeedBase: 1000,
    });
    expect(suite.schemaVersion).toBe(MEMORY_BENCHMARK_SUITE_SCHEMA_VERSION);
    expect(suite.synthetic).toBe(true);
    expect(suite.holdoutIds).toHaveLength(40);
    expect(suite.policies.map((p) => p.policy)).toEqual([...MEMORY_BENCHMARK_POLICIES]);
    for (const p of suite.policies) {
      expect(p.runs).toBe(2);
      if (p.verifiedSuccessRate.mean != null) {
        expect(p.verifiedSuccessRate.ci95[0]!).toBeLessThanOrEqual(p.verifiedSuccessRate.mean);
        expect(p.verifiedSuccessRate.ci95[1]!).toBeGreaterThanOrEqual(p.verifiedSuccessRate.mean);
      }
    }
    expect(suite.gates.activationAllowed).toBe(false);
    expect(suite.gates.rollbackPlan).toMatch(/A3M_DECISION_ENGINE=legacy/);

    // Same config -> identical result.
    const again = runMemoryBenchmarkSuite({
      worldSeed: 7,
      candidateCount: 4,
      taskCount: 100,
      holdoutFraction: 0.4,
      repeats: 2,
      repeatSeedBase: 1000,
    });
    expect(again).toEqual(suite);
  }, 30000);

  function aggregate(policy: MemoryBenchmarkPolicy, success: number, cost: number): PolicyAggregate {
    const ci = (v: number) => ({ mean: v, ci95: [v, v] as [number, number], min: v, max: v });
    return {
      policy,
      runs: 3,
      verifiedSuccessRate: ci(success),
      meanVerifiedScore: ci(success),
      transportSuccessRate: ci(0.95),
      usabilityRate: ci(0.95),
      meanCostUsd: ci(0.01),
      costPerVerifiedSuccessUsd: ci(cost),
      backoffCountMean: 0,
      selectionCounts: {},
    };
  }

  it('passes the gate only when every explicit threshold is met', () => {
    const byPolicy = {
      legacy: aggregate('legacy', 0.5, 0.02),
      global_baseline: aggregate('global_baseline', 0.6, 0.02),
      structured_memory: aggregate('structured_memory', 0.68, 0.018),
      hybrid_memory: aggregate('hybrid_memory', 0.7, 0.018),
      oracle: aggregate('oracle', 0.85, 0.015),
    } as Record<MemoryBenchmarkPolicy, PolicyAggregate>;
    const holdoutIds = Array.from({ length: 30 }, (_, i) => `task-${i}`);

    const pass = evaluateRolloutGates({ holdoutIds, byPolicy });
    expect(pass.verdict).toBe('pass');
    expect(pass.passed).toBe(true);
    expect(pass.canaryAllowed).toBe(true);
    // Offline gates never directly activate production routing.
    expect(pass.activationAllowed).toBe(false);
    expect(pass.criteria.every((c) => c.passed)).toBe(true);

    const fail = evaluateRolloutGates({
      holdoutIds,
      byPolicy: { ...byPolicy, hybrid_memory: aggregate('hybrid_memory', 0.52, 0.03) },
    });
    expect(fail.verdict).toBe('fail');
    expect(fail.canaryAllowed).toBe(false);
    expect(fail.criteria.find((c) => c.name === 'lift_over_legacy')!.passed).toBe(false);

    const insufficient = evaluateRolloutGates({ holdoutIds: ['t1', 't2'], byPolicy });
    expect(insufficient.verdict).toBe('insufficient_evidence');
    expect(insufficient.passed).toBe(false);
    expect(insufficient.canaryAllowed).toBe(false);
  });

  it('uses documented defaults and formats an honest report', () => {
    expect(DEFAULT_ROLLOUT_GATES.minHoldoutTasks).toBe(20);
    const suite = runMemoryBenchmarkSuite({
      worldSeed: 7,
      candidateCount: 3,
      taskCount: 30,
      holdoutFraction: 0.4,
      repeats: 2,
    });
    const report = formatMemoryBenchmarkReport(suite);
    expect(report).toMatch(/SYNTHETIC WORLD/);
    expect(report).toMatch(/Gate verdict: (pass|fail|insufficient_evidence)/);
    expect(report).toMatch(/Rollback: Set A3M_DECISION_ENGINE=legacy/);
  });

  it('production decision engine still defaults to legacy', () => {
    expect(decisionEngineMode({} as NodeJS.ProcessEnv)).toBe('legacy');
  });
});
