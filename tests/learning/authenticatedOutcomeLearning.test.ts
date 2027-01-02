/**
 * Durable posterior learning from authenticated outcomes (ADR-011 P1).
 */

import { describe, expect, it } from 'vitest';
import {
  AUTHENTICATED_OUTCOME_SCHEMA_VERSION,
  applyAuthenticatedOutcomeLearning,
  exportLearningProjectionState,
  learningEventsFromWorkloadEvidence,
  restoreLearningProjectionState,
} from '../../src/learning/authenticatedOutcomeLearning';
import { LearningProjection } from '../../src/learning/learningProjection';
import { PosteriorStore, posteriorKey } from '../../src/decision/posteriorStore';
import {
  TEST_SECRET,
  makeEvidenceRecord,
  makeUnverifiedRecord,
} from '../helpers/workloadFixtures';

function projection() {
  return new LearningProjection();
}

function successRecord(recordId = 'r1', taskId = 't1') {
  return makeEvidenceRecord({
    recordId,
    taskId,
    provider: 'acme',
    model: 'coder',
    modelVersion: '1',
  });
}

function failureRecord(recordId = 'r2', taskId = 't2') {
  return makeEvidenceRecord({
    recordId,
    taskId,
    provider: 'acme',
    model: 'coder',
    modelVersion: '1',
    exitCodes: { test: 1 },
  });
}

describe('learningEventsFromWorkloadEvidence', () => {
  it('converts an authenticated success record into a deterministic verification event', () => {
    const record = successRecord();
    const result = learningEventsFromWorkloadEvidence([record], { receiptSecret: TEST_SECRET });
    expect(AUTHENTICATED_OUTCOME_SCHEMA_VERSION).toBe('authenticated-outcome-learning-v1');
    expect(result.rejected).toEqual([]);
    expect(result.unverified).toBe(0);
    expect(result.events).toHaveLength(1);
    const e = result.events[0];
    expect(e.type).toBe('verification_completed');
    expect(e.eventId).toBe(`authenticated:trajectory:${record.taskId}:${record.trajectoryId}:verification`);
    expect(e.requestId).toBe(`workload:${record.taskId}:${record.trajectoryId}`);
    expect(e.attemptId).toBe(`trajectory:${record.taskId}:${record.trajectoryId}`);
    expect(e.taskNiche).toEqual({ coding: 1 });
    expect(e.provider).toBe('acme');
    expect(e.model).toBe('coder');
    expect(e.modelVersion).toBe('1');
    expect(e.taskOutcome).toBe('success');
    expect(e.verifierId).toBe(record.verification.verifierId);
    expect(e.verifierVersion).toBe(record.verification.verifierVersion);
    expect(e.verifierScore).toBe(1);
    expect(e.verifierReliability).toBe(1);
    expect(e.evidenceStatus).toBe('observed');
    expect(e.evidenceReferences).toEqual(
      [record.verification.receiptId, record.verification.receiptDigest, record.recordId].filter(Boolean)
    );
    expect(e.timestamp).toBe(record.verification.timestamp);
  });

  it('emits ONE event for a multi-request trajectory (4 requests -> 1 quality observation)', () => {
    // Four requests of the same candidate for the same task, sharing one
    // trajectory and one signed receipt. They must produce ONE quality event.
    const recordIds = ['t1-r1', 't1-r2', 't1-r3', 't1-r4'];
    const records = recordIds.map((rid) =>
      makeEvidenceRecord({
        recordId: rid,
        taskId: 't1',
        provider: 'acme',
        model: 'coder',
        modelVersion: '1',
        trajectoryId: 'traj:t1:coder',
        trajectoryAttemptIds: recordIds,
        receiptId: 'receipt:t1:coder',
      })
    );
    const result = learningEventsFromWorkloadEvidence(records, { receiptSecret: TEST_SECRET });
    expect(result.events).toHaveLength(1);
    expect(result.events[0].taskOutcome).toBe('success');
    expect(result.events[0].verifierScore).toBe(1);
    // all four attempts are referenced in the evidence
    for (const rid of recordIds) {
      expect(result.events[0].evidenceReferences).toContain(rid);
    }
  });
  
  it('rejects a trajectory with contradictory task outcomes', () => {
    const recordIds = ['t1-r1', 't1-r2'];
    const records = recordIds.map((rid, i) =>
      makeEvidenceRecord({
        recordId: rid,
        taskId: 't1',
        provider: 'acme',
        model: 'coder',
        modelVersion: '1',
        trajectoryId: 'traj:t1:contradiction',
        trajectoryAttemptIds: recordIds,
        receiptId: 'receipt:t1:contradiction',
        exitCodes: i === 0 ? {} : { test: 1 },
      })
    );
    const result = learningEventsFromWorkloadEvidence(records, { receiptSecret: TEST_SECRET });
    expect(result.events).toEqual([]);
    expect(result.rejected.map((r) => r.reasons.join(' ')).join(' | ')).toContain('contradictory');
  });

  it('records score 0 for a verified failure', () => {
    const result = learningEventsFromWorkloadEvidence([failureRecord()], {
      receiptSecret: TEST_SECRET,
    });
    expect(result.events).toHaveLength(1);
    expect(result.events[0].taskOutcome).toBe('failure');
    expect(result.events[0].verifierScore).toBe(0);
  });

  it('produces no event for an unverified outcome', () => {
    const rec = makeUnverifiedRecord('u1', 't1', 'acme', 'coder', '1');
    const result = learningEventsFromWorkloadEvidence([rec], { receiptSecret: TEST_SECRET });
    expect(result.events).toEqual([]);
    expect(result.unverified).toBe(1);
    expect(result.rejected).toEqual([]);
  });

  it('rejects a record with a forged receipt and produces no event', () => {
    const forged = makeEvidenceRecord({
      recordId: 'forged',
      taskId: 't1',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      secret: 'wrong-secret',
    });
    const result = learningEventsFromWorkloadEvidence([forged], { receiptSecret: TEST_SECRET });
    expect(result.events).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].recordId).toBe('forged');
    expect(result.rejected[0].reasons.join(' ')).toContain('signature');
  });

  it('rejects a record whose contract is unknown', () => {
    const rec = { ...successRecord(), contractId: 'unknown/contract' };
    const result = learningEventsFromWorkloadEvidence([rec as never], {
      receiptSecret: TEST_SECRET,
    });
    expect(result.events).toEqual([]);
    expect(result.rejected[0].reasons.join(' ')).toContain('unknown contract');
  });

  it('never includes prompt or completion content in the event', () => {
    const record = successRecord();
    const result = learningEventsFromWorkloadEvidence([record], { receiptSecret: TEST_SECRET });
    const json = JSON.stringify(result.events[0]);
    expect(json).not.toContain('prompt');
    expect(json).not.toContain('completion');
  });

  it('requires a receipt secret', () => {
    expect(() =>
      learningEventsFromWorkloadEvidence([successRecord()], { receiptSecret: '' })
    ).toThrow(/secret is required/);
  });
});

