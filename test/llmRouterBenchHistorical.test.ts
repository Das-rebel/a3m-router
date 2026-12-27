import { describe, it, expect } from 'vitest';
import {
  buildLlmRouterBenchHistoricalBaseline,
  runLlmRouterBenchTournament,
  type LlmRouterBenchOutcomeRow,
  type LlmRouterBenchTaskRow,
} from '../src/benchmark/llmRouterBenchAdapter';

const DATASET = 'toy';
const SPLIT = 'test';

function outcome(
  model: string,
  taskIndex: number,
  score: number | null,
  runTimestamp: string | null,
  costUsd = 0.01
): LlmRouterBenchOutcomeRow {
  return {
    dataset: DATASET,
    split: SPLIT,
    model,
    taskIndex,
    score,
    costUsd,
    hasPrediction: true,
    runTimestamp,
  };
}

function task(taskIndex: number): LlmRouterBenchTaskRow {
  return {
    dataset: DATASET,
    split: SPLIT,
    taskIndex,
    taskSignature: {
      fingerprint: `fp-${taskIndex}`,
      intent: 'unknown',
      language: 'unknown',
      complexity: 'unknown',
      hasTools: false,
      streaming: false,
      contextTokens: 0,
    },
  } as unknown as LlmRouterBenchTaskRow;
}

describe('LLMRouterBench historical-model baseline', () => {
  it('maps each task to the earliest verified solver before the evaluation moment', () => {
    const rows = [
      outcome('model-a', 0, 1, '2025-01-01T00:00:00.000Z'),
      outcome('model-b', 0, 1, '2025-02-01T00:00:00.000Z'),
      outcome('model-a', 1, 0, '2025-01-01T00:00:00.000Z'),
      outcome('model-b', 1, 0, '2025-02-01T00:00:00.000Z'),
      // latest run in the slice defines the evaluation moment
      outcome('model-c', 0, 1, '2025-03-01T00:00:00.000Z'),
      outcome('model-c', 1, 1, '2025-03-01T00:00:00.000Z'),
    ];
    const baseline = buildLlmRouterBenchHistoricalBaseline(rows, {
      dataset: DATASET,
      split: SPLIT,
    });
    expect(baseline.cutoffIso).toBe('2025-03-01T00:00:00.000Z');
    expect(baseline.candidateIdByTaskId.get(`${DATASET}:${SPLIT}:0`)).toBe(
      'llmrouterbench/model-a@unknown'
    );
    // model-b failed task 1, and model-c only solved it at the cutoff
    expect(baseline.candidateIdByTaskId.get(`${DATASET}:${SPLIT}:1`)).toBeUndefined();
    expect(baseline.unmappedTaskIds).toEqual([`${DATASET}:${SPLIT}:1`]);
    expect(baseline.contributingModels).toEqual(['model-a']);
  });

  it('never treats the evaluation-moment run as historical evidence', () => {
    const rows = [
      outcome('only-model', 0, 1, '2025-05-05T00:00:00.000Z'),
    ];
    const baseline = buildLlmRouterBenchHistoricalBaseline(rows, {
      dataset: DATASET,
      split: SPLIT,
    });
    expect(baseline.candidateIdByTaskId.size).toBe(0);
    expect(baseline.unmappedTaskIds).toHaveLength(1);
  });

  it('ignores rows without a run timestamp (they cannot be ordered historically)', () => {
    const rows = [
      outcome('undated', 0, 1, null),
      outcome('dated', 0, 1, '2025-01-01T00:00:00.000Z'),
      outcome('later', 0, 1, '2025-06-01T00:00:00.000Z'),
    ];
    const baseline = buildLlmRouterBenchHistoricalBaseline(rows, {
      dataset: DATASET,
      split: SPLIT,
    });
    expect(baseline.candidateIdByTaskId.get(`${DATASET}:${SPLIT}:0`)).toBe(
      'llmrouterbench/dated@unknown'
    );
  });

  it('breaks ties deterministically by candidate id', () => {
    const rows = [
      outcome('model-b', 0, 1, '2025-01-01T00:00:00.000Z'),
      outcome('model-a', 0, 1, '2025-01-01T00:00:00.000Z'),
      outcome('model-c', 0, 1, '2025-09-01T00:00:00.000Z'),
    ];
    const baseline = buildLlmRouterBenchHistoricalBaseline(rows, {
      dataset: DATASET,
      split: SPLIT,
    });
    expect(baseline.candidateIdByTaskId.get(`${DATASET}:${SPLIT}:0`)).toBe(
      'llmrouterbench/model-a@unknown'
    );
  });

  it('produces an available historical_model policy in the tournament', async () => {
    const rows = [
      outcome('model-a', 0, 1, '2025-01-01T00:00:00.000Z'),
      outcome('model-b', 0, 1, '2025-02-01T00:00:00.000Z'),
      outcome('model-a', 1, 1, '2025-01-01T00:00:00.000Z'),
      outcome('model-b', 1, 1, '2025-02-01T00:00:00.000Z'),
      outcome('model-a', 2, 0, '2025-01-01T00:00:00.000Z'),
      outcome('model-b', 2, 1, '2025-02-01T00:00:00.000Z'),
    ];
    const tasks = [task(0), task(1), task(2)];
    const result = await runLlmRouterBenchTournament({
      rows,
      tasks,
      dataset: DATASET,
      split: SPLIT,
      repeats: 1,
      nowMs: Date.parse('2025-12-01T00:00:00.000Z'),
      createdAt: '2025-12-01T00:00:00.000Z',
      holdoutFraction: 0.4,
      splitSeed: 13,
    });

    const historical = result.tournament.byPolicy.historical_model;
    expect(historical.available).toBe(true);
    expect(historical.observedTrials).toBeGreaterThan(0);
    expect(result.historicalBaseline.cutoffIso).toBe('2025-02-01T00:00:00.000Z');
    expect(result.historicalBaseline.mappedTasks).toBeGreaterThan(0);
  });

  it('keeps the historical policy unavailable when no run timestamps exist', async () => {
    const rows = [
      outcome('model-a', 0, 1, null),
      outcome('model-b', 0, 1, null),
    ];
    const result = await runLlmRouterBenchTournament({
      rows,
      tasks: [task(0)],
      dataset: DATASET,
      split: SPLIT,
      repeats: 1,
      nowMs: Date.parse('2025-12-01T00:00:00.000Z'),
      createdAt: '2025-12-01T00:00:00.000Z',
    });
    expect(result.tournament.byPolicy.historical_model.available).toBe(false);
    expect(result.historicalBaseline.cutoffIso).toBeNull();
  });
});
