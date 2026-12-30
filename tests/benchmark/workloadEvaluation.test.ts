/**
 * Verified coding-workload evaluation harness (coding pilot).
 */

import { describe, expect, it } from 'vitest';
import {
  WORKLOAD_BOOTSTRAP_SEED,
  WORKLOAD_BOOTSTRAP_SAMPLES,
  WORKLOAD_EVALUATION_SCHEMA_VERSION,
  WORKLOAD_EVAL_POLICIES,
  computeWorkloadPreregistrationHash,
  createWorkloadPreregistration,
  estimateWorkloadCost,
  evaluateWorkload,
  evaluateWorkloadGates,
  validateWorkloadPreregistration,
  type WorkloadPreregistration,
} from '../../src/benchmark/workloadEvaluation';
import {
  CODING_WORKLOAD_CONTRACT,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
  evaluateWorkloadContract,
} from '../../src/evaluation/workloadContract';
import type { WorkloadEvidenceRecord } from '../../src/learning/workloadLedger';
import {
  TEST_SECRET,
  TEST_TS,
  makeEvidenceRecord,
  makeSignature,
  makeUnverifiedRecord,
  type EvidenceOptions,
} from '../helpers/workloadFixtures';

function prereg(
  overrides: Partial<Parameters<typeof createWorkloadPreregistration>[0]> = {}
): WorkloadPreregistration {
  return createWorkloadPreregistration({
    primarySuccessMetric: 'lift_over_best_fixed_model',
    minPrimaryLift: 0,
    minPrimaryLiftLowerBound: 0,
    maxCostRatioVsBestFixedModel: 1.25,
    minHoldoutTasks: 20,
    registeredAt: '2026-12-29T00:00:00.000Z',
    registeredBy: 'test',
    ...overrides,
  });
}

/**
 * Two families of coding tasks. Both use the coding contract (the pilot is
 * coding only), but the task signatures differ (intent, risk, context size,
 * output contract) so evidence retrieval can discriminate between them.
 * Model 'coder' passes family 0 and fails family 1; 'reviewer' does the opposite.
 */
function makeWorkload(perFamily = 30) {
  const tasks = [];
  const evidence: WorkloadEvidenceRecord[] = [];
  const total = perFamily * 2;
  for (let i = 0; i < total; i++) {
    const family: 0 | 1 = i < perFamily ? 0 : 1;
    const taskId = `t-${String(i).padStart(3, '0')}`;
    tasks.push({
      taskId,
      contractId: CODING_WORKLOAD_CONTRACT.contractId,
      taskSignature: makeSignature(family, i),
    });
    const coderOpts: EvidenceOptions = {
      recordId: `${taskId}-coder`,
      taskId,
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      costUsd: 0.02,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
      cacheMisses: 0,
      coldCacheRebuilds: 0,
      exitCodes: family === 0 ? {} : { test: 1 },
    };
    const reviewerOpts: EvidenceOptions = {
      recordId: `${taskId}-reviewer`,
      taskId,
      provider: 'acme',
      model: 'reviewer',
      modelVersion: '1',
      costUsd: 0.01,
      cacheReadTokens: 3,
      cacheWriteTokens: 1,
      cacheMisses: 0,
      coldCacheRebuilds: 0,
      exitCodes: family === 0 ? { build: 1 } : {},
    };
    evidence.push(makeEvidenceRecord(coderOpts), makeEvidenceRecord(reviewerOpts));
  }
  return { tasks, evidence };
}

