/**
 * AI coding model audit report (V4 coding pilot).
 */

import { describe, expect, it } from 'vitest';
import {
  WORKLOAD_REPORT_SCHEMA_VERSION,
  buildWorkloadReport,
  createWorkloadReportPreregistration,
  formatWorkloadReportMarkdown,
  requiredSharedTasksForPower,
  validateWorkloadReportPreregistration,
  type WorkloadReportPreregistration,
} from '../../src/benchmark/workloadReport';
import {
  CODING_WORKLOAD_CONTRACT,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
  evaluateWorkloadContract,
} from '../../src/evaluation/workloadContract';
import { WORKLOAD_EVIDENCE_SCHEMA_VERSION } from '../../src/learning/workloadLedger';
import {
  TEST_SECRET,
  TEST_TS,
  makeEvidenceRecord,
  makeUnverifiedRecord,
  type EvidenceOptions,
} from '../helpers/workloadFixtures';

function rec(opts: EvidenceOptions) {
  return makeEvidenceRecord({ provider: 'acme', costUsd: 0.01, ...opts });
}

function prereg(
  incumbent: string,
  challenger: string,
  overrides: Partial<Parameters<typeof createWorkloadReportPreregistration>[0]> = {}
): WorkloadReportPreregistration {
  return createWorkloadReportPreregistration({
    incumbentCandidateId: incumbent,
    primaryChallengerCandidateId: challenger,
    minSharedTasks: 5,
    minLiftLowerBound: 0,
    maxCostRatio: 1.25,
    registeredAt: '2026-12-30T00:00:00.000Z',
    registeredBy: 'test',
    ...overrides,
  });
}

/**
 * A candidate's trajectory over a task: `requests` request-level records that
 * share one trajectory id and receipt.
 */
function trajectory(
  taskId: string,
  model: string,
  requests: number,
  opts: Partial<EvidenceOptions> = {}
) {
  const attemptIds = Array.from(
    { length: requests },
    (_, i) => `${taskId}-${model}-r${i + 1}`
  );
  return attemptIds.map((recordId) =>
    rec({
      recordId,
      taskId,
      model,
      trajectoryId: `traj:${taskId}:${model}`,
      trajectoryAttemptIds: attemptIds,
      receiptId: `receipt:${taskId}:${model}`,
      ...opts,
    })
  );
}

