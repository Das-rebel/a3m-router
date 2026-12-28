/**
 * Tests for the all-candidate model tournament harness (PWE-1 deliverables 5-6).
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOURNAMENT_GATES,
  TOURNAMENT_PLAN_SCHEMA_VERSION,
  TOURNAMENT_POLICIES,
  TOURNAMENT_RESULT_SCHEMA_VERSION,
  evaluateTournamentGates,
  formatTournamentReport,
  observationOutcome,
  planModelTournament,
  runModelTournament,
  splitTournamentHoldout,
  type ModelTournamentResult,
  type TournamentCandidate,
  type TournamentExecutor,
  type TournamentPolicyName,
  type TournamentTask,
} from '../src/benchmark/modelTournament';
import type { TaskSignature } from '../src/learning/taskSignature';
import { candidateIdentity, parseCandidateIdentity } from '../src/identity/candidateIdentity';
import { createHash } from 'node:crypto';

const A = candidateIdentity('alpha', 'model-a', '1');
const B = candidateIdentity('beta', 'model-b', '1');
const C = candidateIdentity('gamma', 'model-c', '1');

function cand(
  id: string,
  costIn: number,
  costOut: number,
  over: Partial<TournamentCandidate> = {}
): TournamentCandidate {
  const p = parseCandidateIdentity(id)!;
  return {
    candidateId: id,
    provider: p.provider,
    model: p.model,
    modelVersion: p.modelVersion,
    available: true,
    supportsTools: true,
    supportsMultimodal: false,
    costPer1kInputUsd: costIn,
    costPer1kOutputUsd: costOut,
    ...over,
  };
}

const CANDIDATES: TournamentCandidate[] = [
  cand(A, 0.01, 0.03), // alpha: strong on family 0
  cand(B, 0.02, 0.06), // beta: strong on families 1 and 3
  cand(C, 0.005, 0.015), // gamma: strong (and cheap) on family 2
];

interface FamilySpec {
  intent: TaskSignature['intent'];
  language: TaskSignature['language'];
  niche: string;
  contract: string;
  mode: 'stream' | 'non_stream';
  risk: TaskSignature['riskClass'];
  toolPrefix: string;
}

const FAMILIES: FamilySpec[] = [
  { intent: 'code', language: 'en', niche: 'coding', contract: 'text', mode: 'non_stream', risk: 'low', toolPrefix: 'coding-tool' },
  { intent: 'explain', language: 'hi', niche: 'reasoning', contract: 'tool_call_or_text', mode: 'non_stream', risk: 'medium', toolPrefix: 'reasoning-tool' },
  { intent: 'summarize', language: 'zh', niche: 'retrieval', contract: 'text', mode: 'stream', risk: 'high', toolPrefix: 'retrieval-tool' },
  { intent: 'creative', language: 'ar', niche: 'creative', contract: 'tool_call_or_text', mode: 'stream', risk: 'medium', toolPrefix: 'creative-tool' },
];

const IDEAL: Record<number, string> = { 0: A, 1: B, 2: C, 3: B };

function taskFamilyIndex(taskId: string): number {
  const n = Number(taskId.replace('task-', ''));
  return n % 4;
}

function buildTasks(count = 64): TournamentTask[] {
  const tasks: TournamentTask[] = [];
  for (let i = 0; i < count; i++) {
    const f = i % 4;
    const variant = Math.floor(i / 4) % 8;
    const fam = FAMILIES[f];
    const signature: TaskSignature = {
      schemaVersion: 'task-signature-v1',
      featureSchemaVersion: 'task-signature-v1',
      intent: fam.intent,
      language: fam.language,
      taskNiche: { [fam.niche]: 1 },
      complexity: 0.2 + f * 0.2,
      reasoningDepth: 0.3 + f * 0.1,
      riskClass: fam.risk,
      contextSizeTokens: 200 + variant * 150,
      modality: 'text',
      outputContract: fam.contract,
      toolsRequired: [`${fam.toolPrefix}-${variant}`],
      executionMode: fam.mode,
      taskFingerprint: createHash('sha256').update(`task-${i}`).digest('hex'),
      promptChars: 100,
    };
    tasks.push({
      taskId: `task-${String(i).padStart(3, '0')}`,
      workflowId: `wf-${f}-${variant}`,
      repoCommit: i % 2 === 0 ? 'a'.repeat(40) : null,
      taskSignature: signature,
      acceptanceKinds: i % 2 === 0 ? ['tests'] : [],
      historicalCandidateId: IDEAL[f],
      timestamp: `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    });
  }
  return tasks;
}

function uniform(...parts: Array<string | number>): number {
  const h = createHash('sha256').update(parts.join('|')).digest();
  return h.readUInt32BE(0) / 0xffffffff;
}

/** Latent quality per family (0..3) and candidate. */
const QUALITY_P: Record<number, Record<string, number>> = {
  0: { [A]: 0.95, [B]: 0.2, [C]: 0.2 },
  1: { [A]: 0.2, [B]: 0.95, [C]: 0.2 },
  2: { [A]: 0.2, [B]: 0.2, [C]: 0.95 },
  3: { [A]: 0.25, [B]: 0.95, [C]: 0.5 },
};

