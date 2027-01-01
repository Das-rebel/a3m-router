/**
 * Grouped and chronological holdout splits (ADR-011 benchmark protocol).
 */

import { describe, expect, it } from 'vitest';
import {
  defaultTaskGroupKey,
  splitGroupedHoldout,
  type GroupedSplitTask,
} from '../../src/benchmark/groupedHoldoutSplit';

interface Task extends GroupedSplitTask {
  group?: string;
  ts?: string;
}

/**
 * `groups` contiguous time blocks: block g covers tasks [g*block, (g+1)*block).
 * Contiguous blocks are what makes "training precedes holdout in time" a
 * meaningful property of a chronological split.
 */
function makeTasks(n: number, groups = 1): Task[] {
  const tasks: Task[] = [];
  const block = Math.max(1, Math.ceil(n / groups));
  for (let i = 0; i < n; i++) {
    const g = Math.min(groups - 1, Math.floor(i / block));
    tasks.push({
      taskId: `src${g}:task-${String(i).padStart(3, '0')}`,
      group: `src${g}`,
      ts: new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString(),
    });
  }
  return tasks;
}

describe('splitGroupedHoldout', () => {
  it('never separates tasks that share a group', () => {
    const tasks = makeTasks(40, 8);
    const split = splitGroupedHoldout(tasks, {
      holdoutFraction: 0.4,
      splitSeed: 13,
      groupKeyOf: (t) => t.group!,
    });
    const holdoutGroups = new Set(split.holdoutGroups);
    const trainingGroups = new Set(split.trainingGroups);
    for (const g of holdoutGroups) {
      expect(trainingGroups.has(g)).toBe(false);
    }
    expect(split.holdout.length + split.training.length).toBe(40);
    expect(split.holdout.length).toBeGreaterThan(0);
    expect(split.training.length).toBeGreaterThan(0);
  });

  it('is deterministic for a given seed', () => {
    const tasks = makeTasks(40, 8);
    const a = splitGroupedHoldout(tasks, { holdoutFraction: 0.4, splitSeed: 13 });
    const b = splitGroupedHoldout(tasks, { holdoutFraction: 0.4, splitSeed: 13 });
    expect(a.holdoutIds).toEqual(b.holdoutIds);
    expect(a.holdoutHash).toBe(b.holdoutHash);
  });

  it('changes the split for a different seed', () => {
    const tasks = makeTasks(40, 8);
    const a = splitGroupedHoldout(tasks, { holdoutFraction: 0.4, splitSeed: 13 });
    const b = splitGroupedHoldout(tasks, { holdoutFraction: 0.4, splitSeed: 99 });
    expect(a.holdoutHash).not.toBe(b.holdoutHash);
  });

  it('places the newest tasks in the holdout under a chronological split', () => {
    const tasks = makeTasks(40, 8);
    const split = splitGroupedHoldout(tasks, {
      holdoutFraction: 0.4,
      splitSeed: 13,
      mode: 'chronological_grouped',
      groupKeyOf: (t) => t.group!,
      chronologicalKeyOf: (t) => t.ts,
    });
    const latestTraining = Math.max(
      ...split.training.map((t) => Date.parse(t.ts!))
    );
    const earliestHoldout = Math.min(
      ...split.holdout.map((t) => Date.parse(t.ts!))
    );
    // Training precedes holdout in time: no training task is newer than the
    // oldest holdout task.
    expect(latestTraining).toBeLessThan(earliestHoldout);
  });

  it('falls back to a within-group split for a single-group corpus', () => {
    const tasks = makeTasks(20, 1);
    const split = splitGroupedHoldout(tasks, {
      holdoutFraction: 0.4,
      splitSeed: 13,
      groupKeyOf: () => 'only',
    });
    expect(split.holdout.length).toBeGreaterThan(0);
    expect(split.training.length).toBeGreaterThan(0);
    expect(split.holdout.length + split.training.length).toBe(20);
  });

  it('returns empty sides for an empty corpus', () => {
    const split = splitGroupedHoldout([] as Task[], {});
    expect(split.holdout).toEqual([]);
    expect(split.training).toEqual([]);
  });
});

describe('defaultTaskGroupKey', () => {
  it('splits on unambiguous source separators only', () => {
    expect(defaultTaskGroupKey('src1:task-001')).toBe('src1');
    expect(defaultTaskGroupKey('src1#task-001')).toBe('src1');
    expect(defaultTaskGroupKey('t-000')).toBe('t-000');
    expect(defaultTaskGroupKey('')).toBe('<unknown>');
  });
});
