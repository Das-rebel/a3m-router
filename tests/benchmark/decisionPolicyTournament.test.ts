/**
 * Decision-policy tournament (ADR-011 / ADR-012).
 */

import { describe, expect, it } from 'vitest';
import {
  DECISION_POLICY_TOURNAMENT_SCHEMA_VERSION,
  runDecisionPolicyTournament,
  type PolicyTournamentCandidate,
  type PolicyTournamentTask,
} from '../../src/benchmark/decisionPolicyTournament';
import {
  DecisionPolicyRegistry,
  createCheapestEligiblePolicy,
  createQueryNeighbourPolicy,
  createRandomEligiblePolicy,
  createStageControllerPolicy,
  type DecisionPolicy,
} from '../../src/routing/decisionPolicy';
import { makeSignature } from '../helpers/workloadFixtures';

const candidates: PolicyTournamentCandidate[] = [
  {
    candidateId: 'acme/a@1',
    provider: 'acme',
    model: 'a',
    modelVersion: '1',
    costPerMillionUsd: { input: 1, output: 2 },
  },
  {
    candidateId: 'acme/b@1',
    provider: 'acme',
    model: 'b',
    modelVersion: '1',
    costPerMillionUsd: { input: 0.1, output: 0.2 },
  },
];

/**
 * 60 tasks in two families. Family 0 ("code") favours model a; family 1
 * ("tool") favours model b. Costs: a = 0.02, b = 0.01 per task.
 */
function makeTasks(): PolicyTournamentTask[] {
  const tasks: PolicyTournamentTask[] = [];
  for (let i = 0; i < 60; i++) {
    const family: 0 | 1 = i < 30 ? 0 : 1;
    tasks.push({
      taskId: `t-${String(i).padStart(3, '0')}`,
      prompt: family === 0 ? `write code for task ${i}` : `use a tool for task ${i}`,
      taskSignature: makeSignature(family, i),
      outcomes: {
        'acme/a@1': family === 0 ? 1 : 0,
        'acme/b@1': family === 0 ? 0 : 1,
      },
      costs: {
        'acme/a@1': 0.02,
        'acme/b@1': 0.01,
      },
      stage: 'act',
    });
  }
  return tasks;
}

function legacySelector(task: PolicyTournamentTask): string {
  // legacy picks by prompt wording: family 0 -> a, family 1 -> b (perfect here)
  return task.prompt.includes('code') ? 'acme/a@1' : 'acme/b@1';
}

function policies(): DecisionPolicy[] {
  return [
    createQueryNeighbourPolicy({ k: 5, minSimilarity: 0.3, minWeight: 0.25 }),
    createCheapestEligiblePolicy(),
    createStageControllerPolicy(),
    createRandomEligiblePolicy(1337),
  ];
}

function baseInput() {
  return {
    tasks: makeTasks(),
    candidates,
    policies: policies(),
    holdoutFraction: 0.4,
    splitSeed: 13,
    bootstrapSamples: 500,
    constraints: { estimatedPromptTokens: 1000, estimatedCompletionTokens: 500 },
    legacySelector,
    generatedAt: '2026-12-31T00:00:00.000Z',
    nowMs: Date.parse('2026-12-31T00:00:00.000Z'),
  };
}

