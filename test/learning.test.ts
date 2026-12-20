/**
 * Stage E: durable, idempotent learning ledger and deterministic replay.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  InMemoryLedger,
  JsonlFileLedger,
  assertPrivacySafe,
  type LearningEvent,
} from '../src/learning/eventLedger';
import { applyLearningEvent } from '../src/learning/posteriorUpdater';
import { replay } from '../src/learning/replayEngine';
import { PosteriorStore, posteriorKey } from '../src/decision/posteriorStore';
import { EcologicalMemory } from '../src/ecology/ecologicalMemory';

const NICHE = { coding: 1 };
const KEY = posteriorKey('p/m@1', 'coding');

let n = 0;
function ev(over: Partial<LearningEvent> = {}): LearningEvent {
  n++;
  return {
    eventId: `e${n}`,
    requestId: 'r1',
    type: 'attempt_finished',
    taskNiche: NICHE,
    featureSchemaVersion: 'f1',
    provider: 'p',
    model: 'm',
    modelVersion: '1',
    decisionPolicyVersion: 'policy-v1',
    timestamp: new Date(1_700_000_000_000 + n * 1000).toISOString(),
    ...over,
  };
}

describe('ledger', () => {
  it('is idempotent by eventId', () => {
    const l = new InMemoryLedger();
    const e = ev();
    expect(l.append(e)).toBe(true);
    expect(l.append(e)).toBe(false);
    expect(l.all()).toHaveLength(1);
  });

  it('rejects prompts and credentials', () => {
    expect(() =>
      assertPrivacySafe({ ...ev(), prompt: 'customer data' } as unknown as LearningEvent)
    ).toThrow(/private field/);
    expect(() =>
      assertPrivacySafe({ ...ev(), provider: 'p', authorization: 'Bearer x' } as unknown as LearningEvent)
    ).toThrow(/private field/);
  });

  it('round-trips through the durable JSONL backend', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-ledger-'));
    try {
      const path = join(dir, 'nested', 'ledger.jsonl');
      const writer = new JsonlFileLedger(path);
      const e1 = ev();
      const e2 = ev({ type: 'verification_completed', taskOutcome: 'success', verifierScore: 0.9 });
      expect(writer.append(e1)).toBe(true);
      expect(writer.append(e2)).toBe(true);
      expect(writer.append(e1)).toBe(false); // idempotent across instances

      const reader = new JsonlFileLedger(path);
      expect(reader.all().map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId]);
      expect(reader.has(e1.eventId)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('attribution', () => {
  it('an attempt updates transport, latency and cost only', () => {
    const store = new PosteriorStore();
    const seen = new Set<string>();
    const e = ev({ transportOutcome: 'success', latencyMs: 120, actualCost: 0.002 });
    expect(applyLearningEvent(e, { store }, seen, 1000).status).toBe('applied');
    expect(store.getTransport(KEY).samples).toBe(1);
    expect(store.getQuality(KEY).samples).toBe(0); // never inferred from transport
    expect(store.snapshot(KEY).latencyMs.n).toBe(1);
  });

  it('a failed transport does not lower task quality', () => {
    const store = new PosteriorStore();
    applyLearningEvent(ev({ transportOutcome: 'timeout' }), { store }, new Set(), 1000);
    expect(store.getQuality(KEY).alpha).toBe(1);
    expect(store.getTransport(KEY).beta).toBe(2);
  });

  it('only verification updates quality, using the verifier score', () => {
    const store = new PosteriorStore();
    const seen = new Set<string>();
    const e = ev({ type: 'verification_completed', taskOutcome: 'success', verifierScore: 0.8, verifierId: 'unit-tests' });
    expect(applyLearningEvent(e, { store }, seen, 2000).status).toBe('applied');
    const q = store.getQuality(KEY);
    expect(q.alpha).toBeCloseTo(1.8, 9);
    expect(q.beta).toBeCloseTo(1.2, 9);
    expect(store.getTransport(KEY).samples).toBe(0);
  });

  it('unverified is not failure', () => {
    const store = new PosteriorStore();
    const r = applyLearningEvent(
      ev({ type: 'verification_completed', taskOutcome: 'unverified', verifierScore: 0 }),
      { store },
      new Set(),
      0
    );
    expect(r.status).toBe('not_learnable');
    expect(store.getQuality(KEY).samples).toBe(0);
  });

  it('verification without a score is not learnable', () => {
    const store = new PosteriorStore();
    expect(
      applyLearningEvent(ev({ type: 'verification_completed', taskOutcome: 'success' }), { store }, new Set(), 0).status
    ).toBe('not_learnable');
  });

  it('event types without a learnable payload are skipped', () => {
    const store = new PosteriorStore();
    expect(applyLearningEvent(ev({ type: 'routing_decision' }), { store }, new Set(), 0).status).toBe('not_learnable');
  });

  it('isolates model versions', () => {
    const store = new PosteriorStore();
    applyLearningEvent(ev({ modelVersion: '2', transportOutcome: 'success' }), { store }, new Set(), 0);
    expect(store.getTransport(KEY).samples).toBe(0);
    expect(store.getTransport(posteriorKey('p/m@2', 'coding')).samples).toBe(1);
  });

  it('feeds verified outcomes into ecology', () => {
    const store = new PosteriorStore();
    const ecology = new EcologicalMemory();
    applyLearningEvent(
      ev({ type: 'verification_completed', taskOutcome: 'success', verifierScore: 1, posteriorUncertainty: 0.5 }),
      { store, ecology },
      new Set(),
      0
    );
    expect(ecology.pheromone.get('coding|p|m@1', 0)).toBeGreaterThan(0);
  });
});

describe('replay', () => {
  const events: LearningEvent[] = [
    ev({ type: 'attempt_finished', transportOutcome: 'success', latencyMs: 100, actualCost: 0.001 }),
    ev({ type: 'attempt_finished', transportOutcome: 'timeout', latencyMs: 5000 }),
    ev({ type: 'verification_completed', taskOutcome: 'success', verifierScore: 0.9, verifierId: 'v1' }),
    ev({ type: 'verification_completed', taskOutcome: 'partial', verifierScore: 0.4, verifierId: 'v1' }),
    ev({ type: 'verification_completed', taskOutcome: 'unverified' }),
    ev({ type: 'routing_decision' }),
  ];

  it('rebuilds deterministically, independent of input order', () => {
    const a = replay(events);
    const b = replay([...events].reverse());
    expect(a.store.exportState()).toEqual(b.store.exportState());
    expect(a.applied).toBe(4);
    expect(a.skipped).toBe(2);
  });

  it('counts duplicates instead of double-applying', () => {
    const r = replay([...events, events[0], events[2]]);
    expect(r.duplicates).toBe(2);
    const once = replay(events);
    expect(r.store.exportState()).toEqual(once.store.exportState());
  });

  it('is reproducible from seeds-independent state (no clock dependence)', () => {
    const r1 = replay(events);
    const r2 = replay(events);
    expect(r1.store.exportState()).toEqual(r2.store.exportState());
  });
});