const mockExecutor: TournamentExecutor = (task, candidate, repeat) => {
  const u = uniform(task.taskId, candidate.candidateId, repeat);
  const family = taskFamilyIndex(task.taskId);
  const p = QUALITY_P[family][candidate.candidateId] ?? 0.3;
  const success = u < p;
  const inputTokens = Math.max(1, task.taskSignature.contextSizeTokens || 1);
  const cost =
    (inputTokens / 1000) * (candidate.costPer1kInputUsd ?? 0) +
    (256 / 1000) * (candidate.costPer1kOutputUsd ?? 0);
  return {
    taskId: task.taskId,
    candidateId: candidate.candidateId,
    repeat,
    transportOutcome: 'success',
    responseUsability: 'usable',
    latencyMs: 100,
    actualCostUsd: cost,
    verification: {
      outcome: success ? 'success' : 'failure',
      verifierId: 'mock-verifier',
      verifierVersion: '1',
      verifierKind: 'deterministic',
      verifierScore: success ? 1 : 0,
      verifierReliability: 1,
      evidenceStatus: 'independently_verified',
      evidenceProvenance: 'mock://tournament',
    },
  };
};

describe('tournament plan', () => {
  it('computes matrix size, locked holdout hash, manifest and estimated cost without executing', () => {
    const tasks = buildTasks(64);
    const plan = planModelTournament({ tasks, candidates: CANDIDATES, repeats: 2 });
    expect(plan.schemaVersion).toBe(TOURNAMENT_PLAN_SCHEMA_VERSION);
    expect(plan.execution).toBe('not_executed');
    expect(plan.tasks).toBe(64);
    expect(plan.candidates).toBe(3);
    expect(plan.repeats).toBe(2);
    expect(plan.totalRuns).toBe(384);
    expect(plan.trainingTasks).toBe(38);
    expect(plan.holdoutTasks).toBe(26);
    expect(plan.tasksWithRepoCommit).toBe(32);
    expect(plan.tasksWithAcceptanceSignal).toBe(32);
    expect(plan.candidateManifest).toHaveLength(3);
    expect(plan.estimatedCostUsd).toBeGreaterThan(0);

    const split = splitTournamentHoldout(tasks, 0.4, 13);
    expect(plan.holdoutHash).toBe(split.holdoutHash);
    expect(plan.holdoutIds).toEqual(split.holdoutIds);
  });

  it('reports unknown pricing instead of guessing', () => {
    const tasks = buildTasks(10);
    const noPrice = { ...CANDIDATES[0], costPer1kInputUsd: undefined, costPer1kOutputUsd: undefined };
    const plan = planModelTournament({ tasks, candidates: [noPrice, CANDIDATES[1]], repeats: 1 });
    expect(plan.estimatedCostUsd).toBeNull();
    expect(plan.estimatedCostNote).toMatch(/pricing unknown for 1 candidate/);
    expect(plan.estimatedCostNote).toContain(A);
  });

  it('excludes unavailable candidates from the execution pool but lists them in the manifest', () => {
    const tasks = buildTasks(4);
    const plan = planModelTournament({
      tasks,
      candidates: [CANDIDATES[0], { ...CANDIDATES[1], available: false }],
      repeats: 1,
    });
    expect(plan.candidates).toBe(1);
    expect(plan.totalRuns).toBe(4);
    expect(plan.candidateManifest).toHaveLength(2);
  });
});

