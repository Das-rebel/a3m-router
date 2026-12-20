/**
 * Ledger export/import/migration and the verifier→harness adapter.
 */

import { describe, expect, it } from 'vitest';
import {
  InMemoryLedger,
  LEDGER_SCHEMA_VERSION,
  exportLedger,
  importLedger,
  migrateLedgerPayload,
  validateLearningEvent,
  type LearningEvent,
} from '../src/learning/eventLedger';
import { VerifierRegistry, harnessVerifier, type Verifier } from '../src/evaluation/verifierRegistry';

let n = 0;
function ev(over: Partial<LearningEvent> = {}): LearningEvent {
  n++;
  return {
    eventId: `e${n}`,
    requestId: 'r1',
    type: 'attempt_finished',
    taskNiche: { coding: 1 },
    featureSchemaVersion: 'f1',
    provider: 'p',
    model: 'm',
    modelVersion: '1',
    transportOutcome: 'success',
    decisionPolicyVersion: 'policy-v1',
    timestamp: new Date(1_700_000_000_000 + n * 1000).toISOString(),
    ...over,
  };
}

describe('ledger export / import', () => {
  it('round-trips with a schema version and is idempotent', () => {
    const src = new InMemoryLedger();
    src.append(ev());
    src.append(ev());
    const payload = exportLedger(src);
    expect(payload.schemaVersion).toBe(LEDGER_SCHEMA_VERSION);
    expect(payload.events).toHaveLength(2);

    const dst = new InMemoryLedger();
    expect(importLedger(dst, payload)).toMatchObject({ imported: 2, duplicates: 0, skipped: 0 });
    expect(importLedger(dst, payload)).toMatchObject({ imported: 0, duplicates: 2, skipped: 0 });
    expect(dst.all()).toHaveLength(2);
  });

  it('migrates a legacy unversioned array', () => {
    const r = migrateLedgerPayload([ev(), ev()]);
    expect(r.schemaVersion).toBe(LEDGER_SCHEMA_VERSION);
    expect(r.migratedFrom).toBe('unversioned-array');
    expect(r.events).toHaveLength(2);

    const dst = new InMemoryLedger();
    expect(importLedger(dst, [ev(), ev()])).toMatchObject({ imported: 2, migratedFrom: 'unversioned-array' });
  });

  it('rejects a future schema instead of partially reading it', () => {
    expect(() => migrateLedgerPayload({ schemaVersion: 'learning-ledger-v99', events: [] })).toThrow(/Unsupported/);
    expect(() => migrateLedgerPayload({ events: [] })).toThrow(/schemaVersion/);
    expect(() => migrateLedgerPayload(42)).toThrow(/Unrecognised/);
  });

  it('skips malformed and privacy-violating events with reasons', () => {
    const dst = new InMemoryLedger();
    const bad = { eventId: 'x' } as unknown as LearningEvent;
    const leaky = { ...ev(), prompt: 'secret customer text' } as unknown as LearningEvent;
    const r = importLedger(dst, { schemaVersion: LEDGER_SCHEMA_VERSION, events: [ev(), bad, leaky] });
    expect(r.imported).toBe(1);
    expect(r.skipped).toBe(2);
    expect(r.skippedReasons.join(' ')).toMatch(/missing|private field/);
    expect(dst.all()).toHaveLength(1);
  });

  it('validates required fields', () => {
    expect(validateLearningEvent(ev())).toEqual([]);
    expect(validateLearningEvent({ ...ev(), eventId: undefined })).toContain('eventId');
    expect(validateLearningEvent(ev({ taskNiche: undefined as never }))).toContain('taskNiche');
  });
});

describe('verifier → harness adapter', () => {
  const det: Verifier<string> = {
    id: 'unit-tests',
    version: '1',
    kind: 'deterministic',
    reliabilityPrior: 0.9,
    verify: (s) => ({ verified: s === 'pass', score: s === 'pass' ? 1 : 0, confidence: 0.95 }),
  };
  const model: Verifier<string> = {
    id: 'judge',
    version: '1',
    kind: 'model',
    reliabilityPrior: 0.5,
    verify: () => ({ verified: true, score: 1, confidence: 0.4 }),
  };

  it('returns the registry verdict in the harness shape', async () => {
    const reg = new VerifierRegistry();
    reg.register(det);
    const verify = harnessVerifier<string>(reg, { extract: (s) => s });
    expect(await verify('pass')).toMatchObject({ verified: true, score: 1, verifierId: 'unit-tests' });
    const confidence = (await verify('pass')).confidence;
    expect(confidence).toBeGreaterThan(0);
    expect(confidence).toBeLessThanOrEqual(1);
  });

  it('does not let a model verifier decide unless explicitly allowed', async () => {
    const reg = new VerifierRegistry();
    reg.register(model);
    const strict = harnessVerifier<string>(reg, { extract: (s) => s });
    const permissive = harnessVerifier<string>(reg, { extract: (s) => s, allowModelVerifier: true });
    expect((await strict('x')).verified).toBe(false);
    expect((await permissive('x')).verified).toBe(true);
  });

  it('reports no verifier honestly', async () => {
    const reg = new VerifierRegistry();
    const r = await harnessVerifier<string>(reg, { extract: (s) => s })('x');
    expect(r.verified).toBe(false);
    expect(r.verifierId).toBe('none');
    expect(r.confidence).toBe(0);
  });
});
