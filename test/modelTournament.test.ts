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

  it('does not let repeated trials inflate the unique selected-task coverage', async () => {
    const tasks = buildTasks(64);
    const result = await runModelTournament({
      tasks,
      candidates: CANDIDATES,
      repeats: 4,
      executor: mockExecutor,
      legacySelector: () => A,
      nowMs: Date.parse('2026-12-21T12:00:00.000Z'),
      nowIso: '2026-12-21T12:00:00.000Z',
    });
    const hybrid = result.byPolicy.hybrid_memory;
    const holdoutTasks = result.config.holdoutTasks;
    // Four repeats per task, but the decided-task count is bounded by the
    // number of holdout tasks.
    expect(hybrid.uniqueSelectedTasks).toBeLessThanOrEqual(holdoutTasks);
    expect(hybrid.uniqueSelectedTasksWithVerifiedOutcome).toBeLessThanOrEqual(
      hybrid.uniqueSelectedTasks
    );
    expect(hybrid.selectionCoverage).not.toBeNull();
    expect(hybrid.selectionCoverage!).toBeLessThanOrEqual(1);
    expect(hybrid.selectionCoverage!).toBeCloseTo(
      hybrid.uniqueSelectedTasks / holdoutTasks,
      10
    );
    // The trial count is the larger number; the task count is not inflated by it.
    expect(hybrid.selectedTrials).toBe(hybrid.uniqueSelectedTasks * 4);
  });

  it('compares the full workload including fallbacks against the legacy selector', async () => {
    const tasks = buildTasks(64);
    const result = await runModelTournament({
      tasks,
      candidates: CANDIDATES,
      repeats: 2,
      executor: mockExecutor,
      legacySelector: () => A,
      nowMs: Date.parse('2026-12-21T12:00:00.000Z'),
      nowIso: '2026-12-21T12:00:00.000Z',
    });
    const hybrid = result.byPolicy.hybrid_memory;
    const legacy = hybrid.comparisonVsLegacyFullWorkload;
    expect(legacy).not.toBeNull();
    // The full-workload comparison covers the complete holdout, not only the
    // tasks the memory policy decided, so it is at least as large as the
    // selected-only comparison.
    expect(legacy!.tasks).toBeGreaterThanOrEqual(
      hybrid.comparisonVsGlobalBaseline?.tasks ?? 0
    );
    expect(legacy!.tasks).toBeGreaterThan(0);
    expect(legacy!.liftConfidence).not.toBeNull();

    const criterion = result.gates.criteria.find(
      (c) => c.name === 'lift_vs_legacy_a3m_full_workload'
    );
    expect(criterion?.available).toBe(true);
    expect(criterion?.note).toMatch(/full-workload comparison/);

    // The full policy (memory plus fallback) is reported over the complete
    // holdout: it decides every task and has no fallback rate of its own.
    const full = result.byPolicy.memory_plus_fallback;
    expect(full.selectionCoverage).toBe(1);
    expect(full.fallbackRate).toBe(0);
    expect(full.trials).toBe(hybrid.trials);
    expect(full.verifiedSuccesses).toBe(hybrid.verifiedSuccesses);
    expect(full.totalCostUsd).toBeCloseTo(hybrid.totalCostUsd, 10);
    // The efficacy diagnostic is smaller than or equal to the full workload.
    expect(hybrid.uniqueSelectedTasks).toBeLessThanOrEqual(full.tasks);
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
  interface PolicyOverrides {
    available?: boolean;
    selectedTrials?: number;
    uniqueSelectedTasks?: number;
    uniqueSelectedTasksWithVerifiedOutcome?: number;
    selectionCoverage?: number | null;
    selectedVerifiedSuccessRate?: number | null;
    verifiedSuccessRate?: number | null;
    backoffTrials?: number;
  }

  function policy(name: TournamentPolicyName, rate: number, cost: number, overrides: PolicyOverrides = {}) {
    const successes = Math.round(rate * 30);
    const uniqueSelectedTasks = overrides.uniqueSelectedTasks ?? 30;
    return {
      policy: name,
      available: overrides.available ?? true,
      tasks: 30,
      trials: 30,
      observedTrials: 30,
      unobservedTrials: 0,
      verifiedSuccesses: successes,
      verifiedFailures: 30 - successes,
      verifiedSuccessRate:
        'verifiedSuccessRate' in overrides ? overrides.verifiedSuccessRate : rate,
      totalCostUsd: cost * 30,
      costPerVerifiedSuccessUsd: cost,
      backoffTrials: overrides.backoffTrials ?? 0,
      fallbackRate: (overrides.backoffTrials ?? 0) / 30,
      selectionCounts: {},
      selectedTrials: overrides.selectedTrials ?? 30,
      selectedVerifiedSuccesses: successes,
      selectedVerifiedFailures: 30 - successes,
      selectedVerifiedSuccessRate:
        'selectedVerifiedSuccessRate' in overrides
          ? overrides.selectedVerifiedSuccessRate
          : rate,
      selectedTotalCostUsd: cost * 30,
      selectedCostPerVerifiedSuccessUsd: cost,
      uniqueSelectedTasks,
      uniqueSelectedTasksWithVerifiedOutcome:
        overrides.uniqueSelectedTasksWithVerifiedOutcome ?? uniqueSelectedTasks,
      selectionCoverage:
        overrides.selectionCoverage !== undefined
          ? overrides.selectionCoverage
          : uniqueSelectedTasks / 30,
      comparisonVsGlobalBaseline: null,
      comparisonVsHistoricalModel: null,
      comparisonVsLegacyFullWorkload: null,
    };
  }

  interface ComparisonOptions {
    ciLo?: number;
    ciHi?: number;
    tasks?: number;
    available?: boolean;
  }

  function comparison(
    metrics: ReturnType<typeof policy>,
    baselineRate: number,
    baselineCost: number,
    options: ComparisonOptions = {}
  ) {
    const lift = (metrics.verifiedSuccessRate ?? 0) - baselineRate;
    const lo = options.ciLo ?? lift - 0.01;
    const hi = options.ciHi ?? lift + 0.01;
    return {
      tasks: options.tasks ?? 30,
      policyRate: metrics.verifiedSuccessRate,
      baselineRate,
      lift,
      policyCostPerVerifiedSuccessUsd: metrics.costPerVerifiedSuccessUsd,
      baselineCostPerVerifiedSuccessUsd: baselineCost,
      costRatio: (metrics.costPerVerifiedSuccessUsd ?? 0) / baselineCost,
      liftConfidence: {
        lo,
        hi,
        confidence: 0.95,
        samples: 2000,
        seed: 1337,
      },
    };
  }

  function withComparisons(
    metrics: ReturnType<typeof policy>,
    baselineRate: number,
    baselineCost: number,
    options: ComparisonOptions = {}
  ) {
    return {
      ...metrics,
      comparisonVsGlobalBaseline: comparison(metrics, baselineRate, baselineCost, options),
      comparisonVsHistoricalModel: comparison(metrics, baselineRate, baselineCost, options),
      comparisonVsLegacyFullWorkload: comparison(metrics, baselineRate, baselineCost, options),
    };
  }

  interface ResultOptions {
    rate?: number;
    cost?: number;
    hybridOverrides?: PolicyOverrides;
    globalOptions?: ComparisonOptions;
    historicalAvailable?: boolean;
    historicalOptions?: ComparisonOptions;
    legacyAvailable?: boolean;
    oracleGapOnMatchedTasks?: number | null;
  }

  function resultWith(
    rate: number,
    cost: number,
    options: ResultOptions = {}
  ): Pick<ModelTournamentResult, 'holdoutIds' | 'byPolicy'> & {
    oracleGapOnMatchedTasks?: number | null;
  } {
    const r = options.rate ?? rate;
    const c = options.cost ?? cost;
    const hybrid = withComparisons(
      policy('hybrid_memory', r, c, options.hybridOverrides),
      0.6,
      0.02,
      options.globalOptions
    );
    const global = policy('global_baseline', 0.6, 0.02);
    const historical = {
      ...policy('historical_model', 1.0, 0.01, {
        available: options.historicalAvailable ?? true,
      }),
      comparisonVsGlobalBaseline: null,
      comparisonVsHistoricalModel: comparison(
        policy('historical_model', 1.0, 0.01),
        r,
        c,
        options.historicalOptions
      ),
      comparisonVsLegacyFullWorkload: null,
    };
    const legacy = policy('legacy_a3m', 0.5, 0.03, {
      available: options.legacyAvailable ?? true,
    });
    return {
      holdoutIds: Array.from({ length: 30 }, (_, i) => `task-${i}`),
      byPolicy: {
        structured_memory: withComparisons(policy('structured_memory', r - 0.05, c), 0.6, 0.02),
        hybrid_memory: hybrid,
        global_baseline: global,
        historical_model: historical,
        legacy_a3m: legacy,
        oracle: policy('oracle', 1.0, 0.02),
      },
      oracleGapOnMatchedTasks:
        options.oracleGapOnMatchedTasks === undefined ? 0.1 : options.oracleGapOnMatchedTasks,
    };
  }

  it('passes only when all explicit criteria are met', () => {
    const pass = evaluateTournamentGates(resultWith(0.7, 0.02));
    expect(pass.verdict).toBe('pass');
    expect(pass.passed).toBe(true);
    expect(pass.canaryAllowed).toBe(true);
  });

  it('uses documented defaults', () => {
    expect(DEFAULT_TOURNAMENT_GATES.minHoldoutTasks).toBe(20);
    expect(DEFAULT_TOURNAMENT_GATES.maxCostPerVerifiedSuccessRatioVsGlobalBaseline).toBe(1.25);
    expect(DEFAULT_TOURNAMENT_GATES.minSelectedTasks).toBe(20);
    expect(DEFAULT_TOURNAMENT_GATES.minSelectedTaskCoverage).toBe(0.5);
    // The historical baseline is a reference, not a promotion target, so it
    // has no gate threshold at all.
    expect((DEFAULT_TOURNAMENT_GATES as Record<string, unknown>).minLiftOverHistoricalModel).toBeUndefined();
  });

  it('reports a confidence interval for the lift in the gate notes', () => {
    const base = resultWith(0.7, 0.02);
    const result = evaluateTournamentGates(base);
    const lift = result.criteria.find((c) => c.name === 'lift_over_global_baseline');
    expect(lift?.note).toMatch(/95% CI \[/);
    expect(lift?.ci).not.toBeNull();
    expect(lift?.ci?.lo).toBeLessThan(lift?.ci?.hi as number);
  });

  // --- regression tests for the gate/decision contract -------------------

  it('does not let a missing historical baseline block an otherwise valid gate', () => {
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, { historicalAvailable: false })
    );
    expect(result.verdict).toBe('pass');
    const historical = result.criteria.find((c) => c.name === 'lift_over_historical_model');
    expect(historical?.available).toBe(false);
    expect(historical?.blocking).toBe(false);
  });

  it('does not let the historical baseline independently cause a gate failure', () => {
    // The historical baseline is far better than the memory policy, so the
    // diagnostic lift is strongly negative. It must not fail the gate.
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, {
        historicalOptions: { ciLo: -0.9, ciHi: -0.5 },
      })
    );
    const historical = result.criteria.find((c) => c.name === 'lift_over_historical_model');
    expect(historical?.blocking).toBe(false);
    expect(historical?.passed).toBe(false);
    expect(result.verdict).toBe('pass');
  });

  it('does not pass a positive-lift gate when the confidence interval crosses zero', () => {
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, { globalOptions: { ciLo: -0.01, ciHi: 0.05 } })
    );
    const lift = result.criteria.find((c) => c.name === 'lift_over_global_baseline');
    expect(lift?.actual).toBeGreaterThan(0);
    expect(lift?.passed).toBe(false);
    expect(result.verdict).toBe('fail');
    expect(result.canaryAllowed).toBe(false);
  });

  it('passes a positive-lift gate when the lower bound clears the threshold', () => {
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, { globalOptions: { ciLo: 0.01, ciHi: 0.2 } })
    );
    const lift = result.criteria.find((c) => c.name === 'lift_over_global_baseline');
    expect(lift?.passed).toBe(true);
    expect(result.verdict).toBe('pass');
  });

  it('does not let a zero-selection policy pass on fallback successes', () => {
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, {
        hybridOverrides: {
          selectedTrials: 0,
          uniqueSelectedTasks: 0,
          uniqueSelectedTasksWithVerifiedOutcome: 0,
          selectionCoverage: 0,
          selectedVerifiedSuccessRate: null,
          verifiedSuccessRate: 0.95, // all successes came from the fallback
          backoffTrials: 30,
        },
      })
    );
    const rate = result.criteria.find((c) => c.name === 'memory_verified_success_rate');
    expect(rate?.available).toBe(false);
    expect(rate?.passed).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.verdict).not.toBe('pass');
    expect(result.canaryAllowed).toBe(false);
  });

  it('does not let a backoff-only policy pass when every trial fell back', () => {
    // Fallback rate is 1, so the policy decided nothing at all. Even with
    // perfect fallback outcomes it must not pass.
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, {
        hybridOverrides: {
          selectedTrials: 0,
          uniqueSelectedTasks: 0,
          uniqueSelectedTasksWithVerifiedOutcome: 0,
          selectionCoverage: 0,
          selectedVerifiedSuccessRate: null,
          verifiedSuccessRate: 1.0,
          backoffTrials: 30,
        },
      })
    );
    const coverage = result.criteria.find((c) => c.name === 'memory_selection_coverage');
    expect(coverage?.passed).toBe(false);
    expect(result.verdict).toBe('insufficient_evidence');
    expect(result.passed).toBe(false);
  });

  it('reports the fallback rate separately from the selected-only rate', () => {
    const base = resultWith(0.7, 0.02, {
      hybridOverrides: { backoffTrials: 15 },
    });
    // The hybrid policy decided half the trials, so its fallback rate is 0.5,
    // while the selected-only rate is whatever it achieved on the other half.
    expect(base.byPolicy.hybrid_memory.fallbackRate).toBeCloseTo(0.5, 10);
    expect(base.byPolicy.hybrid_memory.selectedVerifiedSuccessRate).toBeCloseTo(0.7, 10);
  });

  it('does not let a tiny selected subset pass by exploiting selection bias', () => {
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, {
        hybridOverrides: {
          uniqueSelectedTasks: 3,
          uniqueSelectedTasksWithVerifiedOutcome: 3,
          selectionCoverage: 0.1,
          selectedTrials: 3,
        },
      })
    );
    const coverage = result.criteria.find((c) => c.name === 'memory_selection_coverage');
    expect(coverage?.passed).toBe(false);
    expect(result.verdict).toBe('insufficient_evidence');
    expect(result.passed).toBe(false);
  });

  it('returns insufficient_evidence when the primary comparison has no confidence evidence', () => {
    const base = resultWith(0.7, 0.02);
    const hybrid = base.byPolicy.hybrid_memory as unknown as {
      comparisonVsGlobalBaseline: { liftConfidence: unknown } | null;
    };
    hybrid.comparisonVsGlobalBaseline = {
      ...(base.byPolicy.hybrid_memory.comparisonVsGlobalBaseline as never),
      liftConfidence: null,
    } as never;
    const result = evaluateTournamentGates(base);
    const lift = result.criteria.find((c) => c.name === 'lift_over_global_baseline');
    expect(lift?.available).toBe(false);
    expect(result.verdict).toBe('insufficient_evidence');
  });

  it('returns insufficient_evidence when the holdout is too small', () => {
    const base = resultWith(0.7, 0.02);
    const small = { ...base, holdoutIds: base.holdoutIds.slice(0, 5) };
    const result = evaluateTournamentGates(small);
    expect(result.verdict).toBe('insufficient_evidence');
  });

  it('does not allow a canary when the production comparator was never evaluated', () => {
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, { legacyAvailable: false })
    );
    const legacy = result.criteria.find((c) => c.name === 'lift_vs_legacy_a3m_full_workload');
    expect(legacy?.available).toBe(false);
    expect(result.canaryAllowed).toBe(false);
    expect(result.activationAllowed).toBe(false);
  });

  it('keeps the oracle gap on the same observed task set', () => {
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, { oracleGapOnMatchedTasks: 0.12 })
    );
    const gap = result.criteria.find((c) => c.name === 'oracle_gap');
    expect(gap?.actual).toBe(0.12);
    expect(gap?.note).toMatch(/same observed task set/);
  });

  it('reports the oracle gap as unavailable when it was not computed', () => {
    const result = evaluateTournamentGates(
      resultWith(0.7, 0.02, { oracleGapOnMatchedTasks: null })
    );
    const gap = result.criteria.find((c) => c.name === 'oracle_gap');
    expect(gap?.available).toBe(false);
    expect(gap?.passed).toBe(false);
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