describe('outcome semantics', () => {
  it('never treats unverified transport success as success or failure', () => {
    expect(
      observationOutcome({
        taskId: 't',
        candidateId: A,
        repeat: 0,
        transportOutcome: 'success',
        responseUsability: 'usable',
      })
    ).toEqual({ success: null, cost: 0 });

    expect(
      observationOutcome({
        taskId: 't',
        candidateId: A,
        repeat: 0,
        transportOutcome: 'success',
        responseUsability: 'usable',
        actualCostUsd: 0.1,
        verification: { outcome: 'unverified', verifierId: 'v' },
      })
    ).toEqual({ success: null, cost: 0.1 });

    expect(
      observationOutcome({
        taskId: 't',
        candidateId: A,
        repeat: 0,
        transportOutcome: 'success',
        verification: { outcome: 'success', verifierId: 'v' },
      })
    ).toEqual({ success: true, cost: 0 });

    expect(
      observationOutcome({
        taskId: 't',
        candidateId: A,
        repeat: 0,
        transportOutcome: 'success',
        verification: { outcome: 'failure', verifierId: 'v' },
      })
    ).toEqual({ success: false, cost: 0 });

    expect(
      observationOutcome({
        taskId: 't',
        candidateId: A,
        repeat: 0,
        transportOutcome: 'timeout',
      })
    ).toEqual({ success: false, cost: 0 });
  });
});

describe('all-candidate tournament execution', () => {
  it('executes the full matrix, builds memory from training only and compares policies', async () => {
    const tasks = buildTasks(64);
    const result = await runModelTournament({
      tasks,
      candidates: CANDIDATES,
      repeats: 2,
      executor: mockExecutor,
      legacySelector: () => A, // weak legacy baseline: always picks A
      nowMs: Date.parse('2026-12-21T12:00:00.000Z'),
      nowIso: '2026-12-21T12:00:00.000Z',
    });

    expect(result.schemaVersion).toBe(TOURNAMENT_RESULT_SCHEMA_VERSION);
    expect(result.observations.totalRuns).toBe(64 * 3 * 2);
    expect(result.observations.executorErrors).toBe(0);
    expect(result.config.trainingTasks).toBe(38);
    expect(result.config.holdoutTasks).toBe(26);
    expect(result.policies.map((p) => p.policy)).toEqual([...TOURNAMENT_POLICIES]);
    expect(result.candidateManifest).toHaveLength(3);

    for (const p of result.policies) {
      expect(p.trials).toBe(52); // 26 holdout tasks * 2 repeats
      expect(p.observedTrials + p.unobservedTrials).toBe(p.trials);
    }

    expect(result.byPolicy.historical_model.available).toBe(true);
    expect(result.byPolicy.legacy_a3m.available).toBe(true);
    expect(result.byPolicy.global_baseline.available).toBe(true);
    expect(result.byPolicy.hybrid_memory.available).toBe(true);

    // Legacy always picks A (bad on explain/reason tasks); memory learns which
    // candidate is better per task; historical is per-task A/B; oracle is an
    // upper bound reference.
    expect(result.byPolicy.hybrid_memory.verifiedSuccessRate!).toBeGreaterThan(
      result.byPolicy.legacy_a3m.verifiedSuccessRate!
    );
    expect(result.byPolicy.hybrid_memory.verifiedSuccessRate!).toBeGreaterThan(
      result.byPolicy.global_baseline.verifiedSuccessRate!
    );
    expect(result.byPolicy.oracle.verifiedSuccessRate!).toBeGreaterThanOrEqual(
      result.byPolicy.hybrid_memory.verifiedSuccessRate!
    );

    // Memory challenger actually selected (not all backoff) and every choice is
    // from the candidate pool.
    expect(result.byPolicy.hybrid_memory.backoffTrials).toBeLessThan(52);
    const pool = new Set([A, B, C]);
    for (const id of Object.keys(result.byPolicy.hybrid_memory.selectionCounts)) {
      expect(pool.has(id)).toBe(true);
    }

    // Gates are computed and never allow direct activation.
    expect(result.gates.activationAllowed).toBe(false);
    expect(result.gates.rollbackPlan).toMatch(/A3M_DECISION_ENGINE=legacy/);
    expect(result.gates.criteria.some((c) => c.name === 'lift_over_global_baseline')).toBe(true);
  });

  it('is deterministic for deterministic executors', async () => {
    const tasks = buildTasks(20);
    const args = {
      tasks,
      candidates: CANDIDATES,
      repeats: 1,
      executor: mockExecutor,
      legacySelector: () => A,
      nowMs: Date.parse('2026-12-21T12:00:00.000Z'),
      nowIso: '2026-12-21T12:00:00.000Z',
    };
    const a = await runModelTournament(args);
    const b = await runModelTournament(args);
    expect(a).toEqual(b);
    expect(a.holdoutHash).toBe(b.holdoutHash);
  });

  it('records executor errors as unknown transport outcomes, never as success', async () => {
    const tasks = buildTasks(6);
    let calls = 0;
    const result = await runModelTournament({
      tasks,
      candidates: [CANDIDATES[0], CANDIDATES[1]],
      repeats: 1,
      executor: (task, candidate, repeat) => {
        calls++;
        if (calls === 1) throw new Error('executor boom');
        return mockExecutor(task, candidate, repeat);
      },
      legacySelector: () => A,
      nowMs: Date.parse('2026-12-21T12:00:00.000Z'),
    });
    expect(calls).toBe(12);
    expect(result.observations.executorErrors).toBe(1);
    expect(result.observations.totalRuns).toBe(12);
  });

  it('treats unverified observations as unobserved, not as failures', async () => {
    const tasks = buildTasks(8);
    const result = await runModelTournament({
      tasks,
      candidates: [CANDIDATES[0], CANDIDATES[1]],
      repeats: 1,
      executor: (task, candidate, repeat) => ({
        taskId: task.taskId,
        candidateId: candidate.candidateId,
        repeat,
        transportOutcome: 'success',
        responseUsability: 'usable',
        // no verification
      }),
      legacySelector: () => A,
      nowMs: Date.parse('2026-12-21T12:00:00.000Z'),
    });
    for (const p of result.policies) {
      expect(p.verifiedSuccesses).toBe(0);
      expect(p.verifiedFailures).toBe(0);
      expect(p.verifiedSuccessRate).toBeNull();
      expect(p.unobservedTrials).toBe(p.trials);
    }
  });

  it('marks the historical baseline unavailable when tasks have no historical model', async () => {
    const tasks = buildTasks(8).map((t) => ({ ...t, historicalCandidateId: null }));
    const result = await runModelTournament({
      tasks,
      candidates: [CANDIDATES[0], CANDIDATES[1]],
      repeats: 1,
      executor: mockExecutor,
      legacySelector: () => A,
      nowMs: Date.parse('2026-12-21T12:00:00.000Z'),
    });
    expect(result.byPolicy.historical_model.available).toBe(false);
    expect(result.gates.verdict).toBe('insufficient_evidence');
    expect(result.gates.canaryAllowed).toBe(false);
  });
});

