/**
 * Hierarchical execution identity and strategy-level accounting (ADR-013).
 */

import { describe, expect, it } from 'vitest';
import {
  createDecisionId,
  createStrategyRunId,
  createTaskRunId,
  strategyAttribution,
  summarizeStrategyRun,
  type CandidateTrajectoryOutcome,
} from '../../src/learning/executionIdentity';

function traj(
  candidateId: string,
  overrides: Partial<CandidateTrajectoryOutcome> = {}
): CandidateTrajectoryOutcome {
  return {
    trajectoryId: `traj:${candidateId}`,
    candidateId,
    succeeded: false,
    costUsd: 0.01,
    durationMs: 1000,
    attempts: 1,
    ...overrides,
  };
}

describe('execution identity constructors', () => {
  it('builds a stable hierarchy', () => {
    const taskRunId = createTaskRunId('t1');
    const strategyRunId = createStrategyRunId(taskRunId, 'stage_controller@1', 'single');
    const decisionId = createDecisionId(strategyRunId, 1);
    expect(taskRunId).toBe('taskrun:t1');
    expect(strategyRunId).toContain('taskrun:t1');
    expect(strategyRunId).toContain('stage_controller@1');
    expect(decisionId).toContain(strategyRunId);
  });
});

describe('strategy run summarisation', () => {
  it('credits a multi-model strategy only through its own trajectories', () => {
    const outcome = summarizeStrategyRun({
      taskRunId: 'taskrun:t1',
      strategyRunId: 'strategyrun:x',
      policyId: 'stage_controller@1',
      strategyId: 'sequential_fallback',
      trajectories: [
        traj('acme/plan@1', { succeeded: true, attempts: 1, step: 'plan' }),
        traj('acme/code@1', { succeeded: true, attempts: 3, step: 'act' }),
        traj('acme/verify@1', { succeeded: true, attempts: 1, step: 'verify' }),
      ],
      finalStep: 'verify',
    });

    expect(outcome.taskCompleted).toBe(true);
    expect(outcome.totalAttempts).toBe(5);
    // The final verifier is identified, but it is not credited with the whole
    // strategy's success.
    expect(outcome.finalCandidateId).toBe('acme/verify@1');
    expect(outcome.candidates.find((c) => c.candidateId === 'acme/plan@1')!.succeeded).toBe(
      true
    );
  });

  it('reports the task as incomplete when no trajectory verified', () => {
    const outcome = summarizeStrategyRun({
      taskRunId: 'taskrun:t1',
      strategyRunId: 'strategyrun:x',
      policyId: 'p',
      strategyId: 's',
      trajectories: [
        traj('acme/a@1', { succeeded: false }),
        traj('acme/b@1', { succeeded: false }),
      ],
    });
    expect(outcome.taskCompleted).toBe(false);
  });

  it('returns null total cost when any trajectory cost is unknown', () => {
    const outcome = summarizeStrategyRun({
      taskRunId: 'taskrun:t1',
      strategyRunId: 'strategyrun:x',
      policyId: 'p',
      strategyId: 's',
      trajectories: [
        traj('acme/a@1', { costUsd: 0.02 }),
        traj('acme/b@1', { costUsd: null }),
      ],
    });
    expect(outcome.totalCostUsd).toBeNull();
  });

  it('sums cost and duration when everything is known', () => {
    const outcome = summarizeStrategyRun({
      taskRunId: 'taskrun:t1',
      strategyRunId: 'strategyrun:x',
      policyId: 'p',
      strategyId: 's',
      trajectories: [
        traj('acme/a@1', { costUsd: 0.02, durationMs: 500 }),
        traj('acme/b@1', { costUsd: 0.03, durationMs: 700 }),
      ],
    });
    expect(outcome.totalCostUsd).toBeCloseTo(0.05, 10);
    expect(outcome.totalDurationMs).toBe(1200);
  });

  it('never counts a provider call as a completed task', () => {
    const outcome = summarizeStrategyRun({
      taskRunId: 'taskrun:t1',
      strategyRunId: 'strategyrun:x',
      policyId: 'p',
      strategyId: 's',
      trajectories: [traj('acme/a@1', { attempts: 7, succeeded: false })],
    });
    expect(outcome.totalAttempts).toBe(7);
    expect(outcome.taskCompleted).toBe(false);
  });
});

describe('strategy attribution', () => {
  it('weights each candidate by its share of provider calls', () => {
    const outcome = summarizeStrategyRun({
      taskRunId: 'taskrun:t1',
      strategyRunId: 'strategyrun:x',
      policyId: 'p',
      strategyId: 's',
      trajectories: [
        traj('acme/a@1', { attempts: 3 }),
        traj('acme/b@1', { attempts: 1 }),
      ],
    });
    const weights = strategyAttribution(outcome);
    expect(weights['acme/a@1']).toBeCloseTo(0.75, 10);
    expect(weights['acme/b@1']).toBeCloseTo(0.25, 10);
  });

  it('is safe for an empty strategy', () => {
    const outcome = summarizeStrategyRun({
      taskRunId: 'taskrun:t1',
      strategyRunId: 'strategyrun:x',
      policyId: 'p',
      strategyId: 's',
      trajectories: [],
    });
    expect(strategyAttribution(outcome)).toEqual({});
  });
});
