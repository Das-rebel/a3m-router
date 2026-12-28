import { describe, it, expect } from 'vitest';
import {
  combineLlmRouterBenchSlices,
  runLlmRouterBenchTournament,
  type LlmRouterBenchOutcomeRow,
  type LlmRouterBenchTaskRow,
} from '../src/benchmark/llmRouterBenchAdapter';

function outcome(
  dataset: string,
  split: string,
  model: string,
  taskIndex: number,
  score: number | null
): LlmRouterBenchOutcomeRow {
  return {
    dataset,
    split,
    model,
    taskIndex,
    score,
    costUsd: 0.01,
    hasPrediction: true,
    runTimestamp: '2025-01-01T00:00:00.000Z',
  };
}

function task(dataset: string, split: string, taskIndex: number): LlmRouterBenchTaskRow {
  return {
    dataset,
    split,
    taskIndex,
    taskSignature: {
      fingerprint: `fp-${dataset}-${taskIndex}`,
      intent: dataset === 'code' ? 'code' : 'reason',
      language: 'unknown',
      complexity: 'unknown',
      hasTools: false,
      streaming: false,
      contextTokens: 0,
    },
  } as unknown as LlmRouterBenchTaskRow;
}

describe('combineLlmRouterBenchSlices', () => {
  it('merges slices and re-indexes tasks so indices cannot collide', () => {
    const rows = [
      outcome('math', 'test', 'm1', 0, 1),
      outcome('math', 'test', 'm1', 1, 0),
      outcome('code', 'test', 'm1', 0, 1),
      outcome('code', 'test', 'm1', 1, 1),
    ];
    const tasks = [task('math', 'test', 0), task('math', 'test', 1), task('code', 'test', 0), task('code', 'test', 1)];
    const combined = combineLlmRouterBenchSlices(
      rows,
      tasks,
      [
        { dataset: 'math', split: 'test' },
        { dataset: 'code', split: 'test' },
      ],
      { dataset: 'mixed', split: 'test' }
    );

    expect(combined.rows).toHaveLength(4);
    expect(combined.tasks).toHaveLength(4);
    // Every task gets a distinct combined index.
    const indices = combined.tasks.map((t) => t.taskIndex);
    expect(new Set(indices).size).toBe(4);
    // Labels are rewritten.
    expect(combined.rows.every((r) => r.dataset === 'mixed' && r.split === 'test')).toBe(true);
    expect(combined.tasks.every((t) => t.dataset === 'mixed' && t.split === 'test')).toBe(true);
    // Scores survive the remap: the math task that failed stays failed.
    const failed = combined.rows.filter((r) => r.score === 0);
    expect(failed).toHaveLength(1);
    expect(combined.tasks.find((t) => t.taskIndex === failed[0].taskIndex)?.taskSignature.intent).toBe(
      'reason'
    );
  });

  it('excludes slices that were not requested', () => {
    const rows = [outcome('math', 'test', 'm1', 0, 1), outcome('code', 'test', 'm1', 0, 1)];
    const tasks = [task('math', 'test', 0), task('code', 'test', 0)];
    const combined = combineLlmRouterBenchSlices(
      rows,
      tasks,
      [{ dataset: 'math', split: 'test' }],
      { dataset: 'mixed', split: 'test' }
    );
    expect(combined.rows).toHaveLength(1);
    expect(combined.tasks).toHaveLength(1);
  });

  it('preserves the task signature so evidence retrieval can tell the slices apart', () => {
    const rows = [outcome('math', 'test', 'm1', 0, 1), outcome('code', 'test', 'm1', 0, 1)];
    const tasks = [task('math', 'test', 0), task('code', 'test', 0)];
    const combined = combineLlmRouterBenchSlices(
      rows,
      tasks,
      [
        { dataset: 'math', split: 'test' },
        { dataset: 'code', split: 'test' },
      ],
      { dataset: 'mixed', split: 'test' }
    );
    const intents = combined.tasks.map((t) => t.taskSignature.intent).sort();
    expect(intents).toEqual(['code', 'reason']);
    const fingerprints = combined.tasks.map((t) => t.taskSignature.fingerprint);
    expect(new Set(fingerprints).size).toBe(2);
  });

  it('runs a tournament over the combined pool', async () => {
    const rows = [
      outcome('math', 'test', 'm1', 0, 1),
      outcome('math', 'test', 'm1', 1, 1),
      outcome('math', 'test', 'm2', 0, 0),
      outcome('math', 'test', 'm2', 1, 0),
      outcome('code', 'test', 'm1', 0, 0),
      outcome('code', 'test', 'm1', 1, 0),
      outcome('code', 'test', 'm2', 0, 1),
      outcome('code', 'test', 'm2', 1, 1),
    ];
    const tasks = [
      task('math', 'test', 0),
      task('math', 'test', 1),
      task('code', 'test', 0),
      task('code', 'test', 1),
    ];
    const result = await runLlmRouterBenchTournament({
      rows,
      tasks,
      dataset: 'math',
      split: 'test',
      combineSlices: [{ dataset: 'code', split: 'test' }],
      repeats: 1,
      nowMs: Date.parse('2025-12-01T00:00:00.000Z'),
      createdAt: '2025-12-01T00:00:00.000Z',
    });
    expect(result.summary.taskCount).toBe(4);
    expect(result.tournament.byPolicy.global_baseline.available).toBe(true);
  });
});
