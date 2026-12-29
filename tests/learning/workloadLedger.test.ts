/**
 * Workload evidence ledger (V4 PR 3): auditability, replay, privacy, export and deletion.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CODING_WORKLOAD_CONTRACT,
  evaluateWorkloadContract,
} from '../../src/evaluation/workloadContract';
import {
  RAW_CONTENT_FIELDS,
  WorkloadEvidenceLedger,
  WORKLOAD_EVIDENCE_SCHEMA_VERSION,
  auditWorkloadLedger,
  replayWorkloadRecord,
  validateWorkloadEvidenceRecord,
  type WorkloadEvidenceRecord,
} from '../../src/learning/workloadLedger';

const TS = '2026-12-29T00:00:00.000Z';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'a3m-workload-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeRecord(overrides: Partial<WorkloadEvidenceRecord> = {}): WorkloadEvidenceRecord {
  const verification = evaluateWorkloadContract(
    CODING_WORKLOAD_CONTRACT,
    CODING_WORKLOAD_CONTRACT.criteria.map((c) => ({ criterionId: c.id, passed: true })),
    { timestamp: TS }
  );
  return {
    schemaVersion: WORKLOAD_EVIDENCE_SCHEMA_VERSION,
    recordId: 'rec-1',
    taskId: 'task-1',
    profile: 'coding',
    contractId: CODING_WORKLOAD_CONTRACT.contractId,
    provider: 'openai',
    model: 'gpt-4o-2024-08-06',
    modelVersion: '2024-08-06',
    modelVersionSource: 'exact_version',
    transport: 'success',
    responseUsability: 'usable',
    taskOutcome: 'success',
    verification,
    cost: { actualCostUsd: 0.012, promptTokens: 1200, completionTokens: 300 },
    retries: 0,
    latencyMs: 850,
    timeToSuccessMs: 850,
    timestamp: TS,
    ...overrides,
  };
}

describe('workload evidence record validation', () => {
  it('accepts a complete, verifiable record', () => {
    expect(
      validateWorkloadEvidenceRecord(makeRecord(), { contract: CODING_WORKLOAD_CONTRACT })
    ).toEqual([]);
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
    expect(validateWorkloadEvidenceRecord(withPrompt, { allowRawContent: true })).toEqual([]);
  });

  it('rejects a record whose taskOutcome disagrees with its verification', () => {
    const bad = makeRecord({ taskOutcome: 'failure' });
    expect(validateWorkloadEvidenceRecord(bad, { contract: CODING_WORKLOAD_CONTRACT }).join(' ')).toContain(
      'taskOutcome'
    );
  });

  it('rejects a verification scoped to a different property', () => {
    const base = makeRecord();
    const bad = {
      ...base,
      verification: { ...base.verification, verifiedProperty: 'something_else' },
    };
    expect(validateWorkloadEvidenceRecord(bad, { contract: CODING_WORKLOAD_CONTRACT }).join(' ')).toContain(
      'verifiedProperty'
    );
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
    expect(errors).toContain('latencyMs');
    expect(errors).toContain('retries');
  });
});

describe('workload evidence ledger', () => {
  it('appends, lists and exports records', () => {
    const ledger = new WorkloadEvidenceLedger();
    expect(ledger.append(makeRecord({ recordId: 'r1', taskId: 't1' }), CODING_WORKLOAD_CONTRACT)).toBe(true);
    expect(ledger.append(makeRecord({ recordId: 'r2', taskId: 't2' }), CODING_WORKLOAD_CONTRACT)).toBe(true);
    expect(ledger.count()).toBe(2);
    const exp = ledger.exportAll();
    expect(exp.schemaVersion).toBe('workload-evidence-export-v1');
    expect(exp.count).toBe(2);
    expect(exp.records.map((r) => r.recordId)).toEqual(['r1', 'r2']);
  });

  it('rejects a record that fails validation', () => {
    const ledger = new WorkloadEvidenceLedger();
    const bad = makeRecord({ latencyMs: -1 });
    expect(ledger.append(bad, CODING_WORKLOAD_CONTRACT)).toBe(false);
    expect(ledger.count()).toBe(0);
  });

  it('persists to JSONL and reloads from disk', () => {
    const filePath = join(dir, 'workload-evidence.jsonl');
    const ledger = new WorkloadEvidenceLedger({ filePath });
    ledger.append(makeRecord({ recordId: 'r1', taskId: 't1' }), CODING_WORKLOAD_CONTRACT);
    ledger.append(makeRecord({ recordId: 'r2', taskId: 't2' }), CODING_WORKLOAD_CONTRACT);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf8').trim().split('\n')).toHaveLength(2);

    const reloaded = new WorkloadEvidenceLedger({ filePath });
    expect(reloaded.count()).toBe(2);
    expect(reloaded.list()[0].recordId).toBe('r1');
  });

  it('supports customer-controlled export to a file', () => {
    const ledger = new WorkloadEvidenceLedger();
    ledger.append(makeRecord(), CODING_WORKLOAD_CONTRACT);
    const out = join(dir, 'export.json');
    ledger.exportTo(out);
    const parsed = JSON.parse(readFileSync(out, 'utf8'));
    expect(parsed.count).toBe(1);
    expect(parsed.records[0].recordId).toBe('rec-1');
  });

  it('supports customer-controlled deletion by task and of everything', () => {
    const filePath = join(dir, 'ledger.jsonl');
    const ledger = new WorkloadEvidenceLedger({ filePath });
    ledger.append(makeRecord({ recordId: 'r1', taskId: 't1' }), CODING_WORKLOAD_CONTRACT);
    ledger.append(makeRecord({ recordId: 'r2', taskId: 't1' }), CODING_WORKLOAD_CONTRACT);
    ledger.append(makeRecord({ recordId: 'r3', taskId: 't2' }), CODING_WORKLOAD_CONTRACT);
    expect(ledger.deleteTask('t1')).toBe(2);
    expect(ledger.count()).toBe(1);
    expect(ledger.list()[0].taskId).toBe('t2');
    // deletion is persisted
    const reloaded = new WorkloadEvidenceLedger({ filePath });
    expect(reloaded.count()).toBe(1);
    expect(ledger.deleteAll()).toBe(1);
    expect(ledger.count()).toBe(0);
    expect(new WorkloadEvidenceLedger({ filePath }).count()).toBe(0);
  });

  it('returns copies so callers cannot mutate stored records', () => {
    const ledger = new WorkloadEvidenceLedger();
    ledger.append(makeRecord(), CODING_WORKLOAD_CONTRACT);
    const list = ledger.list();
    list[0].taskId = 'mutated';
    expect(ledger.list()[0].taskId).toBe('task-1');
  });
});

describe('workload evidence audit and replay', () => {
  const contracts = new Map([[CODING_WORKLOAD_CONTRACT.contractId, CODING_WORKLOAD_CONTRACT]]);

  it('replays a record to the same outcome', () => {
    const record = makeRecord();
    const replayed = replayWorkloadRecord(record, CODING_WORKLOAD_CONTRACT);
    expect(replayed.outcome).toBe(record.taskOutcome);
  });

  it('refuses to replay a record that is not valid against the contract', () => {
    const record = makeRecord({
      verification: { ...makeRecord().verification, verifiedProperty: 'wrong' },
    });
    expect(() => replayWorkloadRecord(record, CODING_WORKLOAD_CONTRACT)).toThrow(/Cannot replay/);
  });

  it('audits a consistent ledger as ok', () => {
    const audit = auditWorkloadLedger([makeRecord()], contracts);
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
        outcome: 'success', // inconsistent with the criteria
      },
    };
    const audit = auditWorkloadLedger([tampered], contracts);
    expect(audit.ok).toBe(false);
    expect(audit.issues.join(' ')).toContain('criteria give');
  });

  it('flags a record whose contract is not registered', () => {
    const audit = auditWorkloadLedger([makeRecord({ contractId: 'unregistered' })], contracts);
    expect(audit.ok).toBe(false);
    expect(audit.issues.join(' ')).toContain('no contract registered');
  });
});
