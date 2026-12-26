/**
 * V4 Phase 5 diagnostics tests.
 */

import { describe, expect, it } from 'vitest';
import {
  MEMORY_DIAGNOSTICS_SCHEMA_VERSION,
  diagnoseMemoryBenchmark,
  formatMemoryDiagnosticsReport,
} from '../src/benchmark/memoryDiagnostics';
import {
  createMemoryBenchmarkWorld,
  splitHoldout,
} from '../src/benchmark/memoryBenchmark';

describe('memory benchmark diagnostics', () => {
  const opts = {
    worldSeed: 7,
    candidateCount: 4,
    taskCount: 60,
    holdoutFraction: 0.4,
    repeats: 1,
    repeatSeedBase: 1000,
    splitSeed: 13,
  };

  it('is deterministic and preserves the locked holdout hash', () => {
    const a = diagnoseMemoryBenchmark(opts);
    const b = diagnoseMemoryBenchmark(opts);
    expect(a).toEqual(b);
    const world = createMemoryBenchmarkWorld({ seed: 7, candidateCount: 4, taskCount: 60 });
    expect(a.holdoutHash).toBe(splitHoldout(world, 0.4, 13).holdoutHash);
    expect(a.schemaVersion).toBe(MEMORY_DIAGNOSTICS_SCHEMA_VERSION);
    expect(a.synthetic).toBe(true);
  });

  it('reports every policy, family accounting and backoff reasons', () => {
    const d = diagnoseMemoryBenchmark(opts);
    expect(d.policySummary.map((p) => p.policy)).toEqual([
      'legacy',
      'global_baseline',
      'structured_memory',
      'hybrid_memory',
      'oracle',
    ]);
    for (const p of d.policySummary) {
      expect(p.expectedSuccessRate).toBeGreaterThanOrEqual(0);
      expect(p.expectedSuccessRate).toBeLessThanOrEqual(1);
      expect(p.realizedSuccessRate).toBeGreaterThanOrEqual(0);
      expect(p.realizedSuccessRate).toBeLessThanOrEqual(1);
    }
    expect(d.families.length).toBeGreaterThan(0);
    expect(d.families.reduce((n, f) => n + f.tasks, 0)).toBe(d.holdoutTasks);
    expect(d.backoffReasons.length).toBeGreaterThan(0);
    expect(d.backoffReasons.every((r) => r.candidates > 0)).toBe(true);
    expect(d.calibration).toHaveLength(4);
    expect(d.retrieval.meanSelected).toBeGreaterThanOrEqual(0);
    expect(d.retrieval.meanSameFamilyShare).not.toBeNull();
    expect(d.gap.backoffExpectedLossPerTask).toBeGreaterThanOrEqual(0);
    expect(d.gap.misselectionExpectedLossPerTask).toBeGreaterThanOrEqual(0);
    expect(d.conclusions.length).toBeGreaterThan(3);
    expect(d.examples.length).toBeGreaterThan(0);
    // No threshold/world tuning: config echoes the defaults.
    expect(d.config.worldSeed).toBe(7);
    expect(d.config.constraints).toEqual({});
  });

  it('formats a markdown report', () => {
    const md = formatMemoryDiagnosticsReport(diagnoseMemoryBenchmark(opts));
    expect(md).toMatch(/SYNTHETIC WORLD/);
    expect(md).toMatch(/Backoff exclusion reasons/);
    expect(md).toMatch(/Example holdout cases/);
  });
});
