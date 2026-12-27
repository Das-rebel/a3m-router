/**
 * Tests for src/benchmark/llmRouterBenchAdapter.ts (LLMRouterBench offline
 * outcome-table adapter).
 */

import { describe, expect, it } from 'vitest';
import {
  LLMROUTERBENCH_ADAPTER_VERSION,
  LLMROUTERBENCH_BENCHMARK_ID,
  LLMROUTERBENCH_REPOSITORY_LICENSE,
  buildLlmRouterBenchEnvelope,
  candidateIdForLlmRouterBenchModel,
  formatLlmRouterBenchSummary,
  outcomeRowToTaskOutcome,
  runLlmRouterBenchTournament,
  sanitizeLlmRouterBenchModelName,
  scoreToVerification,
  selectLlmRouterBenchSlice,
  summarizeLlmRouterBenchSlice,
  type LlmRouterBenchOutcomeRow,
  type LlmRouterBenchTaskRow,
} from '../src/benchmark/llmRouterBenchAdapter';
import { validateBenchmarkRun, validateTaskOutcome } from '../src/benchmark/benchmarkContracts';
import type { TaskSignature } from '../src/learning/taskSignature';

function taskSig(family: number, variant: number): TaskSignature {
  return {
    schemaVersion: 'task-signature-v1',
    featureSchemaVersion: 'task-signature-v1',
    intent: family === 0 ? 'code' : 'explain',
    language: family === 0 ? 'en' : 'hi',
    taskNiche: { [family === 0 ? 'coding' : 'reasoning']: 1 },
    complexity: family === 0 ? 0.2 : 0.85,
    reasoningDepth: 0.3,
    riskClass: family === 0 ? 'low' : 'high',
    contextSizeTokens: family === 0 ? 300 + variant * 100 : 40000 + variant * 100,
    modality: 'text',
    outputContract: family === 0 ? 'text' : 'tool_call_or_text',
    toolsRequired: [`${family === 0 ? 'code' : 'reason'}-tool-${variant}`],
    executionMode: family === 0 ? 'non_stream' : 'stream',
    taskFingerprint: `${family}`.repeat(31) + `${variant}`.padStart(2, '0'),
    promptChars: 100,
  };
}

function buildFixture() {
  const rows: LlmRouterBenchOutcomeRow[] = [];
  const tasks: LlmRouterBenchTaskRow[] = [];
  for (let i = 0; i < 20; i++) {
    const family = i < 10 ? 0 : 1;
    const variant = i % 5;
    const sig = taskSig(family, variant);
    tasks.push({ schemaVersion: 'llmrouterbench-task-v1', dataset: 'aime', split: 'hybrid', taskIndex: i, taskSignature: sig });
    for (const model of ['model-a', 'model-b', 'model-c']) {
      let score: number | null = null;
      if (model === 'model-a') score = family === 0 ? 1 : 0;
      else if (model === 'model-b') score = family === 1 ? 1 : 0;
      else score = 0.5; // partial
      rows.push({
        schemaVersion: 'llmrouterbench-outcome-v1',
        dataset: 'aime',
        split: 'hybrid',
        model,
        taskIndex: i,
        score,
        costUsd: model === 'model-a' ? 0.01 : model === 'model-b' ? 0.02 : 0.005,
        promptTokens: 100,
        completionTokens: 10,
        hasPrediction: true,
      });
    }
  }
  return { rows, tasks };
}

describe('LLMRouterBench slice selection', () => {
  it('selects a slice with identical candidate coverage and drops incomplete models', () => {
    const { rows } = buildFixture();
    const all = selectLlmRouterBenchSlice(rows, { dataset: 'aime', split: 'hybrid' });
    expect(all.taskIndices).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(all.completeModels).toEqual(['model-a', 'model-b', 'model-c']);
    expect(all.droppedModels).toEqual([]);

    const incomplete = rows.filter((r) => !(r.model === 'model-c' && r.taskIndex === 19));
    const sel = selectLlmRouterBenchSlice(incomplete, { dataset: 'aime', split: 'hybrid' });
    expect(sel.completeModels).toEqual(['model-a', 'model-b']);
    expect(sel.droppedModels).toEqual([
      { model: 'model-c', missingTasks: 1, missingTaskIndices: [19] },
    ]);

    const subset = selectLlmRouterBenchSlice(rows, {
      dataset: 'aime',
      split: 'hybrid',
      models: ['model-b', 'model-z'],
    });
    expect(subset.completeModels).toEqual(['model-b']);
    expect(subset.droppedModels).toEqual([
      { model: 'model-z', missingTasks: 20, missingTaskIndices: Array.from({ length: 20 }, (_, i) => i) },
    ]);
  });
});