describe('applyAuthenticatedOutcomeLearning', () => {
  it('updates the posterior quality estimate from authenticated success', () => {
    const proj = projection();
    const res = applyAuthenticatedOutcomeLearning(proj, [successRecord()], {
      receiptSecret: TEST_SECRET,
    });
    expect(res.applied).toBe(1);
    expect(res.duplicates).toBe(0);
    const key = posteriorKey('acme/coder@1', 'coding');
    const state = proj.store.getQuality(key);
    expect(state).toBeDefined();
    expect(state!.alpha).toBeGreaterThan(1);
    expect(state!.beta).toBe(1);
  });

  it('updates the posterior quality estimate from authenticated failure (beta grows)', () => {
    const proj = projection();
    applyAuthenticatedOutcomeLearning(proj, [failureRecord()], {
      receiptSecret: TEST_SECRET,
    });
    const key = posteriorKey('acme/coder@1', 'coding');
    const state = proj.store.getQuality(key);
    expect(state!.beta).toBeGreaterThan(1);
    expect(state!.alpha).toBe(1);
  });

  it('counts a 4-request trajectory as ONE posterior update, not four', () => {
    const proj = projection();
    const recordIds = ['t1-r1', 't1-r2', 't1-r3', 't1-r4'];
    const records = recordIds.map((rid) =>
      makeEvidenceRecord({
        recordId: rid,
        taskId: 't1',
        provider: 'acme',
        model: 'coder',
        modelVersion: '1',
        trajectoryId: 'traj:t1:coder',
        trajectoryAttemptIds: recordIds,
        receiptId: 'receipt:t1:coder',
      })
    );
    const res = applyAuthenticatedOutcomeLearning(proj, records, {
      receiptSecret: TEST_SECRET,
    });
    expect(res.applied).toBe(1);
    const state = proj.store.getQuality(posteriorKey('acme/coder@1', 'coding'))!;
    // prior alpha=1, beta=1; ONE success -> alpha=2, beta=1 (not alpha=5)
    expect(state.alpha).toBe(2);
    expect(state.beta).toBe(1);
  });

  it('does not learn from an unverified outcome', () => {
    const proj = projection();
    const rec = makeUnverifiedRecord('u1', 't1', 'acme', 'coder', '1');
    const res = applyAuthenticatedOutcomeLearning(proj, [rec], {
      receiptSecret: TEST_SECRET,
    });
    expect(res.applied).toBe(0);
    expect(res.unverified).toBe(1);
    const state = proj.store.getQuality(posteriorKey('acme/coder@1', 'coding'));
    expect(state.alpha).toBe(1);
    expect(state.beta).toBe(1);
  });

  it('does not learn from a forged receipt', () => {
    const proj = projection();
    const forged = makeEvidenceRecord({
      recordId: 'forged',
      taskId: 't1',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      secret: 'wrong-secret',
    });
    const res = applyAuthenticatedOutcomeLearning(proj, [forged], {
      receiptSecret: TEST_SECRET,
    });
    expect(res.applied).toBe(0);
    expect(res.rejected).toHaveLength(1);
    const state = proj.store.getQuality(posteriorKey('acme/coder@1', 'coding'));
    expect(state.alpha).toBe(1);
    expect(state.beta).toBe(1);
  });

  it('is idempotent: applying the same evidence twice does not double-count', () => {
    const proj = projection();
    const rec = successRecord();
    const first = applyAuthenticatedOutcomeLearning(proj, [rec], {
      receiptSecret: TEST_SECRET,
    });
    expect(first.applied).toBe(1);
    const afterFirst = proj.store.getQuality(posteriorKey('acme/coder@1', 'coding'))!;

    const second = applyAuthenticatedOutcomeLearning(proj, [rec], {
      receiptSecret: TEST_SECRET,
    });
    expect(second.applied).toBe(0);
    expect(second.duplicates).toBe(1);
    const afterSecond = proj.store.getQuality(posteriorKey('acme/coder@1', 'coding'))!;
    expect(afterSecond.alpha).toBe(afterFirst.alpha);
    expect(afterSecond.beta).toBe(afterFirst.beta);
  });

  it('applies mixed evidence and reports per-record results', () => {
    const proj = projection();
    const res = applyAuthenticatedOutcomeLearning(
      proj,
      [successRecord('a', 't1'), failureRecord('b', 't2')],
      { receiptSecret: TEST_SECRET }
    );
    expect(res.applied).toBe(2);
    const state = proj.store.getQuality(posteriorKey('acme/coder@1', 'coding'))!;
    expect(state.alpha).toBe(2); // 1 prior + 1 success
    expect(state.beta).toBe(2); // 1 prior + 1 failure
    expect(res.results.map((r) => r.status)).toEqual(['applied', 'applied']);
  });
});

