/**
 * Workload evidence ledger (coding pilot): auditability, replay, privacy,
 * receipt authentication, export and deletion.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CODING_WORKLOAD_CONTRACT } from '../../src/evaluation/workloadContract';
import {
  RAW_CONTENT_FIELDS,
  WorkloadEvidenceLedger,
  WORKLOAD_EVIDENCE_SCHEMA_VERSION,
  auditWorkloadLedger,
  replayWorkloadRecord,
  validateWorkloadEvidenceRecord,
  type WorkloadEvidenceRecord,
} from '../../src/learning/workloadLedger';
import {
  TEST_SECRET,
  TEST_TS,
  makeEvidenceRecord,
  makeReceipt,
} from '../helpers/workloadFixtures';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'a3m-workload-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeRecord(overrides: Partial<WorkloadEvidenceRecord> = {}): WorkloadEvidenceRecord {
  const { recordId, taskId, ...rest } = overrides;
  return {
    ...makeEvidenceRecord({
      recordId: recordId ?? 'rec-1',
      taskId: taskId ?? 'task-1',
      provider: 'openai',
      model: 'gpt-4o-2024-08-06',
      modelVersion: '2024-08-06',
      costUsd: 0.012,
      latencyMs: 850,
      timeToSuccessMs: 850,
      timestamp: TEST_TS,
    }),
    ...rest,
  };
}

describe('workload evidence record validation', () => {
  it('accepts a complete, receipt-backed record', () => {
    expect(
      validateWorkloadEvidenceRecord(makeRecord(), {
        contract: CODING_WORKLOAD_CONTRACT,
        receiptSecret: TEST_SECRET,
      })
    ).toEqual([]);
  });

  it('rejects a verified outcome that has no receipt', () => {
    const rec = makeRecord();
    delete rec.receipt;
    const errors = validateWorkloadEvidenceRecord(rec, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: TEST_SECRET,
    });
    expect(errors.join(' ')).toContain('receipt (required for a verified outcome)');
  });

  it('rejects a forged receipt (wrong signature)', () => {
    const rec = makeRecord();
    rec.receipt = makeReceipt({ taskId: rec.taskId, secret: 'some-other-secret' });
    const errors = validateWorkloadEvidenceRecord(rec, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: TEST_SECRET,
    });
    expect(errors.join(' ')).toContain('signature');
  });

  it('rejects a receipt that was signed for a different task', () => {
    const rec = makeRecord();
    rec.receipt = makeReceipt({ taskId: 'another-task' });
    const errors = validateWorkloadEvidenceRecord(rec, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: TEST_SECRET,
    });
    expect(errors.join(' ')).toContain('taskId (does not match the task)');
  });

  it('rejects a receipt bound to a different trajectory', () => {
    const rec = makeRecord();
    rec.receipt = makeReceipt({
      taskId: rec.taskId,
      trajectoryId: 'some-other-trajectory',
      attemptIds: [rec.recordId],
    });
    const errors = validateWorkloadEvidenceRecord(rec, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: TEST_SECRET,
    });
    expect(errors.join(' ')).toContain('trajectoryId (does not match the trajectory)');
  });

  it('rejects a receipt that does not bind this attempt id', () => {
    const rec = makeRecord();
    rec.receipt = makeReceipt({
      taskId: rec.taskId,
      trajectoryId: rec.trajectoryId!,
      attemptIds: ['some-other-record-id'],
    });
    const errors = validateWorkloadEvidenceRecord(rec, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: TEST_SECRET,
    });
    expect(errors.join(' ')).toContain('attemptIds (do not include this attempt)');
  });

  it('rejects one receipt being applied to several records outside its attemptIds', () => {
    // A receipt for record r1 attached to record r2 (same task and candidate).
    const r1 = makeRecord({ recordId: 'r1', taskId: 't1' });
    const r2 = makeRecord({ recordId: 'r2', taskId: 't1' });
    r2.receipt = r1.receipt;
    const errors = validateWorkloadEvidenceRecord(r2, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: TEST_SECRET,
    });
    expect(errors.join(' ')).toContain('attemptIds (do not include this attempt)');
  });

  it('rejects a record whose verification was edited after the receipt was signed', () => {
    const rec = makeRecord();
    rec.verification = {
      ...rec.verification,
      criteria: rec.verification.criteria.map((c) =>
        c.criterionId === 'tests_pass' ? { ...c, passed: false } : c
      ),
    };
    const errors = validateWorkloadEvidenceRecord(rec, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: TEST_SECRET,
    });
    expect(errors.join(' ')).toContain('recorded');
    expect(errors.join(' ')).toContain('receipt proves');
  });

  it('rejects a receipt whose signing secret is wrong', () => {
    const rec = makeRecord();
    const errors = validateWorkloadEvidenceRecord(rec, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: 'wrong-secret',
    });
    expect(errors.join(' ')).toContain('signature');
  });

  it('rejects a verified outcome when no receipt secret is supplied', () => {
    const errors = validateWorkloadEvidenceRecord(makeRecord(), {
      contract: CODING_WORKLOAD_CONTRACT,
    });
    expect(errors.join(' ')).toContain('cannot be authenticated without a receipt secret');
  });

  it('rejects raw prompt / completion fields by default, including nested ones', () => {
    const withPrompt = { ...makeRecord(), prompt: 'solve this' } as unknown as WorkloadEvidenceRecord;
    const errors = validateWorkloadEvidenceRecord(withPrompt);
    expect(errors.join(' ')).toContain('raw content fields');

    const nested = {
      ...makeRecord(),
      verification: { ...makeRecord().verification, completion: 'the answer' },
    } as unknown as WorkloadEvidenceRecord;
    expect(validateWorkloadEvidenceRecord(nested).join(' ')).toContain('raw content fields');
  });

  it('lists exactly the forbidden raw-content field names', () => {
    expect(RAW_CONTENT_FIELDS).toContain('prompt');
    expect(RAW_CONTENT_FIELDS).toContain('completion');
    expect(RAW_CONTENT_FIELDS).toContain('messages');
  });

  it('allows raw content only with explicit consent', () => {
    const withPrompt = { ...makeRecord(), prompt: 'solve this' } as unknown as WorkloadEvidenceRecord;
    expect(
      validateWorkloadEvidenceRecord(withPrompt, {
        allowRawContent: true,
        contract: CODING_WORKLOAD_CONTRACT,
        receiptSecret: TEST_SECRET,
      })
    ).toEqual([]);
  });

  it('rejects a record whose taskOutcome disagrees with its verification', () => {
    const bad = makeRecord({ taskOutcome: 'failure' });
    expect(
      validateWorkloadEvidenceRecord(bad, {
        contract: CODING_WORKLOAD_CONTRACT,
        receiptSecret: TEST_SECRET,
      }).join(' ')
    ).toContain('taskOutcome');
  });

  it('rejects a verification scoped to a different property', () => {
    const base = makeRecord();
    const bad = {
      ...base,
      verification: { ...base.verification, verifiedProperty: 'something_else' },
    };
    expect(
      validateWorkloadEvidenceRecord(bad, {
        contract: CODING_WORKLOAD_CONTRACT,
        receiptSecret: TEST_SECRET,
      }).join(' ')
    ).toContain('verifiedProperty');
  });

  it('rejects missing verifier identity and version', () => {
    const base = makeRecord();
    const bad = {
      ...base,
      verification: { ...base.verification, verifierId: '', verifierVersion: '' },
    };
    const errors = validateWorkloadEvidenceRecord(bad);
    expect(errors).toContain('verification.verifierId');
    expect(errors).toContain('verification.verifierVersion');
  });

  it('rejects negative cost, negative latency and non-integer retries', () => {
    const bad = makeRecord({
      cost: { actualCostUsd: -1 },
      latencyMs: -5,
      retries: 1.5,
    });
    const errors = validateWorkloadEvidenceRecord(bad);
    expect(errors).toContain('cost.actualCostUsd');
    expect(errors).toContain('retries');
  });

  it('rejects invalid cache telemetry values', () => {
    const bad = makeRecord({
      cost: { actualCostUsd: 0.01, cacheReadTokens: -1, cacheWriteTokens: -1, cacheMisses: -1, coldCacheRebuilds: -1 },
    });
    const errors = validateWorkloadEvidenceRecord(bad);
    expect(errors).toContain('cost.cacheReadTokens');
    expect(errors).toContain('cost.cacheWriteTokens');
    expect(errors).toContain('cost.cacheMisses');
    expect(errors).toContain('cost.coldCacheRebuilds');
  });
});

describe('workload evidence ledger', () => {
  it('appends, lists and exports records', () => {
    const ledger = new WorkloadEvidenceLedger();
    expect(
      ledger.append(
        makeRecord({ recordId: 'r1', taskId: 't1' }),
        CODING_WORKLOAD_CONTRACT,
        TEST_SECRET
      )
    ).toBe(true);
    expect(
      ledger.append(
        makeRecord({ recordId: 'r2', taskId: 't2' }),
        CODING_WORKLOAD_CONTRACT,
        TEST_SECRET
      )
    ).toBe(true);
    expect(ledger.count()).toBe(2);
    const exp = ledger.exportAll();
    expect(exp.schemaVersion).toBe('workload-evidence-export-v1');
    expect(exp.count).toBe(2);
    expect(exp.records.map((r) => r.recordId)).toEqual(['r1', 'r2']);
  });

  it('rejects a record that fails validation', () => {
    const ledger = new WorkloadEvidenceLedger();
    const bad = makeRecord({ latencyMs: -1 });
    expect(ledger.append(bad, CODING_WORKLOAD_CONTRACT, TEST_SECRET)).toBe(false);
    expect(ledger.count()).toBe(0);
  });

  it('rejects a verified record without a receipt', () => {
    const ledger = new WorkloadEvidenceLedger();
    const bad = makeRecord({ recordId: 'r1', taskId: 't1' });
    delete bad.receipt;
    expect(ledger.append(bad, CODING_WORKLOAD_CONTRACT, TEST_SECRET)).toBe(false);
    expect(ledger.count()).toBe(0);
  });

  it('persists to JSONL and reloads from disk', () => {
    const filePath = join(dir, 'workload-evidence.jsonl');
    const ledger = new WorkloadEvidenceLedger({ filePath });
    ledger.append(
      makeRecord({ recordId: 'r1', taskId: 't1' }),
      CODING_WORKLOAD_CONTRACT,
      TEST_SECRET
    );
    ledger.append(
      makeRecord({ recordId: 'r2', taskId: 't2' }),
      CODING_WORKLOAD_CONTRACT,
      TEST_SECRET
    );
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf8').trim().split('\n')).toHaveLength(2);

    const reloaded = new WorkloadEvidenceLedger({ filePath });
    expect(reloaded.count()).toBe(2);
    expect(reloaded.list()[0].recordId).toBe('r1');
  });

  it('supports customer-controlled export to a file', () => {
    const ledger = new WorkloadEvidenceLedger();
    ledger.append(makeRecord(), CODING_WORKLOAD_CONTRACT, TEST_SECRET);
    const out = join(dir, 'export.json');
    ledger.exportTo(out);
    const parsed = JSON.parse(readFileSync(out, 'utf8'));
    expect(parsed.count).toBe(1);
    expect(parsed.records[0].recordId).toBe('rec-1');
  });

  it('supports customer-controlled deletion by task and of everything', () => {
    const filePath = join(dir, 'ledger.jsonl');
    const ledger = new WorkloadEvidenceLedger({ filePath });
    ledger.append(
      makeRecord({ recordId: 'r1', taskId: 't1' }),
      CODING_WORKLOAD_CONTRACT,
      TEST_SECRET
    );
    ledger.append(
      makeRecord({ recordId: 'r2', taskId: 't1' }),
      CODING_WORKLOAD_CONTRACT,
      TEST_SECRET
    );
    ledger.append(
      makeRecord({ recordId: 'r3', taskId: 't2' }),
      CODING_WORKLOAD_CONTRACT,
      TEST_SECRET
    );
    expect(ledger.deleteTask('t1')).toBe(2);
    expect(ledger.count()).toBe(1);
    expect(ledger.list()[0].taskId).toBe('t2');
    const reloaded = new WorkloadEvidenceLedger({ filePath });
    expect(reloaded.count()).toBe(1);
    expect(ledger.deleteAll()).toBe(1);
    expect(ledger.count()).toBe(0);
    expect(new WorkloadEvidenceLedger({ filePath }).count()).toBe(0);
  });

  it('returns copies so callers cannot mutate stored records', () => {
    const ledger = new WorkloadEvidenceLedger();
    ledger.append(makeRecord(), CODING_WORKLOAD_CONTRACT, TEST_SECRET);
    const list = ledger.list();
    list[0].taskId = 'mutated';
    expect(ledger.list()[0].taskId).toBe('task-1');
  });
});

describe('workload evidence audit and replay', () => {
  const contracts = new Map([
    [CODING_WORKLOAD_CONTRACT.contractId, CODING_WORKLOAD_CONTRACT],
  ]);

  it('replays a receipt-backed record to the same outcome', () => {
    const record = makeRecord();
    const replayed = replayWorkloadRecord(record, CODING_WORKLOAD_CONTRACT, {
      receiptSecret: TEST_SECRET,
    });
    expect(replayed.outcome).toBe(record.taskOutcome);
  });

  it('refuses to replay a record whose receipt cannot be authenticated', () => {
    const record = makeRecord();
    expect(() => replayWorkloadRecord(record, CODING_WORKLOAD_CONTRACT)).toThrow(
      /receipt \(cannot be authenticated/
    );
  });

  it('refuses to replay a record with a forged receipt', () => {
    const record = makeRecord();
    record.receipt = makeReceipt({ taskId: record.taskId, secret: 'other' });
    expect(() =>
      replayWorkloadRecord(record, CODING_WORKLOAD_CONTRACT, { receiptSecret: TEST_SECRET })
    ).toThrow(/signature/);
  });

  it('refuses to replay a record that is not valid against the contract', () => {
    const record = makeRecord();
    record.verification = { ...record.verification, verifiedProperty: 'wrong' };
    expect(() =>
      replayWorkloadRecord(record, CODING_WORKLOAD_CONTRACT, { receiptSecret: TEST_SECRET })
    ).toThrow(/Cannot replay/);
  });

  it('audits a consistent, receipt-backed ledger as ok', () => {
    const audit = auditWorkloadLedger([makeRecord()], contracts, {
      receiptSecret: TEST_SECRET,
    });
    expect(audit.ok).toBe(true);
    expect(audit.checked).toBe(1);
    expect(audit.issues).toEqual([]);
  });

  it('flags a recorded outcome that its criteria do not prove', () => {
    const base = makeRecord();
    const tampered: WorkloadEvidenceRecord = {
      ...base,
      taskOutcome: 'success',
      verification: {
        ...base.verification,
        criteria: base.verification.criteria.map((c) =>
          c.criterionId === 'tests_pass' ? { ...c, passed: false } : c
        ),
        outcome: 'success',
      },
    };
    const audit = auditWorkloadLedger([tampered], contracts, { receiptSecret: TEST_SECRET });
    expect(audit.ok).toBe(false);
    expect(audit.issues.join(' ')).toMatch(/criteria give|receipt proves/);
  });

  it('flags a forged receipt during audit', () => {
    const rec = makeRecord();
    rec.receipt = makeReceipt({ taskId: rec.taskId, secret: 'forged' });
    const audit = auditWorkloadLedger([rec], contracts, { receiptSecret: TEST_SECRET });
    expect(audit.ok).toBe(false);
    expect(audit.issues.join(' ')).toContain('signature');
  });

  it('flags a record whose contract is not registered', () => {
    const audit = auditWorkloadLedger([makeRecord({ contractId: 'unregistered' })], contracts, {
      receiptSecret: TEST_SECRET,
    });
    expect(audit.ok).toBe(false);
    expect(audit.issues.join(' ')).toContain('no contract registered');
  });
});