describe('workload report pre-registration', () => {
  it('creates a pre-registration with a real timestamp and hash', () => {
    const p = prereg('acme/a@1', 'acme/b@1');
    expect(p.incumbentCandidateId).toBe('acme/a@1');
    expect(p.primaryChallengerCandidateId).toBe('acme/b@1');
    expect(p.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(validateWorkloadReportPreregistration(p)).toEqual([]);
  });

  it('rejects a pre-registration with a mismatched hash', () => {
    const p = prereg('acme/a@1', 'acme/b@1');
    expect(
      validateWorkloadReportPreregistration({ ...p, minLiftLowerBound: 0.5 }).join(' ')
    ).toContain('hash (does not match');
  });

  it('rejects an epoch-dated pre-registration and one where incumbent == challenger', () => {
    const p = prereg('acme/a@1', 'acme/b@1', { registeredAt: '1970-01-01T00:00:00.000Z' });
    expect(validateWorkloadReportPreregistration(p).join(' ')).toContain('real registration time');
    const same = prereg('acme/a@1', 'acme/a@1');
    expect(validateWorkloadReportPreregistration(same).join(' ')).toContain('must differ');
  });
});

describe('buildWorkloadReport', () => {
  it('reports the schema version and audits the supplied records', () => {
    const report = buildWorkloadReport({
      evidence: [rec({ recordId: 'r1', taskId: 't1', model: 'a' })],
      receiptSecret: TEST_SECRET,
      generatedAt: '2026-12-30T00:00:00.000Z',
    });
    expect(report.schemaVersion).toBe(WORKLOAD_REPORT_SCHEMA_VERSION);
    expect(report.generatedAt).toBe('2026-12-30T00:00:00.000Z');
    expect(report.audit.ok).toBe(true);
    expect(report.audit.checked).toBe(1);
    expect(report.excludedRecords).toEqual([]);
  });

  it('excludes records that fail validation or receipt authentication', () => {
    const good = rec({ recordId: 'good', taskId: 't1', model: 'a' });
    const forged = makeEvidenceRecord({
      recordId: 'forged',
      taskId: 't2',
      model: 'a',
      secret: 'wrong-secret',
    });
    const report = buildWorkloadReport({
      evidence: [good, forged],
      receiptSecret: TEST_SECRET,
    });
    expect(report.audit.checked).toBe(1);
    expect(report.excludedRecords).toHaveLength(1);
    expect(report.excludedRecords[0].recordId).toBe('forged');
    expect(report.excludedRecords[0].reasons.join(' ')).toContain('signature');
    expect(report.byCandidate).toHaveLength(1);
    expect(report.byCandidate[0].requestAttempts).toBe(1);
  });

  it('rejects structured-tool evidence: the audit is coding only', () => {
    const verification = evaluateWorkloadContract(STRUCTURED_TOOL_WORKLOAD_CONTRACT, [], {
      timestamp: TEST_TS,
    });
    const record = {
      schemaVersion: WORKLOAD_EVIDENCE_SCHEMA_VERSION,
      recordId: 'tool-1',
      taskId: 't1',
      profile: 'structured_tool',
      contractId: STRUCTURED_TOOL_WORKLOAD_CONTRACT.contractId,
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      transport: 'success' as const,
      responseUsability: 'usable' as const,
      taskOutcome: 'unverified' as const,
      verification,
      retries: 0,
      latencyMs: 10,
      timestamp: TEST_TS,
    };
    const report = buildWorkloadReport({
      evidence: [record],
      receiptSecret: TEST_SECRET,
    });
    expect(report.excludedRecords.join ? report.excludedRecords.length : 0).toBe(1);
    expect(report.excludedRecords[0].reasons.join(' ')).toContain('coding only');
    expect(report.byCandidate).toEqual([]);
  });

  // ---- trajectory accounting (the key correction) ----------------------

  it('counts four requests in one trajectory as ONE completed task', () => {
    // 4 requests from the same candidate for the same task, all successful.
    const records = trajectory('t1', 'coder', 4, { costUsd: 0.02 });
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });

    // 4 request-level records, 1 trajectory, 1 task.
    expect(report.trajectories).toHaveLength(1);
    expect(report.trajectories[0].attempts).toHaveLength(4);
    expect(report.tasks).toHaveLength(1);
    expect(report.tasks[0].completedBy).toEqual(['acme/coder@1']);

    const c = report.byCandidate.find((x) => x.candidateId === 'acme/coder@1')!;
    expect(c.uniqueTasks).toBe(1);
    expect(c.trajectories).toBe(1);
    expect(c.requestAttempts).toBe(4);
    // one success, not four
    expect(c.verifiedSuccesses).toBe(1);
    expect(c.verifiedSuccessRate).toBe(1);

    // cost sums every request in the trajectory
    expect(c.totalCostUsd).toBeCloseTo(0.08, 10);
    expect(c.costPerVerifiedSuccessUsd).toBeCloseTo(0.08, 10);
    expect(c.verifiedSuccesses).not.toBe(4);
  });

  it('a repeated record never inflates completed tasks or cost', () => {
    const records = trajectory('t1', 'coder', 2, { costUsd: 0.05 });
    const report = buildWorkloadReport({
      evidence: [...records, records[0], records[0]],
      receiptSecret: TEST_SECRET,
    });
    expect(report.duplicateRecords).toBe(2);
    expect(report.byCandidate).toHaveLength(1);
    expect(report.byCandidate[0].verifiedSuccesses).toBe(1);
    expect(report.byCandidate[0].requestAttempts).toBe(2);
    expect(report.byCandidate[0].totalCostUsd).toBeCloseTo(0.1, 10);
    expect(report.limitations.join(' ')).toContain('duplicate');
  });

  it('excludes a trajectory with contradictory verification outcomes', () => {
    const pass = trajectory('t1', 'coder', 1, { costUsd: 0.01 })[0];
    const fail = trajectory('t1', 'coder', 1, { costUsd: 0.01, exitCodes: { test: 1 } })[0];
    // Force the two records into the same trajectory with different outcomes.
    const failSameTraj = {
      ...fail,
      trajectoryId: pass.trajectoryId,
      recordId: 't1-coder-r2',
      receipt: pass.receipt ? { ...fail.receipt!, trajectoryId: pass.trajectoryId! } : fail.receipt,
    };
    const report = buildWorkloadReport({
      evidence: [pass, failSameTraj as never],
      receiptSecret: TEST_SECRET,
    });
    // the forged trajectory id change invalidates the receipt, so it is either
    // excluded as a record or as a trajectory; in both cases it is never counted.
    expect(report.byCandidate.every((c) => c.verifiedFailures === 0 || c.verifiedSuccesses <= 1)).toBe(true);
    expect(
      report.excludedRecords.length + report.excludedTrajectories.length
    ).toBeGreaterThanOrEqual(1);
  });

  it('counts per-candidate verified success rate per trajectory', () => {
    const records = [
      ...trajectory('t1', 'a', 2, { costUsd: 0.05 }),
      ...trajectory('t2', 'a', 1, { costUsd: 0.05 }),
      ...trajectory('t3', 'a', 1, { costUsd: 0.05, exitCodes: { test: 1 } }),
      ...trajectory('t1', 'b', 1, { costUsd: 0.001, exitCodes: { test: 1 } }),
      ...trajectory('t2', 'b', 1, { costUsd: 0.001, exitCodes: { test: 1 } }),
      ...trajectory('t3', 'b', 1, { costUsd: 0.001 }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const a = report.byCandidate.find((c) => c.candidateId === 'acme/a@1')!;
    const b = report.byCandidate.find((c) => c.candidateId === 'acme/b@1')!;
    expect(a.trajectories).toBe(3);
    expect(a.verifiedSuccesses).toBe(2);
    expect(a.verifiedFailures).toBe(1);
    expect(a.verifiedSuccessRate).toBeCloseTo(2 / 3, 10);
    expect(a.totalCostUsd).toBeCloseTo(0.2, 10);
    expect(a.costPerVerifiedSuccessUsd).toBeCloseTo(0.1, 10);
    expect(b.verifiedSuccesses).toBe(1);
    expect(b.verifiedFailures).toBe(2);
    expect(b.costPerVerifiedSuccessUsd).toBeCloseTo(0.003, 10);
  });

  it('marks a task with only unverified attempts as not verified', () => {
    const report = buildWorkloadReport({
      evidence: [makeUnverifiedRecord('u1', 't1', 'acme', 'a', '1')],
      receiptSecret: TEST_SECRET,
    });
    expect(report.tasks[0].verified).toBe(false);
    expect(report.tasks[0].completedBy).toEqual([]);
    expect(report.byCandidate[0].verifiedSuccessRate).toBeNull();
    expect(report.byCandidate[0].requestAttempts).toBe(1);
  });

  it('reports missing cost as unavailable, never zero', () => {
    const records = [
      ...trajectory('t1', 'a', 1, { costUsd: null }),
      ...trajectory('t2', 'a', 1, { costUsd: null }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const a = report.byCandidate[0];
    expect(a.costPerVerifiedSuccessUsd).toBeNull();
    expect(a.totalCostUsd).toBeNull();
    expect(report.limitations.join(' ')).toContain('no recorded cost');
  });

  it('reports missing cache telemetry as null, never zero', () => {
    const records = trajectory('t1', 'a', 1, {
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheMisses: null,
      coldCacheRebuilds: null,
    });
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    expect(report.costDrivers.cacheReadTokens).toBeNull();
    expect(report.costDrivers.cacheWriteTokens).toBeNull();
    expect(report.costDrivers.cacheMisses).toBeNull();
    expect(report.costDrivers.coldCacheRebuilds).toBeNull();
    expect(report.byCandidate[0].cacheReadTokens).toBeNull();
    expect(report.limitations.join(' ')).toContain('cache telemetry is missing');
  });

  it('aggregates cost drivers per trajectory', () => {
    const records = [
      ...trajectory('t1', 'a', 1, { retries: 2, costUsd: 0.1, cacheReadTokens: 100, cacheWriteTokens: 20, cacheMisses: 1, coldCacheRebuilds: 2, modelChangedInSession: true }),
      ...trajectory('t2', 'a', 1, { retries: 1, costUsd: 0.2, cacheReadTokens: 50, cacheWriteTokens: 10, cacheMisses: 0, coldCacheRebuilds: 0, modelChangedInSession: false }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const cd = report.costDrivers;
    expect(cd.retries).toBe(3);
    expect(cd.modelSwitches).toBe(1);
    expect(cd.cacheReadTokens).toBe(150);
    expect(cd.cacheWriteTokens).toBe(30);
    expect(cd.cacheMisses).toBe(1);
    expect(cd.coldCacheRebuilds).toBe(2);
    expect(cd.costOfTrajectoriesWithRetriesUsd).toBeCloseTo(0.3, 10);
    expect(cd.costOfTrajectoriesAfterModelSwitchUsd).toBeCloseTo(0.1, 10);
  });

  // ---- matched comparison and recommendation ----------------------------

  it('recommends an alternative only when the pre-registered challenger clears the interval and cost bounds', () => {
    const records = [];
    for (let i = 0; i < 20; i++) {
      records.push(...trajectory(`t${i}`, 'worse', 1, { costUsd: 0.01, exitCodes: i % 2 === 0 ? {} : { test: 1 } }));
      records.push(...trajectory(`t${i}`, 'better', 1, { costUsd: 0.01 }));
    }
    const p = prereg('acme/worse@1', 'acme/better@1', { minSharedTasks: 20 });
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      preregistration: p,
    });
    expect(report.recommendation.action).toBe('consider_alternative');
    expect(report.recommendation.incumbentCandidateId).toBe('acme/worse@1');
    expect(report.recommendation.primaryChallengerCandidateId).toBe('acme/better@1');
    expect(report.recommendation.recommendedCandidateId).toBe('acme/better@1');
    expect(report.matchedComparison?.sharedTasks).toBe(20);
    expect(report.matchedComparison?.lift).toBeCloseTo(0.5, 10);
    expect(report.matchedComparison?.ciLo).toBeGreaterThan(0);
  });

  it('returns no_change when the incumbent is already the best', () => {
    const records = [];
    for (let i = 0; i < 20; i++) {
      records.push(...trajectory(`t${i}`, 'worse', 1, { exitCodes: i % 2 === 0 ? {} : { test: 1 } }));
      records.push(...trajectory(`t${i}`, 'better', 1));
    }
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      preregistration: prereg('acme/better@1', 'acme/worse@1', { minSharedTasks: 20 }),
    });
    expect(report.recommendation.action).toBe('no_change');
    expect(report.recommendation.recommendedCandidateId).toBeNull();
  });

  it('never recommends a non-primary candidate, even if it is better', () => {
    const records = [];
    for (let i = 0; i < 20; i++) {
      // primary challenger is no better than the incumbent
      records.push(...trajectory(`t${i}`, 'incumbent', 1, { exitCodes: i % 2 === 0 ? {} : { test: 1 } }));
      records.push(...trajectory(`t${i}`, 'primary', 1, { exitCodes: i % 2 === 0 ? {} : { test: 1 } }));
      // a third candidate is perfect
      records.push(...trajectory(`t${i}`, 'other', 1));
    }
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      preregistration: prereg('acme/incumbent@1', 'acme/primary@1', { minSharedTasks: 20 }),
    });
    expect(report.recommendation.action).toBe('no_change');
    expect(report.recommendation.recommendedCandidateId).toBeNull();
    // the third candidate appears only as an exploratory comparison
    expect(report.exploratoryComparisons.map((e) => e.challengerCandidateId)).toEqual([
      'acme/other@1',
    ]);
    expect(report.exploratoryComparisons[0].primary).toBe(false);
    expect(report.exploratoryComparisons[0].note).toContain('exploratory');
  });

  it('requires an explicit pre-registration before making a recommendation', () => {
    const records = [];
    for (let i = 0; i < 20; i++) {
      records.push(...trajectory(`t${i}`, 'a', 1));
      records.push(...trajectory(`t${i}`, 'b', 1, { exitCodes: { test: 1 } }));
    }
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    expect(report.recommendation.action).toBe('insufficient_evidence');
    expect(report.recommendation.incumbentCandidateId).toBeNull();
    expect(report.matchedComparison).toBeNull();
    expect(report.limitations.join(' ')).toContain('no pre-registration');
  });

  it('returns insufficient_evidence when shared verified tasks are below the minimum', () => {
    const records = [];
    for (let i = 0; i < 5; i++) {
      records.push(...trajectory(`t${i}`, 'a', 1));
      records.push(...trajectory(`t${i}`, 'b', 1, { exitCodes: { test: 1 } }));
    }
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      preregistration: prereg('acme/a@1', 'acme/b@1', { minSharedTasks: 20 }),
    });
    expect(report.recommendation.action).toBe('insufficient_evidence');
    expect(report.recommendation.reason).toContain('below the pre-registered minimum');
  });

  it('uses only tasks where both incumbent and challenger have a verified outcome', () => {
    const records = [
      // 6 shared tasks
      ...Array.from({ length: 6 }, (_, i) => trajectory(`shared${i}`, 'a', 1)).flat(),
      ...Array.from({ length: 6 }, (_, i) => trajectory(`shared${i}`, 'b', 1, { exitCodes: { test: 1 } })).flat(),
      // 10 tasks only the incumbent did
      ...Array.from({ length: 10 }, (_, i) => trajectory(`onlyA${i}`, 'a', 1)).flat(),
    ];
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      preregistration: prereg('acme/a@1', 'acme/b@1', { minSharedTasks: 5 }),
    });
    expect(report.matchedComparison?.sharedTasks).toBe(6);
    // cost comparison on the same 6 matched tasks as well
    expect(report.matchedComparison?.incumbentMeanCostUsd).toBeCloseTo(0.01, 10);
  });

  it('does not make a positive recommendation when cost is missing on either side', () => {
    const records = [];
    for (let i = 0; i < 20; i++) {
      records.push(...trajectory(`t${i}`, 'worse', 1, { costUsd: null, exitCodes: i % 2 === 0 ? {} : { test: 1 } }));
      records.push(...trajectory(`t${i}`, 'better', 1, { costUsd: 0.01 }));
    }
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      preregistration: prereg('acme/worse@1', 'acme/better@1', { minSharedTasks: 20 }),
    });
    expect(report.matchedComparison?.costRatio).toBeNull();
    expect(report.recommendation.action).toBe('insufficient_evidence');
    expect(report.recommendation.reason).toContain('cost comparison is unavailable');
  });

  it('refuses a recommendation when the cost ratio exceeds the pre-registered maximum', () => {
    const records = [];
    for (let i = 0; i < 20; i++) {
      records.push(...trajectory(`t${i}`, 'worse', 1, { costUsd: 0.01, exitCodes: { test: 1 } }));
      records.push(...trajectory(`t${i}`, 'better', 1, { costUsd: 1.0 }));
    }
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      preregistration: prereg('acme/worse@1', 'acme/better@1', { minSharedTasks: 20 }),
    });
    expect(report.matchedComparison?.costRatio).toBeGreaterThan(1.25);
    expect(report.recommendation.action).toBe('no_change');
  });

  // ---- timing ---------------------------------------------------------

  it('reports agent completion time as unavailable when agent timestamps are missing', () => {
    const records = trajectory('t1', 'a', 1, {
      verifierStartedAt: '2026-12-29T12:00:00.000Z',
      verifierCompletedAt: '2026-12-29T12:00:05.000Z',
    });
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const c = report.byCandidate[0];
    expect(c.meanAgentTimeMs).toBeNull();
    expect(c.meanVerifierTimeMs).toBe(5000);
    expect(report.limitations.join(' ')).toContain('agent completion time is unavailable');
  });

  it('uses agent timestamps, not verifier durations, for agent completion time', () => {
    const records = trajectory('t1', 'a', 1, {
      agentStartedAt: '2026-12-29T11:59:00.000Z',
      agentCompletedAt: '2026-12-29T12:00:00.000Z',
      verifierStartedAt: '2026-12-29T12:00:00.000Z',
      verifierCompletedAt: '2026-12-29T12:00:05.000Z',
    });
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const c = report.byCandidate[0];
    expect(c.meanAgentTimeMs).toBe(60000);
    expect(c.meanVerifierTimeMs).toBe(5000);
  });

  it('compares cheaper vs highest-quality only with known agent timestamps', () => {
    const records = [
      ...trajectory('t1', 'reliable', 1, { costUsd: 0.1 }),
      ...trajectory('t2', 'reliable', 1, { costUsd: 0.1 }),
      ...trajectory('t3', 'reliable', 1, { costUsd: 0.1 }),
      ...trajectory('t4', 'reliable', 1, { costUsd: 0.1 }),
      // cheap succeeds half the time, so it has a cost per passing task
      ...trajectory('t1', 'cheap', 1, { costUsd: 0.001 }),
      ...trajectory('t2', 'cheap', 1, { costUsd: 0.001, exitCodes: { test: 1 } }),
      ...trajectory('t3', 'cheap', 1, { costUsd: 0.001 }),
      ...trajectory('t4', 'cheap', 1, { costUsd: 0.001, exitCodes: { test: 1 } }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    expect(report.cheaperModelComparison?.cheapestCandidateId).toBe('acme/cheap@1');
    expect(report.cheaperModelComparison?.highestQualityCandidateId).toBe('acme/reliable@1');
    expect(report.cheaperModelComparison?.reducedQuality).toBe(true);
    // without agent timestamps, completion-time comparison is unavailable (not false)
    expect(report.cheaperModelComparison?.increasedCompletionTime).toBeNull();
  });

  it('compares completion time when agent timestamps exist', () => {
    const records = [
      ...trajectory('t1', 'reliable', 1, { costUsd: 0.1, agentStartedAt: '2026-12-29T11:59:00Z', agentCompletedAt: '2026-12-29T12:00:00Z' }),
      ...trajectory('t2', 'reliable', 1, { costUsd: 0.1, agentStartedAt: '2026-12-29T11:59:00Z', agentCompletedAt: '2026-12-29T12:00:00Z' }),
      ...trajectory('t1', 'cheap', 1, { costUsd: 0.001, agentStartedAt: '2026-12-29T11:59:00Z', agentCompletedAt: '2026-12-29T12:01:00Z' }),
      ...trajectory('t2', 'cheap', 1, { costUsd: 0.001, exitCodes: { test: 1 }, agentStartedAt: '2026-12-29T11:59:00Z', agentCompletedAt: '2026-12-29T12:01:00Z' }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    expect(report.cheaperModelComparison?.increasedCompletionTime).toBe(true);
  });

  // ---- power planning ----

  it('provides a sample-size planning estimate that is explicitly a floor, not a power guarantee', () => {
    const n = requiredSharedTasksForPower({ baselineRate: 0.5, targetLift: 0.1 });
    expect(n).not.toBeNull();
    expect(n!).toBeGreaterThan(20);
    // smaller effect needs more tasks
    expect(requiredSharedTasksForPower({ baselineRate: 0.5, targetLift: 0.05 })!).toBeGreaterThan(n!);
    expect(requiredSharedTasksForPower({ baselineRate: 0.5, targetLift: 0 })).toBeNull();
    expect(requiredSharedTasksForPower({ baselineRate: 1.2, targetLift: 0.1 })).toBeNull();

    const report = buildWorkloadReport({
      evidence: trajectory('t1', 'a', 1),
      receiptSecret: TEST_SECRET,
    });
    expect(report.powerPlanning.note).toContain('not a power guarantee');
  });

  // ---- markdown + determinism ----

  it('formats a markdown report answering the product questions', () => {
    const records = [
      ...trajectory('t1', 'a', 1),
      ...trajectory('t1', 'b', 1, { exitCodes: { test: 1 } }),
    ];
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      preregistration: prereg('acme/a@1', 'acme/b@1'),
    });
    const md = formatWorkloadReportMarkdown(report);
    expect(md).toContain('# AI Coding Model Audit');
    expect(md).toContain('Which model completed each task?');
    expect(md).toContain('Per-model results');
    expect(md).toContain('Acceptance and regression checks');
    expect(md).toContain('Cost drivers');
    expect(md).toContain('Primary matched comparison');
    expect(md).toContain('Recommendation');
    expect(md).toContain('Power planning');
    expect(md).toContain('Limitations');
    expect(md).toContain('unavailable');
  });

  it('is deterministic for a fixed generatedAt', () => {
    const records = trajectory('t1', 'a', 2);
    const a = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      generatedAt: '2026-12-30T00:00:00.000Z',
    });
    const b = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      generatedAt: '2026-12-30T00:00:00.000Z',
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
