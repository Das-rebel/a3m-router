/**
 * Direct task-success estimation with hierarchical shrinkage (ADR-011 P1).
 */

import { describe, expect, it } from 'vitest';
import {
  TASK_SUCCESS_ESTIMATOR_SCHEMA_VERSION,
  estimateCandidateSuccess,
  estimateTaskSuccess,
  observationsFromWorkloadEvidence,
  successEstimatesFromWorkloadEvidence,
  type TaskSuccessObservation,
} from '../../src/learning/taskSuccessEstimator';
import {
  TEST_SECRET,
  makeEvidenceRecord,
  makeUnverifiedRecord,
} from '../helpers/workloadFixtures';

function obs(
  candidateId: string,
  outcome: 'success' | 'failure',
  taskFamily = 'coding',
  timestamp = '2026-12-29T12:00:00.000Z'
): TaskSuccessObservation {
  const [provider, rest] = candidateId.split('/');
  const at = rest.lastIndexOf('@');
  return {
    candidateId,
    provider,
    model: rest.slice(0, at),
    modelVersion: rest.slice(at + 1),
    taskFamily,
    outcome,
    verifierId: 'workload-coding-verifier',
    verifierVersion: '1',
    timestamp,
  };
}

describe('observationsFromWorkloadEvidence', () => {
  it('converts authenticated success/failure records into observations', () => {
    const success = makeEvidenceRecord({
      recordId: 'r1',
      taskId: 't1',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
    });
    const failure = makeEvidenceRecord({
      recordId: 'r2',
      taskId: 't2',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      exitCodes: { test: 1 },
    });
    const out = observationsFromWorkloadEvidence([success, failure], {
      receiptSecret: TEST_SECRET,
    });
    expect(out.rejected).toEqual([]);
    expect(out.observations).toHaveLength(2);
    expect(out.observations[0].candidateId).toBe('acme/coder@1');
    expect(out.observations[0].outcome).toBe('success');
    expect(out.observations[1].outcome).toBe('failure');
    expect(out.observations[0].taskFamily).toBe('coding');
  });

  it('excludes unverified outcomes and forged receipts', () => {
    const unverified = makeUnverifiedRecord('u1', 't1', 'acme', 'coder', '1');
    const forged = makeEvidenceRecord({
      recordId: 'forged',
      taskId: 't2',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      secret: 'wrong-secret',
    });
    const out = observationsFromWorkloadEvidence([unverified, forged], {
      receiptSecret: TEST_SECRET,
    });
    expect(out.observations).toEqual([]);
    expect(out.unverified).toBe(1);
    expect(out.rejected).toHaveLength(1);
    expect(out.rejected[0].reasons.join(' ')).toContain('signature');
  });

  it('requires a receipt secret', () => {
    expect(() => observationsFromWorkloadEvidence([], { receiptSecret: '' })).toThrow(
      /secret is required/
    );
  });
});

