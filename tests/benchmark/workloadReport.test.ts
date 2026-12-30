/**
 * AI coding model audit report (V4 coding pilot).
 */

import { describe, expect, it } from 'vitest';
import {
  WORKLOAD_REPORT_SCHEMA_VERSION,
  buildWorkloadReport,
  formatWorkloadReportMarkdown,
} from '../../src/benchmark/workloadReport';
import { CODING_WORKLOAD_CONTRACT } from '../../src/evaluation/workloadContract';
import {
  TEST_SECRET,
  makeEvidenceRecord,
  makeSignature,
  makeUnverifiedRecord,
  type EvidenceOptions,
} from '../helpers/workloadFixtures';

function rec(opts: EvidenceOptions) {
  return makeEvidenceRecord({
    provider: 'acme',
    costUsd: 0.01,
    ...opts,
  });
}

describe('buildWorkloadReport', () => {
  it('reports the schema version and audits the supplied records', () => {
    const records = [rec({ recordId: 'r1', taskId: 't1', model: 'a' })];
    const report = buildWorkloadReport({
      evidence: records,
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
    expect(report.byCandidate[0].attempts).toBe(1);
    expect(report.limitations.join(' ')).toContain('excluded');
  });

  it('answers which model completed each task', () => {
    const records = [
      rec({ recordId: 't1-a', taskId: 't1', model: 'coder', exitCodes: {} }),
      rec({ recordId: 't1-b', taskId: 't1', model: 'reviewer', exitCodes: { test: 1 } }),
      rec({ recordId: 't2-a', taskId: 't2', model: 'coder', exitCodes: { build: 1 } }),
      rec({ recordId: 't2-b', taskId: 't2', model: 'reviewer', exitCodes: {} }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const t1 = report.tasks.find((t) => t.taskId === 't1')!;
    const t2 = report.tasks.find((t) => t.taskId === 't2')!;
    expect(t1.completedBy).toEqual(['acme/coder@1']);
    expect(t2.completedBy).toEqual(['acme/reviewer@1']);
    expect(t1.verified).toBe(true);
    expect(t2.verified).toBe(true);
  });

  it('marks a task with only unverified attempts as not verified', () => {
    const report = buildWorkloadReport({
      evidence: [makeUnverifiedRecord('u1', 't1', 'acme', 'a', '1')],
      receiptSecret: TEST_SECRET,
    });
    expect(report.tasks[0].verified).toBe(false);
    expect(report.tasks[0].completedBy).toEqual([]);
    expect(report.byCandidate[0].verifiedSuccessRate).toBeNull();
    expect(report.byCandidate[0].unverified).toBe(1);
    expect(report.limitations.join(' ')).toContain('unverified');
  });

  it('computes per-candidate success rate and cost per passing task', () => {
    const records = [
      rec({ recordId: 'a1', taskId: 't1', model: 'a', costUsd: 0.05 }),
      rec({ recordId: 'a2', taskId: 't2', model: 'a', costUsd: 0.05 }),
      rec({ recordId: 'a3', taskId: 't3', model: 'a', costUsd: 0.05, exitCodes: { test: 1 } }),
      rec({ recordId: 'b1', taskId: 't1', model: 'b', costUsd: 0.001, exitCodes: { test: 1 } }),
      rec({ recordId: 'b2', taskId: 't2', model: 'b', costUsd: 0.001, exitCodes: { test: 1 } }),
      rec({ recordId: 'b3', taskId: 't3', model: 'b', costUsd: 0.001 }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const a = report.byCandidate.find((c) => c.candidateId === 'acme/a@1')!;
    const b = report.byCandidate.find((c) => c.candidateId === 'acme/b@1')!;
    expect(a.verifiedSuccesses).toBe(2);
    expect(a.verifiedFailures).toBe(1);
    expect(a.verifiedSuccessRate).toBeCloseTo(2 / 3, 10);
    expect(a.totalCostUsd).toBeCloseTo(0.15, 10);
    expect(a.costPerVerifiedSuccessUsd).toBeCloseTo(0.075, 10);
    expect(b.verifiedSuccesses).toBe(1);
    expect(b.verifiedFailures).toBe(2);
    expect(b.costPerVerifiedSuccessUsd).toBeCloseTo(0.003, 10);
  });

  it('reports missing cost as unavailable, never zero', () => {
    const records = [
      rec({ recordId: 'r1', taskId: 't1', model: 'a', costUsd: null }),
      rec({ recordId: 'r2', taskId: 't2', model: 'a', costUsd: null }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const a = report.byCandidate[0];
    expect(a.costPerVerifiedSuccessUsd).toBeNull();
    expect(a.totalCostUsd).toBeNull();
    expect(report.limitations.join(' ')).toContain('no recorded cost');
  });

  it('aggregates cost drivers and cache telemetry, and reports missing cache as null', () => {
    const withCache = [
      rec({ recordId: 'r1', taskId: 't1', model: 'a', retries: 2, costUsd: 0.1, cacheReadTokens: 100, cacheWriteTokens: 20, cacheMisses: 1, coldCacheRebuilds: 2, modelChangedInSession: true }),
      rec({ recordId: 'r2', taskId: 't2', model: 'a', retries: 1, costUsd: 0.2, cacheReadTokens: 50, cacheWriteTokens: 10, cacheMisses: 0, coldCacheRebuilds: 0, modelChangedInSession: false }),
    ];
    const report = buildWorkloadReport({ evidence: withCache, receiptSecret: TEST_SECRET });
    const cd = report.costDrivers;
    expect(cd.retries).toBe(3);
    expect(cd.modelSwitches).toBe(1);
    expect(cd.cacheReadTokens).toBe(150);
    expect(cd.cacheWriteTokens).toBe(30);
    expect(cd.cacheMisses).toBe(1);
    expect(cd.coldCacheRebuilds).toBe(2);
    expect(cd.costOfAttemptsWithRetriesUsd).toBeCloseTo(0.3, 10);
    expect(cd.costOfAttemptsAfterModelSwitchUsd).toBeCloseTo(0.1, 10);

    const noCache = [
      rec({ recordId: 'r1', taskId: 't1', model: 'a', cacheReadTokens: null, cacheWriteTokens: null }),
    ];
    const report2 = buildWorkloadReport({ evidence: noCache, receiptSecret: TEST_SECRET });
    expect(report2.costDrivers.cacheReadTokens).toBeNull();
    expect(report2.costDrivers.cacheWriteTokens).toBeNull();
    expect(report2.limitations.join(' ')).toContain('cache telemetry is missing');
  });

  it('compares a cheaper model against the highest-success model', () => {
    const records = [
      // expensive but reliable
      ...Array.from({ length: 10 }, (_, i) =>
        rec({ recordId: `exp-${i}`, taskId: `t${i}`, model: 'reliable', costUsd: 0.10, exitCodes: {} })
      ),
      // cheap but fails half the time and is slower when it succeeds
      ...Array.from({ length: 10 }, (_, i) =>
        rec({
          recordId: `cheap-${i}`,
          taskId: `t${i}`,
          model: 'cheap',
          costUsd: 0.001,
          exitCodes: i % 2 === 0 ? {} : { test: 1 },
          timeToSuccessMs: 5000,
        })
      ),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const cmp = report.cheaperModelComparison!;
    expect(cmp).not.toBeNull();
    expect(cmp.cheapestCandidateId).toBe('acme/cheap@1');
    expect(cmp.highestQualityCandidateId).toBe('acme/reliable@1');
    expect(cmp.reducedQuality).toBe(true);
    expect(cmp.increasedCompletionTime).toBe(true);
    expect(cmp.cheaperSuccessRate).toBeCloseTo(0.5, 10);
    expect(cmp.highestQualitySuccessRate).toBe(1);
  });

  it('returns insufficient_evidence when fewer than two candidates have verified outcomes', () => {
    const report = buildWorkloadReport({
      evidence: [rec({ recordId: 'r1', taskId: 't1', model: 'a' })],
      receiptSecret: TEST_SECRET,
    });
    expect(report.recommendation.action).toBe('insufficient_evidence');
    expect(report.recommendation.recommendedCandidateId).toBeNull();
  });

  it('returns insufficient_evidence when shared verified tasks are below the minimum', () => {
    const records = [
      rec({ recordId: 'a1', taskId: 't1', model: 'a' }),
      rec({ recordId: 'b1', taskId: 't1', model: 'b', exitCodes: { test: 1 } }),
    ];
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      minSharedTasks: 5,
    });
    expect(report.recommendation.action).toBe('insufficient_evidence');
    expect(report.recommendation.reason).toContain('shared verified tasks');
  });

  it('recommends an alternative only when the lower confidence bound is above zero and cost is acceptable', () => {
    // model 'better' succeeds on every task; model 'worse' fails half.
    const records = [];
    for (let i = 0; i < 30; i++) {
      records.push(rec({ recordId: `better-${i}`, taskId: `t${i}`, model: 'better', costUsd: 0.01 }));
      records.push(
        rec({
          recordId: `worse-${i}`,
          taskId: `t${i}`,
          model: 'worse',
          costUsd: 0.01,
          exitCodes: i % 2 === 0 ? {} : { test: 1 },
        })
      );
    }
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      minSharedTasks: 20,
      baselineCandidateId: 'acme/worse@1',
    });
    expect(report.recommendation.action).toBe('consider_alternative');
    expect(report.recommendation.baselineCandidateId).toBe('acme/worse@1');
    expect(report.recommendation.recommendedCandidateId).toBe('acme/better@1');
    expect(report.recommendation.ciLo).toBeGreaterThan(0);
    expect(report.recommendation.sharedVerifiedTasks).toBe(30);
  });

  it('returns no_change when no alternative beats the incumbent by a significant margin', () => {
    const records = [];
    for (let i = 0; i < 30; i++) {
      records.push(rec({ recordId: `better-${i}`, taskId: `t${i}`, model: 'better', costUsd: 0.01 }));
      records.push(
        rec({
          recordId: `worse-${i}`,
          taskId: `t${i}`,
          model: 'worse',
          costUsd: 0.01,
          exitCodes: i % 2 === 0 ? {} : { test: 1 },
        })
      );
    }
    const report = buildWorkloadReport({
      evidence: records,
      receiptSecret: TEST_SECRET,
      minSharedTasks: 20,
      baselineCandidateId: 'acme/better@1',
    });
    expect(report.recommendation.action).toBe('no_change');
    expect(report.recommendation.baselineCandidateId).toBe('acme/better@1');
    expect(report.recommendation.recommendedCandidateId).toBeNull();
  });

  it('formats a markdown report with the product questions answered', () => {
    const records = [
      rec({ recordId: 'r1', taskId: 't1', model: 'a' }),
      rec({ recordId: 'r2', taskId: 't1', model: 'b', exitCodes: { test: 1 } }),
    ];
    const report = buildWorkloadReport({ evidence: records, receiptSecret: TEST_SECRET });
    const md = formatWorkloadReportMarkdown(report);
    expect(md).toContain('# AI Coding Model Audit');
    expect(md).toContain('Which model completed each task?');
    expect(md).toContain('Per-model results');
    expect(md).toContain('Acceptance and regression checks');
    expect(md).toContain('Cost drivers');
    expect(md).toContain('Recommendation');
    expect(md).toContain('Limitations');
    expect(md).toContain('unavailable');
    expect(md).toContain('insufficient_evidence');
  });

  it('is deterministic for a fixed generatedAt', () => {
    const records = [rec({ recordId: 'r1', taskId: 't1', model: 'a' })];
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