describe('workload evaluation harness', () => {
  it('declares its schema and policies', () => {
    expect(WORKLOAD_EVALUATION_SCHEMA_VERSION).toBe('workload-evaluation-v1');
    expect(WORKLOAD_EVAL_POLICIES).toEqual([
      'legacy_a3m',
      'best_fixed_model',
      'memory_challenger',
      'memory_plus_fallback',
      'oracle',
    ]);
    expect(WORKLOAD_BOOTSTRAP_SEED).toBe(1337);
    expect(WORKLOAD_BOOTSTRAP_SAMPLES).toBe(2000);
  });

  it('splits a locked holdout deterministically and disjointly', async () => {
    const { tasks, evidence } = makeWorkload();
    const a = await evaluateWorkload({ tasks, evidence, receiptSecret: TEST_SECRET, splitSeed: 13 });
    const b = await evaluateWorkload({ tasks, evidence, receiptSecret: TEST_SECRET, splitSeed: 13 });
    expect(a.holdoutIds).toEqual(b.holdoutIds);
    expect(a.trainingIds).toEqual(b.trainingIds);
    expect(a.holdoutIds).toHaveLength(24);
    expect(a.trainingIds).toHaveLength(36);
    expect(new Set(a.holdoutIds).size).toBe(24);
    expect(a.holdoutIds.some((id) => a.trainingIds.includes(id))).toBe(false);
    const c = await evaluateWorkload({ tasks, evidence, receiptSecret: TEST_SECRET, splitSeed: 42 });
    expect(c.holdoutIds).not.toEqual(a.holdoutIds);
  });

  it('gives the memory challenger a task-discriminative win over the best fixed model', async () => {
    const { tasks, evidence } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg(),
    });
    const best = res.byPolicy.best_fixed_model;
    const mem = res.byPolicy.memory_challenger;
    expect(Object.keys(best.selectionCounts)).toHaveLength(1);
    expect(best.verifiedSuccessRate).toBeLessThan(0.6);
    expect(Object.keys(mem.selectionCounts)).toHaveLength(2);
    expect(mem.verifiedSuccessRate).toBe(1);
    expect(mem.liftVsBestFixedModel?.lift).toBeGreaterThan(0.3);
    expect(mem.liftVsBestFixedModel?.ciLo).toBeGreaterThan(0);
    expect(mem.selectionCoverage).toBe(1);
    expect(mem.fallbackTrials).toBe(0);
    expect(res.rejectedRecords).toEqual([]);
  });

  it('reports memory_plus_fallback as the full-workload policy', async () => {
    const { tasks, evidence } = makeWorkload();
    const res = await evaluateWorkload({ tasks, evidence, receiptSecret: TEST_SECRET, splitSeed: 13 });
    const mem = res.byPolicy.memory_challenger;
    const full = res.byPolicy.memory_plus_fallback;
    expect(full.trials).toBe(res.holdoutIds.length);
    expect(full.verifiedSuccessRate).toBe(mem.verifiedSuccessRate);
    expect(full.observedTrials + full.unobservedTrials).toBe(full.trials);
  });

  it('excludes unverified outcomes from the verified-success denominator', async () => {
    const tasks = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => ({
      taskId: `t-${i}`,
      contractId: CODING_WORKLOAD_CONTRACT.contractId,
      taskSignature: makeSignature(0, i),
    }));
    // Two candidates; all coder results unverified, reviewer results mixed.
    const evidence: WorkloadEvidenceRecord[] = [];
    for (const t of tasks) {
      evidence.push(makeUnverifiedRecord(`u-${t.taskId}`, t.taskId, 'acme', 'coder', '1'));
      evidence.push(
        makeEvidenceRecord({
          recordId: `r-${t.taskId}`,
          taskId: t.taskId,
          provider: 'acme',
          model: 'reviewer',
          modelVersion: '1',
          exitCodes: Number(t.taskId.slice(2)) % 2 === 0 ? {} : { test: 1 },
        })
      );
    }
    const res = await evaluateWorkload({
      tasks,
      evidence,
      candidates: ['acme/coder@1', 'acme/reviewer@1'],
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
    });
    const coder = res.byPolicy.best_fixed_model;
    // The best fixed model on training is the reviewer (coder has no evidence).
    expect(Object.keys(coder.selectionCounts)).toEqual(['acme/reviewer@1']);
    expect(coder.verifiedSuccesses + coder.verifiedFailures).toBe(res.holdoutIds.length);
  });

  it('rejects evidence for a non-coding profile (the pilot is coding only)', async () => {
    const tasks = [
      {
        taskId: 't-1',
        contractId: STRUCTURED_TOOL_WORKLOAD_CONTRACT.contractId,
        taskSignature: makeSignature(0, 1),
      },
    ];
    // A valid unverified record on the structured_tool contract: the pilot
    // rejects it because the pilot is coding only.
    const verification = evaluateWorkloadContract(STRUCTURED_TOOL_WORKLOAD_CONTRACT, [], {
      timestamp: TEST_TS,
    });
    const record: WorkloadEvidenceRecord = {
      schemaVersion: 'workload-evidence-v1',
      recordId: 'tool-1',
      taskId: 't-1',
      profile: 'structured_tool',
      contractId: STRUCTURED_TOOL_WORKLOAD_CONTRACT.contractId,
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      transport: 'success',
      responseUsability: 'usable',
      taskOutcome: 'unverified',
      verification,
      retries: 0,
      latencyMs: 10,
      timestamp: TEST_TS,
    };
    const res = await evaluateWorkload({
      tasks,
      evidence: [record],
      receiptSecret: TEST_SECRET,
    });
    expect(res.rejectedRecords.join(' ')).toContain('is not part of the coding pilot');
  });

  // --- adversarial trust-boundary tests ---------------------------------

  it('rejects a fabricated all-passed outcome that has no authentic receipt', async () => {
    const tasks = [
      { taskId: 't-1', contractId: CODING_WORKLOAD_CONTRACT.contractId, taskSignature: makeSignature(0, 1) },
    ];
    // A caller tries to hand the evaluator a record claiming success but signed with
    // a different secret (forged receipt).
    const forged = makeEvidenceRecord({
      recordId: 'forged',
      taskId: 't-1',
      secret: 'not-the-verifier-secret',
    });
    expect(forged.taskOutcome).toBe('success');
    const res = await evaluateWorkload({
      tasks,
      evidence: [forged],
      receiptSecret: TEST_SECRET,
    });
    expect(res.rejectedRecords).toHaveLength(1);
    expect(res.rejectedRecords[0]).toContain('forged');
    expect(res.rejectedRecords[0]).toContain('signature');
    // No candidate evidence survived, so no policy can score it.
    expect(res.byPolicy.memory_challenger.observedTrials).toBe(0);
    expect(res.byPolicy.best_fixed_model.observedTrials).toBe(0);
  });

  it('rejects a modified verification even when the receipt is genuine', async () => {
    const { tasks, evidence } = makeWorkload(10);
    const tampered = evidence[0];
    tampered.verification = {
      ...tampered.verification,
      criteria: tampered.verification.criteria.map((c, i) =>
        i === 0 ? { ...c, passed: !c.passed } : c
      ),
    };
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
    });
    expect(res.rejectedRecords.join(' ')).toContain(tampered.recordId);
    expect(res.rejectedRecords.join(' ')).toMatch(/recorded|receipt proves|outcome/);
  });

  it('rejects a modified test artifact digest in the receipt', async () => {
    const { tasks, evidence } = makeWorkload(10);
    const rec = evidence[0];
    rec.receipt = {
      ...rec.receipt!,
      artifacts: [{ path: 'test-report.json', sha256: 'c'.repeat(64) }],
    };
    const res = await evaluateWorkload({ tasks, evidence, receiptSecret: TEST_SECRET });
    expect(res.rejectedRecords.join(' ')).toContain(rec.recordId);
    expect(res.rejectedRecords.join(' ')).toContain('signature');
  });

  it('never counts missing required criteria as success', async () => {
    // A record claiming success with a verification that lacks required criteria
    // is rejected (outcome mismatch) and cannot become a success.
    const tasks = [
      { taskId: 't-1', contractId: CODING_WORKLOAD_CONTRACT.contractId, taskSignature: makeSignature(0, 1) },
    ];
    const record = makeEvidenceRecord({ recordId: 'incomplete', taskId: 't-1' });
    record.verification = {
      ...record.verification,
      criteria: record.verification.criteria.slice(0, 1),
    };
    const res = await evaluateWorkload({ tasks, evidence: [record], receiptSecret: TEST_SECRET });
    expect(res.rejectedRecords.join(' ')).toContain('outcome');
    expect(res.byPolicy.memory_challenger.observedTrials).toBe(0);
  });

  it('does not produce a misleading positive result when cost is unavailable', async () => {
    const { tasks, evidence } = makeWorkload(12);
    // Strip cost from every record: a missing cost must NOT be treated as zero.
    for (const r of evidence) {
      if (r.cost) r.cost.actualCostUsd = null;
    }
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg({ minHoldoutTasks: 5 }),
    });
    const mem = res.byPolicy.memory_challenger;
    expect(mem.missingCostTrials).toBeGreaterThan(0);
    expect(mem.costMeasurementComplete).toBe(false);
    expect(mem.costPerVerifiedSuccessUsd).toBeNull();
    const costCriterion = res.gates.criteria.find(
      (c) => c.name === 'cost_per_verified_success_ratio_vs_best_fixed_model'
    );
    expect(costCriterion?.available).toBe(false);
    expect(res.gates.verdict).toBe('insufficient_evidence');
    expect(res.gates.canaryAllowed).toBe(false);
  });

  it('reports missing cache telemetry as unavailable, never as zero', async () => {
    const { tasks, evidence } = makeWorkload(12);
    for (const r of evidence) {
      if (r.cost) {
        r.cost.cacheReadTokens = null;
        r.cost.cacheWriteTokens = null;
      }
    }
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg({ minHoldoutTasks: 5 }),
    });
    const mem = res.byPolicy.memory_challenger;
    expect(mem.cacheTelemetry.cacheReadTokens).toBeNull();
    expect(mem.cacheTelemetry.cacheWriteTokens).toBeNull();
    expect(mem.cacheTelemetry.recordsWithoutTelemetry).toBeGreaterThan(0);
  });

  it('aggregates cache telemetry and session cost fields when present', async () => {
    const { tasks, evidence } = makeWorkload(12);
    for (const r of evidence) {
      if (r.cost) {
        r.cost.cacheReadTokens = 7;
        r.cost.cacheWriteTokens = 3;
        r.cost.cacheMisses = 1;
        r.cost.coldCacheRebuilds = 1;
      }
      r.modelChangedInSession = true;
    }
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
    });
    const mem = res.byPolicy.memory_challenger;
    const observed = mem.observedTrials;
    expect(mem.cacheTelemetry.cacheReadTokens).toBe(7 * observed);
    expect(mem.cacheTelemetry.cacheWriteTokens).toBe(3 * observed);
    expect(mem.cacheTelemetry.cacheMisses).toBe(1 * observed);
    expect(mem.cacheTelemetry.coldCacheRebuilds).toBe(1 * observed);
    expect(mem.modelChangesInSession).toBe(observed);
    expect(mem.costMeasurementComplete).toBe(true);
  });

  it('does not let the same task inflate sample counts through duplicates', async () => {
    const { tasks, evidence } = makeWorkload(12);
    // An exact duplicate of an existing record (same recordId, same trajectory).
    const dup = { ...evidence[0] };
    const res = await evaluateWorkload({
      tasks,
      evidence: [...evidence, dup],
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
    });
    expect(res.duplicateRecords).toBe(1);
    expect(res.rejectedRecords).toEqual([]);
    const mem = res.byPolicy.memory_challenger;
    expect(mem.observedTrials).toBeLessThanOrEqual(res.holdoutIds.length);
  });

  // --- pre-registration -------------------------------------------------

  it('returns insufficient_evidence when no pre-registration is supplied', async () => {
    const { tasks, evidence } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
    });
    expect(res.preregistration).toBeNull();
    const criterion = res.gates.criteria.find((c) => c.name === 'preregistration');
    expect(criterion?.available).toBe(false);
    expect(criterion?.passed).toBe(false);
    expect(res.gates.verdict).toBe('insufficient_evidence');
    expect(res.gates.canaryAllowed).toBe(false);
  });

  it('rejects a 1970 (placeholder) pre-registration timestamp', () => {
    const old = createWorkloadPreregistration({
      primarySuccessMetric: 'lift_over_best_fixed_model',
      minPrimaryLift: 0,
      minPrimaryLiftLowerBound: 0,
      maxCostRatioVsBestFixedModel: 1.25,
      minHoldoutTasks: 20,
      registeredAt: '1970-01-01T00:00:00.000Z',
    });
    const errors = validateWorkloadPreregistration(old);
    expect(errors.join(' ')).toContain('real registration time');
  });

  it('rejects a pre-registration whose hash does not match', async () => {
    const p = prereg();
    const tampered = { ...p, minPrimaryLift: 0.5 };
    const { tasks, evidence } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: tampered,
    });
    const criterion = res.gates.criteria.find((c) => c.name === 'preregistration');
    expect(criterion?.passed).toBe(false);
    expect(criterion?.note).toContain('hash (does not match');
    expect(res.gates.verdict).toBe('insufficient_evidence');
  });

  it('reports a confidence interval for the primary lift in the gate', async () => {
    const { tasks, evidence } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg(),
    });
    const primary = res.gates.criteria.find((c) => c.name.startsWith('primary_success:'));
    expect(primary?.note).toMatch(/95% CI \[/);
  });

  it('reads thresholds from the pre-registration, not from the result', async () => {
    const { tasks, evidence } = makeWorkload();
    const strict = prereg({ minPrimaryLift: 0.9 });
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: strict,
    });
    const primary = res.gates.criteria.find((c) => c.name.startsWith('primary_success:'));
    expect(primary?.threshold).toBe(0.9);
    expect(primary?.passed).toBe(false);
    expect(res.gates.verdict).toBe('fail');
  });

  it('returns insufficient_evidence when the holdout is smaller than preregistered', async () => {
    const { tasks, evidence } = makeWorkload(8); // 16 tasks, holdout 7
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg(),
    });
    expect(res.holdoutIds.length).toBeLessThan(20);
    expect(res.gates.verdict).toBe('insufficient_evidence');
    expect(res.gates.passed).toBe(false);
    expect(res.gates.activationAllowed).toBe(false);
  });

  it('is deterministic for a given seed', async () => {
    const { tasks, evidence } = makeWorkload();
    const a = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg(),
    });
    const b = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg(),
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('restricts the candidate pool to the requested candidates', async () => {
    const { tasks, evidence } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      candidates: ['acme/coder@1'],
      splitSeed: 13,
    });
    expect(res.candidates).toEqual(['acme/coder@1']);
  });

  it('reports legacy_a3m unavailable when no legacy selector is supplied', async () => {
    const { tasks, evidence } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg(),
    });
    expect(res.byPolicy.legacy_a3m.available).toBe(false);
    const criterion = res.gates.criteria.find((c) => c.name === 'lift_vs_legacy_a3m');
    expect(criterion?.available).toBe(false);
    expect(res.gates.passed).toBe(true);
    expect(res.gates.canaryAllowed).toBe(false);
    expect(res.gates.activationAllowed).toBe(false);
  });

  it('evaluates the legacy selector when supplied and permits a canary only when it also wins', async () => {
    const { tasks, evidence } = makeWorkload();
    const res = await evaluateWorkload({
      tasks,
      evidence,
      receiptSecret: TEST_SECRET,
      splitSeed: 13,
      preregistration: prereg(),
      legacySelector: () => 'acme/reviewer@1',
    });
    expect(res.byPolicy.legacy_a3m.available).toBe(true);
    const full = res.byPolicy.memory_plus_fallback;
    expect(full.liftVsLegacyA3m).not.toBeNull();
    expect(full.liftVsLegacyA3m!.lift).toBeGreaterThan(0);
    const criterion = res.gates.criteria.find((c) => c.name === 'lift_vs_legacy_a3m');
    expect(criterion?.available).toBe(true);
    expect(res.gates.canaryAllowed).toBe(true);
    expect(res.gates.activationAllowed).toBe(false);
  });

  it('estimates workload cost before any inference is run', () => {
    expect(estimateWorkloadCost(100, 3, 0.002)).toBeCloseTo(0.6, 10);
    expect(estimateWorkloadCost(100, 3, null)).toBeNull();
    expect(estimateWorkloadCost(0, 3, 0.002)).toBe(0);
  });

  it('always forbids direct activation', () => {
    const base = {
      holdoutIds: Array.from({ length: 30 }, (_, i) => `t-${i}`),
      byPolicy: {
        legacy_a3m: { selectionCoverage: 1, observedTrials: 30 },
        best_fixed_model: {
          costPerVerifiedSuccessUsd: 0.02,
          costMeasurementComplete: true,
          missingCostTrials: 0,
          liftVsBestFixedModel: null,
        },
        memory_challenger: { selectionCoverage: 1, verifiedSuccessRate: 1 },
        memory_plus_fallback: {
          liftVsBestFixedModel: { lift: 0.2, ciLo: 0.1, ciHi: 0.3 },
          liftVsLegacyA3m: { lift: 0.2, ciLo: 0.1, ciHi: 0.3 },
          costPerVerifiedSuccessUsd: 0.01,
          costMeasurementComplete: true,
          missingCostTrials: 0,
          cacheTelemetry: { recordsWithoutTelemetry: 0 },
        },
      },
      legacyAvailable: true,
      preregistration: prereg(),
      preregistrationErrors: [],
    };
    const result = evaluateWorkloadGates(base as never);
    expect(result.activationAllowed).toBe(false);
  });
});
