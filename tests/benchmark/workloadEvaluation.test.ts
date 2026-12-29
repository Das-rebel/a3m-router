/**
 * Verified workload evaluation harness (V4 PR 3).
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKLOAD_PREREGISTRATION,
  WORKLOAD_BOOTSTRAP_SEED,
  WORKLOAD_BOOTSTRAP_SAMPLES,
  WORKLOAD_EVALUATION_SCHEMA_VERSION,
  WORKLOAD_EVAL_POLICIES,
  estimateWorkloadCost,
  evaluateWorkload,
  evaluateWorkloadGates,
  type WorkloadCandidateOutcome,
  type WorkloadPreregistration,
  type WorkloadTaskSpec,
} from '../../src/benchmark/workloadEvaluation';
import type { TaskSignature } from '../../src/learning/taskSignature';

function signature(family: 0 | 1, i: number): TaskSignature {
  return {
    schemaVersion: 'task-signature-v1',
    featureSchemaVersion: 'task-signature-v1',
    intent: family === 0 ? 'code' : 'tool_use',
    language: 'en',
    taskNiche: { [family === 0 ? 'coding' : 'structured_tool']: 1 },
    complexity: family === 0 ? 0.3 : 0.7,
    reasoningDepth: 0.5,
    riskClass: family === 0 ? 'low' : 'high',
    contextSizeTokens: family === 0 ? 800 : 4000,
    modality: 'text',
    outputContract: family === 0 ? 'code' : 'tool_call_or_text',
    toolsRequired: family === 0 ? ['build', 'test'] : ['db.query'],
    executionMode: family === 0 ? 'non_stream' : 'stream',
    taskFingerprint: String(family).repeat(63) + String(i % 10),
    promptChars: 200,
  };
}

function makeWorkload(opts: {
  perFamily?: number;
  coderCodingOutcome?: 'success' | 'failure' | 'unverified' | null;
  toolerToolOutcome?: 'success' | 'failure' | 'unverified' | null;
} = {}) {
  const perFamily = opts.perFamily ?? 30;
  const tasks: WorkloadTaskSpec[] = [];
  const outcomes: WorkloadCandidateOutcome[] = [];
  const total = perFamily * 2;
  for (let i = 0; i < total; i++) {
    const family: 0 | 1 = i < perFamily ? 0 : 1;
    const taskId = `t-${String(i).padStart(3, '0')}`;
    tasks.push({
      taskId,
      contractId:
        family === 0 ? 'workload/coding/build-and-tests' : 'workload/structured_tool/schema-and-postconditions',
      taskSignature: signature(family, i),
    });
    const codingResult = family === 0 ? 'success' : 'failure';
    const toolResult = family === 0 ? 'failure' : 'success';
    outcomes.push({
      taskId,
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      taskOutcome:
        family === 0 && opts.coderCodingOutcome !== undefined
          ? opts.coderCodingOutcome
          : codingResult,
      costUsd: 0.02,
    });
    outcomes.push({
      taskId,
      provider: 'acme',
      model: 'tooler',
      modelVersion: '1',
      taskOutcome:
        family === 1 && opts.toolerToolOutcome !== undefined
          ? opts.toolerToolOutcome
          : toolResult,
      costUsd: 0.01,
    });
  }
  return { tasks, outcomes };
}

const PREREG_16: WorkloadPreregistration = {
  primarySuccessMetric: 'lift_over_best_fixed_model',
  minPrimaryLift: 0,
  minPrimaryLiftLowerBound: 0,
  maxCostRatioVsBestFixedModel: 1.25,
  minHoldoutTasks: 20,
  registeredAt: '2026-12-29T00:00:00.000Z',
  registeredBy: 'test',
};

describe('workload evaluation harness', () => {
  it('declares its schema and policies', () => {
    expect(WORKLOAD_EVALUATION_SCHEMA_VERSION).toBe('workload-evaluation-v1');
    expect(WORKLOAD_EVAL_POLICIES).toEqual([
      'legacy_a3m',
      'best_fixed_model',
      'memory_challenger',
      'memory_plus_fallback',
      'oracle',
    ]);
    expect(WORKLOAD_BOOTSTRAP_SEED).toBe(1337);
    expect(WORKLOAD_BOOTSTRAP_SAMPLES).toBe(2000);
  });

  it('splits a locked holdout deterministically and disjointly', async () => {
    const { tasks, outcomes } = makeWorkload();
    const a = await evaluateWorkload({ tasks, outcomes, splitSeed: 13 });
    const b = await evaluateWorkload({ tasks, outcomes, splitSeed: 13 });
    expect(a.holdoutIds).toEqual(b.holdoutIds);
    expect(a.trainingIds).toEqual(b.trainingIds);
    expect(a.holdoutIds).toHaveLength(24);
    expect(a.trainingIds).toHaveLength(36);
    expect(new Set(a.holdoutIds).size).toBe(24);
    expect(a.holdoutIds.some((id) => a.trainingIds.includes(id))).toBe(false);
    const c = await evaluateWorkload({ tasks, outcomes, splitSeed: 42 });
    expect(c.holdoutIds).not.toEqual(a.holdoutIds);
  });

  it('gives the memory challenger a task-discriminative win over the best fixed model', async () => {
    const { tasks, outcomes } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      outcomes,
      splitSeed: 13,
      preregistration: PREREG_16,
    });
    const best = res.byPolicy.best_fixed_model;
    const mem = res.byPolicy.memory_challenger;
    // best fixed model picks one candidate for everything -> about half right
    expect(Object.keys(best.selectionCounts)).toHaveLength(1);
    expect(best.verifiedSuccessRate).toBeLessThan(0.6);
    // memory picks the right candidate for each family
    expect(Object.keys(mem.selectionCounts)).toHaveLength(2);
    expect(mem.verifiedSuccessRate).toBe(1);
    expect(mem.liftVsBestFixedModel?.lift).toBeGreaterThan(0.3);
    expect(mem.liftVsBestFixedModel?.ciLo).toBeGreaterThan(0);
    // the challenger decided the whole holdout itself
    expect(mem.selectionCoverage).toBe(1);
    expect(mem.fallbackTrials).toBe(0);
  });

  it('reports memory_plus_fallback as the full-workload policy', async () => {
    const { tasks, outcomes } = makeWorkload();
    const res = await evaluateWorkload({ tasks, outcomes, splitSeed: 13 });
    const mem = res.byPolicy.memory_challenger;
    const full = res.byPolicy.memory_plus_fallback;
    expect(full.trials).toBe(res.holdoutIds.length);
    expect(full.verifiedSuccessRate).toBe(mem.verifiedSuccessRate);
    expect(full.observedTrials + full.unobservedTrials).toBe(full.trials);
  });

  it('excludes unverified outcomes from the verified-success denominator', async () => {
    // The coder's coding outcomes are unverified, so the coder has no
    // successes AND no failures. The best fixed model becomes the tooler, whose
    // failures on coding tasks are real and are counted; the unverified coder
    // outcomes are excluded rather than counted as failures.
    const { tasks, outcomes } = makeWorkload({ coderCodingOutcome: 'unverified' });
    const res = await evaluateWorkload({ tasks, outcomes, splitSeed: 13 });
    const best = res.byPolicy.best_fixed_model;
    expect(Object.keys(best.selectionCounts)).toEqual(['acme/tooler@1']);
    expect(best.verifiedSuccesses).toBe(12); // the structured_tool holdout tasks
    expect(best.verifiedFailures).toBe(12); // the coding holdout tasks, where the tooler really failed
    expect(best.observedTrials).toBe(24);
    // The memory challenger backed off on the coding tasks (no verified evidence
    // there) and only decided the structured_tool tasks: the 12 unverified
    // outcomes are unobserved, never failures.
    const mem = res.byPolicy.memory_challenger;
    expect(mem.verifiedFailures).toBe(0);
    expect(mem.unobservedTrials).toBe(12);
    expect(mem.observedTrials).toBe(12);
  });

  it('never counts a transport failure as a task failure', async () => {
    // unverified/null outcomes produce no failure count
    const { tasks, outcomes } = makeWorkload({ toolerToolOutcome: null });
    const res = await evaluateWorkload({ tasks, outcomes, splitSeed: 13 });
    const mem = res.byPolicy.memory_challenger;
    expect(mem.verifiedFailures).toBe(0);
    expect(mem.unobservedTrials).toBeGreaterThan(0);
  });

  it('reports legacy_a3m unavailable when no legacy selector is supplied', async () => {
    const { tasks, outcomes } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      outcomes,
      splitSeed: 13,
      preregistration: PREREG_16,
    });
    expect(res.byPolicy.legacy_a3m.available).toBe(false);
    const criterion = res.gates.criteria.find((c) => c.name === 'lift_vs_legacy_a3m');
    expect(criterion?.available).toBe(false);
    // Even a passing comparison cannot permit a canary without the production comparator.
    expect(res.gates.passed).toBe(true);
    expect(res.gates.canaryAllowed).toBe(false);
    expect(res.gates.activationAllowed).toBe(false);
  });

  it('evaluates the legacy selector when supplied and permits a canary only when it also wins', async () => {
    const { tasks, outcomes } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      outcomes,
      splitSeed: 13,
      preregistration: PREREG_16,
      // legacy always picks the tooler, which is wrong for coding tasks
      legacySelector: () => 'acme/tooler@1',
    });
    expect(res.byPolicy.legacy_a3m.available).toBe(true);
    const full = res.byPolicy.memory_plus_fallback;
    expect(full.liftVsLegacyA3m).not.toBeNull();
    expect(full.liftVsLegacyA3m!.lift).toBeGreaterThan(0);
    const criterion = res.gates.criteria.find((c) => c.name === 'lift_vs_legacy_a3m');
    expect(criterion?.available).toBe(true);
    expect(res.gates.canaryAllowed).toBe(true);
    expect(res.gates.activationAllowed).toBe(false);
  });

  it('reads thresholds from the preregistration, not from the result', async () => {
    const { tasks, outcomes } = makeWorkload();
    const strict: WorkloadPreregistration = {
      ...PREREG_16,
      minPrimaryLift: 0.9,
    };
    const res = await evaluateWorkload({
      tasks,
      outcomes,
      splitSeed: 13,
      preregistration: strict,
    });
    const primary = res.gates.criteria.find((c) =>
      c.name.startsWith('primary_success:')
    );
    expect(primary?.threshold).toBe(0.9);
    expect(primary?.passed).toBe(false);
    expect(res.gates.verdict).toBe('fail');
  });

  it('returns insufficient_evidence when the holdout is smaller than preregistered', async () => {
    const { tasks, outcomes } = makeWorkload({ perFamily: 8 }); // 16 tasks, holdout 7
    const res = await evaluateWorkload({ tasks, outcomes, splitSeed: 13 });
    expect(res.holdoutIds.length).toBeLessThan(DEFAULT_WORKLOAD_PREREGISTRATION.minHoldoutTasks);
    expect(res.gates.verdict).toBe('insufficient_evidence');
    expect(res.gates.passed).toBe(false);
    expect(res.gates.activationAllowed).toBe(false);
  });

  it('is deterministic for a given seed', async () => {
    const { tasks, outcomes } = makeWorkload();
    const a = await evaluateWorkload({ tasks, outcomes, splitSeed: 13 });
    const b = await evaluateWorkload({ tasks, outcomes, splitSeed: 13 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('restricts the candidate pool to the requested candidates', async () => {
    const { tasks, outcomes } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      outcomes,
      candidates: ['acme/coder@1'],
      splitSeed: 13,
    });
    expect(res.candidates).toEqual(['acme/coder@1']);
  });

  it('estimates workload cost before any inference is run', () => {
    expect(estimateWorkloadCost(100, 3, 0.002)).toBeCloseTo(0.6, 10);
    expect(estimateWorkloadCost(100, 3, null)).toBeNull();
    expect(estimateWorkloadCost(0, 3, 0.002)).toBe(0);
  });

  it('always forbids direct activation', () => {
    const base = {
      holdoutIds: Array.from({ length: 30 }, (_, i) => `t-${i}`),
      byPolicy: {
        legacy_a3m: { selectionCoverage: 1, observedTrials: 30 },
        best_fixed_model: { costPerVerifiedSuccessUsd: 0.02, liftVsBestFixedModel: null },
        memory_challenger: { selectionCoverage: 1, verifiedSuccessRate: 1 },
        memory_plus_fallback: {
          liftVsBestFixedModel: { lift: 0.2, ciLo: 0.1, ciHi: 0.3 },
          liftVsLegacyA3m: { lift: 0.2, ciLo: 0.1, ciHi: 0.3 },
          costPerVerifiedSuccessUsd: 0.01,
        },
      },
      legacyAvailable: true,
      preregistration: PREREG_16,
    };
    const result = evaluateWorkloadGates(base as never);
    expect(result.activationAllowed).toBe(false);
  });
});