describe('tournament gates', () => {
  function policy(name: TournamentPolicyName, rate: number, cost: number) {
    const successes = Math.round(rate * 30);
    return {
      policy: name,
      available: true,
      tasks: 30,
      trials: 30,
      observedTrials: 30,
      unobservedTrials: 0,
      verifiedSuccesses: successes,
      verifiedFailures: 30 - successes,
      verifiedSuccessRate: rate,
      totalCostUsd: cost * 30,
      costPerVerifiedSuccessUsd: cost,
      backoffTrials: 0,
      selectionCounts: {},
      selectedTrials: 30,
      selectedVerifiedSuccesses: successes,
      selectedVerifiedFailures: 30 - successes,
      selectedVerifiedSuccessRate: rate,
      selectedTotalCostUsd: cost * 30,
      selectedCostPerVerifiedSuccessUsd: cost,
      comparisonVsGlobalBaseline: null,
      comparisonVsHistoricalModel: null,
    };
  }

  function withComparisons(
    metrics: ReturnType<typeof policy>,
    baselineRate: number,
    baselineCost: number
  ) {
    const lift = (metrics.verifiedSuccessRate ?? 0) - baselineRate;
    const ci = {
      lo: lift - 0.01,
      hi: lift + 0.01,
      confidence: 0.95,
      samples: 2000,
      seed: 1337,
    };
    return {
      ...metrics,
      comparisonVsGlobalBaseline: {
        tasks: 30,
        policyRate: metrics.verifiedSuccessRate,
        baselineRate,
        lift,
        policyCostPerVerifiedSuccessUsd: metrics.costPerVerifiedSuccessUsd,
        baselineCostPerVerifiedSuccessUsd: baselineCost,
        costRatio: (metrics.costPerVerifiedSuccessUsd ?? 0) / baselineCost,
        liftConfidence: ci,
      },
      comparisonVsHistoricalModel: {
        tasks: 30,
        policyRate: metrics.verifiedSuccessRate,
        baselineRate,
        lift,
        policyCostPerVerifiedSuccessUsd: metrics.costPerVerifiedSuccessUsd,
        baselineCostPerVerifiedSuccessUsd: baselineCost,
        costRatio: (metrics.costPerVerifiedSuccessUsd ?? 0) / baselineCost,
        liftConfidence: ci,
      },
    };
  }

  function resultWith(rate: number, cost: number): Pick<ModelTournamentResult, 'holdoutIds' | 'byPolicy'> {
    return {
      holdoutIds: Array.from({ length: 30 }, (_, i) => `task-${i}`),
      byPolicy: {
        historical_model: policy('historical_model', 0.6, 0.02),
        global_baseline: policy('global_baseline', 0.6, 0.02),
        legacy_a3m: policy('legacy_a3m', 0.5, 0.02),
        structured_memory: withComparisons(
          policy('structured_memory', rate - 0.05, cost),
          0.6,
          0.02
        ),
        hybrid_memory: withComparisons(policy('hybrid_memory', rate, cost), 0.6, 0.02),
        oracle: policy('oracle', 0.75, 0.018),
      },
    };
  }

  it('passes only when all explicit criteria are met', () => {
    const pass = evaluateTournamentGates(resultWith(0.7, 0.02));
    expect(pass.verdict).toBe('pass');
    expect(pass.passed).toBe(true);
    expect(pass.canaryAllowed).toBe(true);
    expect(pass.activationAllowed).toBe(false);

    const failLift = evaluateTournamentGates(resultWith(0.55, 0.02));
    expect(failLift.verdict).toBe('fail');
    expect(failLift.criteria.find((c) => c.name === 'lift_over_global_baseline')!.passed).toBe(false);

    const failCost = evaluateTournamentGates(resultWith(0.7, 0.05));
    expect(failCost.verdict).toBe('fail');
    expect(
      failCost.criteria.find((c) => c.name === 'cost_per_verified_success_ratio_vs_global_baseline')!
        .passed
    ).toBe(false);

    const insufficient = evaluateTournamentGates({
      holdoutIds: ['t1'],
      byPolicy: resultWith(0.7, 0.02).byPolicy,
    });
    expect(insufficient.verdict).toBe('insufficient_evidence');
    expect(insufficient.passed).toBe(false);
    expect(insufficient.canaryAllowed).toBe(false);
  });

  it('uses documented defaults', () => {
    expect(DEFAULT_TOURNAMENT_GATES.minHoldoutTasks).toBe(20);
    expect(DEFAULT_TOURNAMENT_GATES.maxCostPerVerifiedSuccessRatioVsGlobalBaseline).toBe(1.25);
  });

  it('reports a confidence interval for the lift in the gate notes', () => {
    const base = resultWith(0.7, 0.02);
    const result = evaluateTournamentGates({
      holdoutIds: base.holdoutIds,
      byPolicy: base.byPolicy,
    });
    const lift = result.criteria.find((c) => c.name === 'lift_over_global_baseline');
    expect(lift?.note).toMatch(/95% CI \[/);
  });

  it('does not let a policy that only backs off pass the gate', () => {
    const base = resultWith(0.7, 0.02);
    const hybrid = base.byPolicy.hybrid_memory;
    // Every trial was a backoff: the verified successes came from another
    // policy's choice, so the memory policy itself selected nothing.
    const backoffOnly = {
      ...hybrid,
      selectedTrials: 0,
      selectedVerifiedSuccesses: 0,
      selectedVerifiedFailures: 0,
      selectedVerifiedSuccessRate: null,
      selectedTotalCostUsd: 0,
      selectedCostPerVerifiedSuccessUsd: null,
      comparisonVsGlobalBaseline: null,
      comparisonVsHistoricalModel: null,
    };
    const result = evaluateTournamentGates({
      holdoutIds: base.holdoutIds,
      byPolicy: { ...base.byPolicy, hybrid_memory: backoffOnly },
    });
    expect(result.verdict).not.toBe('pass');
    expect(result.passed).toBe(false);
    expect(result.canaryAllowed).toBe(false);
    const rate = result.criteria.find((c) => c.name === 'memory_verified_success_rate');
    expect(rate?.note).toMatch(/no selection of its own/);
  });
});

describe('tournament report', () => {
  it('formats the policy table, gates and activation line', async () => {
    const result = await runModelTournament({
      tasks: buildTasks(20),
      candidates: CANDIDATES,
      repeats: 1,
      executor: mockExecutor,
      legacySelector: () => A,
      nowMs: Date.parse('2026-12-21T12:00:00.000Z'),
    });
    const md = formatTournamentReport(result);
    expect(md).toMatch(/A3M model tournament/);
    expect(md).toMatch(/\| historical_model \|/);
    expect(md).toMatch(/\| hybrid_memory \|/);
    expect(md).toMatch(/\| oracle \|/);
    expect(md).toMatch(/Gate verdict: (pass|fail|insufficient_evidence)/);
    expect(md).toMatch(/activation allowed: false/);
  });
});