describe('durable posterior state snapshots', () => {
  it('exports and restores the projection posterior state', () => {
    const projA = projection();
    applyAuthenticatedOutcomeLearning(projA, [successRecord()], {
      receiptSecret: TEST_SECRET,
    });
    const state = exportLearningProjectionState(projA);
    expect(state.schemaVersion).toBeTruthy();
    const qualityKeys = Object.keys(state.quality);
    expect(qualityKeys.length).toBeGreaterThan(0);

    const projB = projection();
    const restored = restoreLearningProjectionState(projB, state);
    expect(restored).toBeGreaterThan(0);
    expect(projB.store.exportState()).toEqual(projA.store.exportState());
  });

  it('rejects an unknown posterior state schema version', () => {
    const store = new PosteriorStore();
    const state = store.exportState() as { schemaVersion: string };
    expect(() =>
      store.importState({ ...state, schemaVersion: 'posterior-state-v999' })
    ).toThrow(/Unsupported posterior state schemaVersion/);
  });

  it('copies state on import so the caller cannot mutate the store', () => {
    const store = new PosteriorStore();
    const key = posteriorKey('acme/coder@1', 'coding');
    store.importState({
      schemaVersion: new PosteriorStore().exportState().schemaVersion,
      quality: { [key]: { alpha: 3, beta: 2 } },
      transport: {},
      latency: {},
      cost: {},
    });
    const before = store.getQuality(key)!.alpha;
    const snapshot = store.exportState();
    snapshot.quality[key].alpha = 999;
    expect(store.getQuality(key)!.alpha).toBe(before);
  });
});