describe('estimateTaskSuccess (hierarchical shrinkage)', () => {
  const observations: TaskSuccessObservation[] = [
    ...Array.from({ length: 8 }, () => obs('acme/a@1', 'success')),
    ...Array.from({ length: 2 }, () => obs('acme/a@1', 'failure')),
    ...Array.from({ length: 2 }, () => obs('acme/b@1', 'success')),
    ...Array.from({ length: 8 }, () => obs('acme/b@1', 'failure')),
  ];

  it('declares its schema version', () => {
    expect(TASK_SUCCESS_ESTIMATOR_SCHEMA_VERSION).toBe('task-success-estimator-v1');
  });

  it('uses exact candidate + family evidence first and shrinks toward the family prior', () => {
    const estimates = estimateTaskSuccess(observations);
    const a = estimates.find((e) => e.candidateId === 'acme/a@1')!;
    // family counts: 10 success, 10 failure -> prior mean = (1+10)/(2+20) = 0.5
    // exact: 8 success, 2 failure, priorWeight default 4
    // alpha = 1 + 4*0.5 + 8 = 11 ; beta = 1 + 4*0.5 + 2 = 5
    expect(a.evidenceLevel).toBe('exact');
    expect(a.usesBroadPrior).toBe(false);
    expect(a.alpha).toBeCloseTo(11, 10);
    expect(a.beta).toBeCloseTo(5, 10);
    expect(a.point).toBeCloseTo(11 / 16, 10);
    expect(a.lowerBound!).toBeLessThan(a.point!);
    expect(a.upperBound!).toBeGreaterThan(a.point!);
    expect(a.exact).toEqual({ successes: 8, failures: 2 });
    expect(a.candidate).toEqual({ successes: 8, failures: 2 });
    expect(a.family).toEqual({ successes: 10, failures: 10 });
    expect(a.modelVersionKnown).toBe(true);

    const b = estimates.find((e) => e.candidateId === 'acme/b@1')!;
    expect(b.alpha).toBeCloseTo(5, 10);
    expect(b.beta).toBeCloseTo(11, 10);
    expect(b.point).toBeCloseTo(5 / 16, 10);
    expect(a.point!).toBeGreaterThan(b.point!);
  });

  it('falls back to candidate-level evidence when the task family has no exact evidence', () => {
    const obsList: TaskSuccessObservation[] = [
      ...Array.from({ length: 2 }, () => obs('acme/c@1', 'success', 'math')),
      obs('acme/c@1', 'failure', 'math'),
    ];
    const estimates = estimateTaskSuccess(obsList, { taskFamily: 'coding' });
    const c = estimates.find((e) => e.candidateId === 'acme/c@1')!;
    expect(c.evidenceLevel).toBe('candidate');
    expect(c.usesBroadPrior).toBe(false);
    expect(c.exact).toEqual({ successes: 0, failures: 0 });
    expect(c.candidate).toEqual({ successes: 2, failures: 1 });
    expect(c.alpha).toBeCloseTo(3, 10); // 1 + 2
    expect(c.beta).toBeCloseTo(2, 10); // 1 + 1
    expect(c.point).toBeCloseTo(3 / 5, 10);
  });

  it('falls back to a clearly labelled broad prior when only other candidates have family evidence', () => {
    const estimates = estimateTaskSuccess(observations, {
      candidates: ['acme/new@1'],
    });
    const fresh = estimates.find((e) => e.candidateId === 'acme/new@1')!;
    expect(fresh.evidenceLevel).toBe('broad_prior');
    expect(fresh.usesBroadPrior).toBe(true);
    expect(fresh.exact).toEqual({ successes: 0, failures: 0 });
    expect(fresh.candidate).toEqual({ successes: 0, failures: 0 });
    expect(fresh.family).toEqual({ successes: 10, failures: 10 });
    // broad prior uses family counts only
    expect(fresh.alpha).toBeCloseTo(11, 10); // 1 + 10
    expect(fresh.beta).toBeCloseTo(11, 10); // 1 + 10
  });

  it('returns nulls and unavailable when there is no evidence at all', () => {
    const estimates = estimateTaskSuccess([], { candidates: ['acme/new@1'] });
    expect(estimates).toHaveLength(1);
    const e = estimates[0];
    expect(e.evidenceLevel).toBe('unavailable');
    expect(e.usesBroadPrior).toBe(false);
    expect(e.point).toBeNull();
    expect(e.lowerBound).toBeNull();
    expect(e.upperBound).toBeNull();
    expect(e.latestObservationAt).toBeNull();
  });

  it('unknown model versions do not inherit a known version reputation', () => {
    const estimates = estimateTaskSuccess(observations, {
      candidates: ['acme/a@unknown'],
    });
    const unknown = estimates.find((e) => e.candidateId === 'acme/a@unknown')!;
    expect(unknown.modelVersionKnown).toBe(false);
    // no exact or candidate evidence for the @unknown key: only a broad prior
    expect(unknown.evidenceLevel).toBe('broad_prior');
    expect(unknown.exact).toEqual({ successes: 0, failures: 0 });
    expect(unknown.candidate).toEqual({ successes: 0, failures: 0 });
    // and it does not equal the known version's estimate
    const known = estimates.find((e) => e.candidateId === 'acme/a@1')!;
    expect(unknown.point).not.toBe(known.point);
  });

  it('keeps dimensions separate: transport usability is not part of the success estimate', () => {
    // The estimator only takes task outcome observations; there is no
    // transport/usability input at all, so they cannot be multiplied in.
    const e = estimateTaskSuccess(observations)[0];
    expect(Object.keys(e)).not.toContain('transportReliability');
    expect(Object.keys(e)).not.toContain('responseUsability');
    expect(Object.keys(e)).not.toContain('cost');
  });

  it('reports the latest observation timestamp used', () => {
    const obsList = [
      obs('acme/a@1', 'success', 'coding', '2026-12-01T00:00:00.000Z'),
      obs('acme/a@1', 'failure', 'coding', '2026-12-05T00:00:00.000Z'),
      obs('acme/b@1', 'success', 'coding', '2026-12-09T00:00:00.000Z'),
    ];
    const estimates = estimateTaskSuccess(obsList);
    const a = estimates.find((e) => e.candidateId === 'acme/a@1')!;
    expect(a.latestObservationAt).toBe('2026-12-05T00:00:00.000Z');
  });

  it('is deterministic', () => {
    const a = estimateTaskSuccess(observations);
    const b = estimateTaskSuccess(observations);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('estimateCandidateSuccess returns the estimate for one candidate, even if unobserved', () => {
    const e = estimateCandidateSuccess(observations, 'acme/b@1');
    expect(e.candidateId).toBe('acme/b@1');
    expect(e.evidenceLevel).toBe('exact');
    const unknown = estimateCandidateSuccess(observations, 'acme/zzz@1');
    expect(unknown.evidenceLevel).toBe('broad_prior');
  });
});


describe('successEstimatesFromWorkloadEvidence', () => {
  it('returns conservative lower-bound estimates per candidate from authenticated evidence', () => {
    const records = [
      ...Array.from({ length: 8 }, (_, i) =>
        makeEvidenceRecord({ recordId: `a-s${i}`, taskId: `ta${i}`, provider: 'acme', model: 'a', modelVersion: '1' })
      ),
      ...Array.from({ length: 2 }, (_, i) =>
        makeEvidenceRecord({ recordId: `a-f${i}`, taskId: `taf${i}`, provider: 'acme', model: 'a', modelVersion: '1', exitCodes: { test: 1 } })
      ),
      ...Array.from({ length: 2 }, (_, i) =>
        makeEvidenceRecord({ recordId: `b-s${i}`, taskId: `tb${i}`, provider: 'acme', model: 'b', modelVersion: '1' })
      ),
      ...Array.from({ length: 8 }, (_, i) =>
        makeEvidenceRecord({ recordId: `b-f${i}`, taskId: `tbf${i}`, provider: 'acme', model: 'b', modelVersion: '1', exitCodes: { test: 1 } })
      ),
    ];
    const res = successEstimatesFromWorkloadEvidence(records, {
      receiptSecret: TEST_SECRET,
      candidates: ['acme/a@1', 'acme/b@1', 'acme/unobserved@1'],
    });
    expect(res.rejected).toEqual([]);
    expect(res.unverified).toBe(0);
    expect(res.estimates['acme/a@1']).not.toBeNull();
    expect(res.estimates['acme/b@1']).not.toBeNull();
    expect(res.estimates['acme/a@1']!).toBeGreaterThan(res.estimates['acme/b@1']!);
    // Lower bound (conservative), not the point estimate
    const detailA = res.details.find((d) => d.candidateId === 'acme/a@1')!;
    expect(res.estimates['acme/a@1']).toBe(detailA.lowerBound);
    expect(res.estimates['acme/a@1']!).toBeLessThan(detailA.point!);
    // A candidate with no evidence only gets a broad prior and is reported as null
    const unobserved = res.details.find((d) => d.candidateId === 'acme/unobserved@1')!;
    expect(unobserved.evidenceLevel).toBe('broad_prior');
    expect(res.estimates['acme/unobserved@1']).toBeNull();
  });

  it('excludes unverified outcomes and forged receipts from the estimates', () => {
    const unverified = makeUnverifiedRecord('u1', 't1', 'acme', 'a', '1');
    const forged = makeEvidenceRecord({
      recordId: 'forged',
      taskId: 't2',
      provider: 'acme',
      model: 'a',
      modelVersion: '1',
      secret: 'wrong-secret',
    });
    const res = successEstimatesFromWorkloadEvidence([unverified, forged], {
      receiptSecret: TEST_SECRET,
    });
    expect(res.unverified).toBe(1);
    expect(res.rejected).toHaveLength(1);
    expect(res.estimates).toEqual({});
  });
});
