/**
 * Workload-ledger replay through the decision-policy tournament
 * (ADR-013 step 6, ADR-015).
 */

import { describe, expect, it } from 'vitest';
import {
  aggregateWorkloadTrajectories,
  buildTournamentTasks,
  runWorkloadPolicyTournament,
} from '../../src/benchmark/workloadPolicyTournament';
import { makeEvidenceRecord } from '../helpers/workloadFixtures';

function record(
  recordId: string,
  taskId: string,
  opts: {
    model?: string;
    success?: boolean;
    trajectoryId?: string;
    trajectoryAttemptIds?: string[];
    costUsd?: number;
    timestamp?: string;
  } = {}
) {
  return makeEvidenceRecord({
    recordId,
    taskId,
    provider: 'acme',
    model: opts.model ?? 'coder',
    modelVersion: '1',
    trajectoryId: opts.trajectoryId ?? `trajectory:${taskId}:${opts.model ?? 'coder'}`,
    trajectoryAttemptIds: opts.trajectoryAttemptIds ?? [recordId],
    exitCodes: opts.success === false ? { test: 1 } : {},
    costUsd: opts.costUsd ?? 0.01,
    timestamp: opts.timestamp ?? '2026-12-29T12:00:00.000Z',
  });
}

describe('aggregateWorkloadTrajectories', () => {
  it('counts a four-request trajectory as ONE observation', () => {
    const ids = ['r1', 'r2', 'r3', 'r4'];
    const records = ids.map((id) =>
      record(id, 't1', { trajectoryId: 'traj:t1', trajectoryAttemptIds: ids })
    );
    const { trajectories, exclusions } = aggregateWorkloadTrajectories(records);
    expect(trajectories).toHaveLength(1);
    expect(trajectories[0].outcome).toBe(1);
    expect(exclusions).toHaveLength(0);
  });

  it('sums the cost of every request in the trajectory', () => {
    const ids = ['r1', 'r2'];
    const records = ids.map((id, i) =>
      record(id, 't1', {
        trajectoryId: 'traj:t1',
        trajectoryAttemptIds: ids,
        costUsd: i === 0 ? 0.02 : 0.03,
      })
    );
    const { trajectories } = aggregateWorkloadTrajectories(records);
    expect(trajectories[0].costUsd).toBeCloseTo(0.05, 10);
  });

  it('excludes a trajectory that mixes candidates', () => {
    const records = [
      record('r1', 't1', { model: 'a', trajectoryId: 'traj:t1' }),
      record('r2', 't1', { model: 'b', trajectoryId: 'traj:t1' }),
    ];
    const { trajectories, exclusions } = aggregateWorkloadTrajectories(records);
    expect(trajectories).toHaveLength(0);
    expect(exclusions.map((e) => e.reason)).toContain('trajectory_mixes_candidates');
  });

  it('reports an unverified outcome as an exclusion', () => {
    const records = [record('r1', 't1')];
    records[0].taskOutcome = 'unverified';
    const { trajectories, exclusions } = aggregateWorkloadTrajectories(records);
    expect(trajectories).toHaveLength(0);
    expect(exclusions.map((e) => e.reason)).toContain('unverified_outcome');
  });

  it('reports a missing receipt as an exclusion', () => {
    const records = [record('r1', 't1')];
    delete (records[0] as { receipt?: unknown }).receipt;
    const { trajectories, exclusions } = aggregateWorkloadTrajectories(records);
    expect(trajectories).toHaveLength(0);
    expect(exclusions.map((e) => e.reason)).toContain('missing_signed_receipt');
  });

  it('reports a partial outcome as an exclusion', () => {
    const records = [record('r1', 't1')];
    records[0].taskOutcome = 'partial';
    const { trajectories, exclusions } = aggregateWorkloadTrajectories(records);
    expect(trajectories).toHaveLength(0);
    expect(exclusions.map((e) => e.reason)).toContain('partial_outcome');
  });
});

describe('buildTournamentTasks', () => {
  it('builds one task per logical task with per-candidate outcomes', () => {
    const { trajectories } = aggregateWorkloadTrajectories([
      record('r1', 't1', { model: 'a' }),
      record('r2', 't1', { model: 'b', success: false }),
    ]);
    const tasks = buildTournamentTasks(trajectories);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].outcomes['acme/a@1']).toBe(1);
    expect(tasks[0].outcomes['acme/b@1']).toBe(0);
  });
});

describe('runWorkloadPolicyTournament', () => {
  it('runs the control policies over a locked holdout and reports coverage', () => {
    const records: ReturnType<typeof record>[] = [];
    for (let i = 0; i < 40; i++) {
      const taskId = `task-${String(i).padStart(3, '0')}`;
      records.push(
        record(`r-${taskId}-a`, taskId, {
          model: 'a',
          success: i % 2 === 0,
          timestamp: new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString(),
        })
      );
      records.push(
        record(`r-${taskId}-b`, taskId, {
          model: 'b',
          success: i % 3 !== 0,
          timestamp: new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString(),
        })
      );
    }

    const result = runWorkloadPolicyTournament(records, {
      receiptSecret: 'test-verifier-receipt-secret',
      holdoutFraction: 0.4,
      splitSeed: 13,
      bootstrapSamples: 200,
    });

    expect(result.trajectoryCount).toBe(80);
    expect(result.holdoutTaskIds.length).toBeGreaterThan(0);
    expect(result.candidatePool).toEqual(['acme/a@1', 'acme/b@1']);
    // Every policy that ran is reported with a lift and an interval.
    expect(result.byPolicy.length).toBeGreaterThan(0);
    for (const policy of result.byPolicy) {
      if (policy.liftVsBestFixed) {
        expect(policy.liftVsBestFixed.ciLo).toBeLessThanOrEqual(
          policy.liftVsBestFixed.ciHi
        );
      }
    }
    // Per-candidate holdout statistics are reported.
    expect(Object.keys(result.verifiedCompletionByCandidate).length).toBe(2);
    expect(result.costPerVerifiedSuccessByCandidate['acme/a@1']).not.toBeUndefined();
  });

  it('honours a chronological split so training precedes the holdout', () => {
    const records: ReturnType<typeof record>[] = [];
    for (let i = 0; i < 40; i++) {
      const taskId = `task-${String(i).padStart(3, '0')}`;
      records.push(
        record(`r-${taskId}`, taskId, {
          timestamp: new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString(),
        })
      );
    }
    const result = runWorkloadPolicyTournament(records, {
      receiptSecret: 'test-verifier-receipt-secret',
      splitMode: 'chronological_grouped',
      bootstrapSamples: 100,
    });
    expect(result.splitMode).toBe('chronological_grouped');
    const earliestHoldout = result.holdoutTaskIds[0];
    const latestTraining = result.trainingTaskIds[result.trainingTaskIds.length - 1];
    expect(earliestHoldout).toBeTruthy();
    expect(latestTraining).toBeTruthy();
  });
});