describe('runDecisionPolicyTournament', () => {
  it('produces a deterministic result with a locked holdout', () => {
    const a = runDecisionPolicyTournament(baseInput());
    const b = runDecisionPolicyTournament(baseInput());
    expect(a.schemaVersion).toBe(DECISION_POLICY_TOURNAMENT_SCHEMA_VERSION);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.holdoutTaskIds).toHaveLength(24);
    expect(a.trainingTaskIds).toHaveLength(36);
    expect(a.holdoutTaskIds.some((id) => a.trainingTaskIds.includes(id))).toBe(false);
    expect(a.candidates).toEqual(['acme/a@1', 'acme/b@1']);
  });

  it('evaluates every policy on the same holdout tasks and candidate pool', () => {
    const r = runDecisionPolicyTournament(baseInput());
    expect(r.byPolicy).toHaveLength(4);
    for (const p of r.byPolicy) {
      expect(p.trials).toBe(24);
      expect(p.observedTrials + p.unobservedTrials).toBe(24);
      for (const cid of Object.keys(p.selectionCounts)) {
        expect(r.candidates).toContain(cid);
      }
    }
  });

  it('selects the best fixed model using training data only', () => {
    const r = runDecisionPolicyTournament(baseInput());
    // both models succeed on half of training -> tie -> first id wins
    expect(r.bestFixedCandidateId).toBe('acme/a@1');
  });

  it('does not leak holdout outcomes into policy selections or best fixed model', () => {
    const base = runDecisionPolicyTournament(baseInput());
    const tasks = makeTasks();
    // Flip every holdout outcome: training data is unchanged.
    const holdout = new Set(base.holdoutTaskIds);
    for (const t of tasks) {
      if (holdout.has(t.taskId)) {
        t.outcomes = { 'acme/a@1': 0, 'acme/b@1': 0 };
      }
    }
    const flipped = runDecisionPolicyTournament({ ...baseInput(), tasks });
    expect(flipped.bestFixedCandidateId).toBe(base.bestFixedCandidateId);
    for (let i = 0; i < base.byPolicy.length; i++) {
      expect(flipped.byPolicy[i].selectionCounts).toEqual(base.byPolicy[i].selectionCounts);
    }
  });

  it('query_neighbour discriminates the two families and beats best fixed with a positive interval', () => {
    const r = runDecisionPolicyTournament(baseInput());
    const qn = r.byPolicy.find((p) => p.policy.id === 'query_neighbour')!;
    expect(qn.verifiedSuccessRate).toBe(1);
    expect(qn.distinctModels).toBe(2);
    expect(qn.liftVsBestFixed).not.toBeNull();
    expect(qn.liftVsBestFixed!.lift).toBeGreaterThan(0);
    expect(qn.liftVsBestFixed!.ciLo).toBeGreaterThan(0);
    expect(qn.liftVsBestFixed!.tasks).toBe(24);
    // cost includes every observed trajectory: 24 tasks, mix of a (0.02) and b (0.01)
    const nA = qn.selectionCounts['acme/a@1'];
    const nB = qn.selectionCounts['acme/b@1'];
    expect(qn.totalCostUsd).toBeCloseTo(0.02 * nA + 0.01 * nB, 10);
    expect(qn.liftVsLegacy).not.toBeNull();
  });

  it('cheapest_eligible picks the cheapest candidate and scores 0.5 here', () => {
    const r = runDecisionPolicyTournament(baseInput());
    const c = r.byPolicy.find((p) => p.policy.id === 'cheapest_eligible')!;
    expect(c.selectionCounts).toEqual({ 'acme/b@1': 24 });
    expect(c.verifiedSuccessRate).toBeCloseTo(0.5, 10);
    expect(c.effectiveNumberOfModels).toBeCloseTo(1, 10);
  });

  it('excludes unverified (null) outcomes from the denominator', () => {
    const tasks = makeTasks();
    // all family-1 outcomes become unverified
    for (const t of tasks) {
      if (t.prompt.includes('tool')) {
        t.outcomes = { 'acme/a@1': null, 'acme/b@1': null };
      }
    }
    const r = runDecisionPolicyTournament({ ...baseInput(), tasks });
    const cheapest = r.byPolicy.find((p) => p.policy.id === 'cheapest_eligible')!;
    // cheapest picks b; only family-0 tasks (where b failed) have observed outcomes
    expect(cheapest.observedTrials).toBeLessThan(24);
    expect(cheapest.verifiedFailures).toBe(cheapest.observedTrials);
    expect(cheapest.unobservedTrials).toBe(24 - cheapest.observedTrials);
  });

  it('reports missing cost as null, never zero', () => {
    const tasks = makeTasks();
    for (const t of tasks) t.costs = { 'acme/a@1': null, 'acme/b@1': null };
    const r = runDecisionPolicyTournament({ ...baseInput(), tasks });
    for (const p of r.byPolicy) {
      expect(p.totalCostUsd).toBeNull();
      expect(p.costPerVerifiedSuccessUsd).toBeNull();
    }
  });

  it('counts a throwing policy without breaking the others', () => {
    const throwing: DecisionPolicy = {
      id: 'throwing_policy',
      version: '1',
      shadowOnly: true,
      description: 'throws',
      configHash: '0'.repeat(64),
      decide() {
        throw new Error('boom');
      },
    };
    const r = runDecisionPolicyTournament({
      ...baseInput(),
      policies: [...policies(), throwing],
    });
    const tp = r.byPolicy.find((p) => p.policy.id === 'throwing_policy')!;
    expect(tp.errorTrials).toBe(24);
    expect(tp.undecidedTrials).toBe(24);
    expect(tp.observedTrials).toBe(0);
    // other policies still evaluated
    const qn = r.byPolicy.find((p) => p.policy.id === 'query_neighbour')!;
    expect(qn.verifiedSuccessRate).toBe(1);
  });

  it('rejects duplicate policy ids', () => {
    expect(() =>
      runDecisionPolicyTournament({
        ...baseInput(),
        policies: [createCheapestEligiblePolicy(), createCheapestEligiblePolicy()],
      })
    ).toThrow(/already registered/);
  });

  it('can be run without a legacy selector (liftVsLegacy is null)', () => {
    const r = runDecisionPolicyTournament({ ...baseInput(), legacySelector: undefined });
    for (const p of r.byPolicy) expect(p.liftVsLegacy).toBeNull();
  });

  it('marks shadowOnly policies in the result', () => {
    const r = runDecisionPolicyTournament(baseInput());
    for (const p of r.byPolicy) {
      expect(typeof p.policy.shadowOnly).toBe('boolean');
      expect(p.policy.configHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});