describe('LLMRouterBench score semantics', () => {
  it('maps binary scores to verified outcomes; partial and missing stay unverified', () => {
    const ctx = { dataset: 'aime', split: 'hybrid', taskIndex: 3 };
    expect(scoreToVerification(1, ctx)).toMatchObject({
      outcome: 'success',
      verifierId: 'llmrouterbench-official-scorer',
      verifierVersion: 'bench-release',
      verifierKind: 'exact',
      verifierScore: 1,
      verifierReliability: 1,
      evidenceStatus: 'independently_verified',
      evidenceProvenance: 'llmrouterbench://bench-release/aime/hybrid',
      evidenceReferences: ['task:3'],
    });
    expect(scoreToVerification(0, ctx)).toMatchObject({ outcome: 'failure', verifierScore: 0 });
    expect(scoreToVerification(0.5, ctx)).toMatchObject({ outcome: 'unverified', verifierScore: 0.5 });
    expect(scoreToVerification(null, ctx)).toBeNull();
  });

  it('produces valid TaskOutcome rows', () => {
    const base = {
      dataset: 'aime',
      split: 'hybrid',
      model: 'model-a',
      taskIndex: 1,
      costUsd: 0.01,
      hasPrediction: true,
    };
    const success = outcomeRowToTaskOutcome({ ...base, score: 1 }, '2026-12-27T00:00:00.000Z');
    expect(success.outcome).toBe('verified_success');
    expect(success.candidateId).toBe('llmrouterbench/model-a@unknown');
    expect(validateTaskOutcome(success)).toEqual([]);

    const failure = outcomeRowToTaskOutcome({ ...base, score: 0 }, '2026-12-27T00:00:00.000Z');
    expect(failure.outcome).toBe('verified_failure');
    expect(validateTaskOutcome(failure)).toEqual([]);

    const partial = outcomeRowToTaskOutcome({ ...base, score: 0.5 }, '2026-12-27T00:00:00.000Z');
    expect(partial.outcome).toBe('unverified');
    expect(partial.verifier.score).toBe(0.5);
    expect(validateTaskOutcome(partial)).toEqual([]);

    const missing = outcomeRowToTaskOutcome({ ...base, score: null }, '2026-12-27T00:00:00.000Z');
    expect(missing.outcome).toBe('unverified');
    expect(validateTaskOutcome(missing)).toEqual([]);
  });

  it('canonicalises model names for candidate ids', () => {
    expect(candidateIdForLlmRouterBenchModel('model-a')).toBe('llmrouterbench/model-a@unknown');
    expect(candidateIdForLlmRouterBenchModel('org/model v1')).toBe('llmrouterbench/org_model_v1@unknown');
    expect(candidateIdForLlmRouterBenchModel('')).toBe('llmrouterbench/unknown@unknown');
  });

  it('sanitises model names without regular expressions (no ReDoS surface)', () => {
    expect(sanitizeLlmRouterBenchModelName('org/model v1')).toBe('org_model_v1');
    expect(sanitizeLlmRouterBenchModelName('  padded  ')).toBe('padded');
    expect(sanitizeLlmRouterBenchModelName('a!!b')).toBe('a_b');
    expect(sanitizeLlmRouterBenchModelName('!!a')).toBe('a');
    expect(sanitizeLlmRouterBenchModelName('a!!')).toBe('a');
    expect(sanitizeLlmRouterBenchModelName('a..b:c-d')).toBe('a..b:c-d');
    // pathological input must be handled linearly and deterministically
    const pathological = '_'.repeat(50_000);
    const started = Date.now();
    expect(sanitizeLlmRouterBenchModelName(pathological)).toBe('');
    expect(sanitizeLlmRouterBenchModelName(pathological)).toBe('');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('LLMRouterBench slice summary', () => {
  it('computes per-model accuracy, cost, random/best-single/oracle baselines', () => {
    const { rows } = buildFixture();
    const s = summarizeLlmRouterBenchSlice(rows, { dataset: 'aime', split: 'hybrid' });
    expect(s.taskCount).toBe(20);
    expect(s.completeModels).toEqual(['model-a', 'model-b', 'model-c']);
    expect(s.droppedModels).toEqual([]);
    expect(s.coverage).toEqual({ tasks: 20, completeModels: 3, droppedModels: 0, outcomeRows: 60 });
    expect(s.scoreTypes).toEqual({ zero: 20, one: 20, partial: 20, other: 0, missing: 0 });
    expect(s.scoreSemantics).toMatch(/never rounded/);

    const a = s.perModel.find((m) => m.model === 'model-a')!;
    expect(a).toMatchObject({
      candidateId: 'llmrouterbench/model-a@unknown',
      trials: 20,
      verifiedSuccesses: 10,
      verifiedFailures: 10,
      partial: 0,
      unverified: 0,
      accuracy: 0.5,
    });
    expect(a.costTotalUsd).toBeCloseTo(0.2, 10);
    expect(a.costPerVerifiedSuccessUsd).toBeCloseTo(0.02, 10);
    const c = s.perModel.find((m) => m.model === 'model-c')!;
    expect(c).toMatchObject({ verifiedSuccesses: 0, verifiedFailures: 0, partial: 20, accuracy: null, unverified: 0 });
    expect(c.costPerVerifiedSuccessUsd).toBeNull();

    expect(s.baselines.randomExpectedAccuracy).toBeCloseTo(0.5, 10);
    expect(s.baselines.bestSingleModel?.model).toBe('model-a');
    expect(s.baselines.oracleAccuracy).toBe(1);
    expect(s.baselines.oracleGap).toBeCloseTo(0.5, 10);

    const md = formatLlmRouterBenchSummary(s);
    expect(md).toMatch(/LLMRouterBench slice aime\/hybrid/);
    expect(md).toMatch(/baselines: randomExpectedAccuracy=0\.5000/);
  });

  it('uses complete-coverage models only', () => {
    const { rows } = buildFixture();
    const incomplete = rows.filter((r) => !(r.model === 'model-c' && r.taskIndex === 0));
    const s = summarizeLlmRouterBenchSlice(incomplete, { dataset: 'aime', split: 'hybrid' });
    expect(s.completeModels).toEqual(['model-a', 'model-b']);
    expect(s.droppedModels).toEqual([
      { model: 'model-c', missingTasks: 1, missingTaskIndices: [0] },
    ]);
    expect(s.perModel.map((m) => m.model)).toEqual(['model-a', 'model-b']);
  });
});

describe('LLMRouterBench BenchmarkRun envelope', () => {
  it('builds a validated envelope with honest licence and contract metadata', () => {
    const { rows, tasks } = buildFixture();
    const env = buildLlmRouterBenchEnvelope({
      rows,
      tasks,
      dataset: 'aime',
      split: 'hybrid',
      a3mCommit: '9c11397',
      runId: 'llmrb-run-1',
      createdAt: '2026-12-27T00:00:00.000Z',
      seed: 7,
      repeats: 2,
      sourceCommit: 'abc1234',
    });
    expect(env.source.benchmarkId).toBe(LLMROUTERBENCH_BENCHMARK_ID);
    expect(env.source.benchmarkName).toBe('LLMRouterBench');
    expect(env.source.split).toBe('aime/hybrid');
    expect(env.source.evaluationOnly).toBe(true);
    expect(env.source.repositoryLicense).toBe(LLMROUTERBENCH_REPOSITORY_LICENSE);
    expect(env.source.datasetLicense).toMatch(/per-dataset/);
    expect(env.datasetHash).toMatch(/^[0-9a-f]{64}$/);
    expect(env.selection.completeModels).toEqual(['model-a', 'model-b', 'model-c']);

    expect(env.candidatePool.candidates).toHaveLength(3);
    expect(env.candidatePool.candidates.every((c) => c.price === null)).toBe(true);
    expect(env.candidatePool.candidates.map((c) => c.candidateId)).toEqual([
      'llmrouterbench/model-a@unknown',
      'llmrouterbench/model-b@unknown',
      'llmrouterbench/model-c@unknown',
    ]);

    expect(env.run.adapterVersion).toBe(LLMROUTERBENCH_ADAPTER_VERSION);
    expect(env.run.a3mCommit).toBe('9c11397');
    expect(env.run.seed).toBe(7);
    expect(env.run.repeats).toBe(2);
    expect(env.run.sourceCommit ?? env.run.benchmarkSource.sourceCommit).toBe('abc1234');
    expect(env.run.verifier.kind).toBe('exact');
    expect(validateBenchmarkRun(env.run)).toEqual([]);
  });

  it('rejects slices with no tasks or no complete model', () => {
    const { rows } = buildFixture();
    expect(() =>
      buildLlmRouterBenchEnvelope({
        rows,
        dataset: 'nope',
        split: 'hybrid',
        a3mCommit: '9c11397',
        runId: 'r1',
        createdAt: '2026-12-27T00:00:00.000Z',
      })
    ).toThrow(/no tasks/);
    expect(() =>
      buildLlmRouterBenchEnvelope({
        rows,
        dataset: 'aime',
        split: 'hybrid',
        models: ['does-not-exist'],
        a3mCommit: '9c11397',
        runId: 'r1',
        createdAt: '2026-12-27T00:00:00.000Z',
      })
    ).toThrow(/no model with complete coverage/);
  });
});

describe('LLMRouterBench tournament bridge', () => {
  it('reuses the all-candidate tournament and learns per-family candidates', async () => {
    const { rows, tasks } = buildFixture();
    const res = await runLlmRouterBenchTournament({
      rows,
      tasks,
      dataset: 'aime',
      split: 'hybrid',
      repeats: 1,
      nowMs: Date.parse('2026-12-27T00:00:00.000Z'),
      createdAt: '2026-12-27T00:00:00.000Z',
    });
    const t = res.tournament;
    expect(t.observations.totalRuns).toBe(20 * 3 * 1);
    expect(t.observations.executorErrors).toBe(0);
    expect(t.byPolicy.historical_model.available).toBe(false);
    expect(t.byPolicy.historical_model.trials).toBeGreaterThan(0);
    expect(t.byPolicy.global_baseline.available).toBe(true);
    expect(t.byPolicy.hybrid_memory.available).toBe(true);

    // Global best is model-a (tie on accuracy, cheaper per success).
    expect(Object.keys(t.byPolicy.global_baseline.selectionCounts)).toEqual([
      'llmrouterbench/model-a@unknown',
    ]);
    const family0Holdout = t.holdoutIds.filter((id) => Number(id.split(':').pop()) < 10).length;
    expect(t.byPolicy.global_baseline.verifiedSuccessRate).toBeCloseTo(
      family0Holdout / t.holdoutIds.length,
      10
    );

    // Memory challenger should pick model-a for family 0 and model-b for family 1.
    const hybridSelections = t.byPolicy.hybrid_memory.selectionCounts;
    expect(Object.keys(hybridSelections).sort()).toEqual([
      'llmrouterbench/model-a@unknown',
      'llmrouterbench/model-b@unknown',
    ]);
    expect(t.byPolicy.hybrid_memory.verifiedSuccessRate).toBeGreaterThan(
      t.byPolicy.global_baseline.verifiedSuccessRate!
    );
    expect(t.byPolicy.hybrid_memory.verifiedSuccessRate).toBe(1);
    expect(t.byPolicy.oracle.verifiedSuccessRate).toBe(1);

    // Without a historical model, gates honestly report insufficient evidence,
    // never activation.
    expect(t.gates.verdict).toBe('insufficient_evidence');
    expect(t.gates.canaryAllowed).toBe(false);
    expect(t.gates.activationAllowed).toBe(false);
  }, 30000);

  it('can evaluate an explicit legacy selector', async () => {
    const { rows, tasks } = buildFixture();
    const res = await runLlmRouterBenchTournament({
      rows,
      tasks,
      dataset: 'aime',
      split: 'hybrid',
      repeats: 1,
      legacySelector: () => 'llmrouterbench/model-a@unknown',
      nowMs: Date.parse('2026-12-27T00:00:00.000Z'),
    });
    expect(res.tournament.byPolicy.legacy_a3m.available).toBe(true);
    const family0Holdout = res.tournament.holdoutIds.filter(
      (id) => Number(id.split(':').pop()) < 10
    ).length;
    expect(res.tournament.byPolicy.legacy_a3m.verifiedSuccessRate).toBeCloseTo(
      family0Holdout / res.tournament.holdoutIds.length,
      10
    );
  }, 30000);
});
