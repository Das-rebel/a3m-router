/**
 * V4 Phase 1 correctness foundations:
 * - versioned memory event schema + validation
 * - idempotent ingestion
 * - request/attempt lifecycle separation
 * - explicit verifier identity, reliability and evidence provenance
 * - correct treatment of unknown / unverified / failed / stale / superseded evidence
 * - deterministic, idempotent replay with the new fields
 * - migration / backward compatibility of historical events
 */

import { describe, expect, it } from 'vitest';
import {
  InMemoryLedger,
  InvalidLearningEventError,
  LEARNING_EVENT_SCHEMA_VERSION,
  LEGACY_EVENT_SCHEMA_VERSION,
  eventSchemaVersionOf,
  eventScope,
  exportLedger,
  importLedger,
  isAttemptScopedEvent,
  isRequestScopedEvent,
  migrateLearningEvent,
  validateLearningEvent,
  type LearningEvent,
} from '../src/learning/eventLedger';
import { PosteriorStore, posteriorKey } from '../src/decision/posteriorStore';
import { candidateIdentity } from '../src/identity/candidateIdentity';
import {
  applyLearningEvent,
  candidateKey,
  verificationWeight,
} from '../src/learning/posteriorUpdater';
import { replay } from '../src/learning/replayEngine';
import { FeedbackAttributor } from '../src/learning/feedbackAttribution';

const NICHE = { coding: 1 };
const KEY = posteriorKey(candidateIdentity('p', 'm', '1'), 'coding');

let seq = 0;
/** A valid v1 event: attempt-scoped by default, with an attemptId. */
function ev(over: Partial<LearningEvent> = {}): LearningEvent {
  seq++;
  return {
    eventId: `e${seq}`,
    requestId: 'r1',
    attemptId: 'a1',
    type: 'attempt_finished',
    eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
    taskNiche: NICHE,
    featureSchemaVersion: 'f1',
    provider: 'p',
    model: 'm',
    modelVersion: '1',
    transportOutcome: 'success',
    decisionPolicyVersion: 'policy-v1',
    timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    ...over,
  };
}

/** An event as written by the historical (pre-V4) code: no schema version, no attemptId. */
function legacyEv(over: Partial<LearningEvent> = {}): LearningEvent {
  const e = ev(over);
  delete e.eventSchemaVersion;
  delete e.attemptId;
  return e;
}

describe('canonical identity in the learning contract', () => {
  it('updater candidate key derives from the canonical identity function', () => {
    const e = ev({ provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet', modelVersion: '2' });
    expect(candidateKey(e)).toBe(
      posteriorKey(candidateIdentity('openrouter', 'anthropic/claude-3.5-sonnet', '2'), 'coding')
    );
  });

  it('feedback attribution uses the canonical candidate identity', () => {
    const attributor = new FeedbackAttributor([
      {
        attemptId: 'a1',
        requestId: 'r1',
        candidateId: candidateIdentity('p', 'm', '1'),
        provider: 'p',
        model: 'm',
        modelVersion: '1',
        niche: NICHE,
        transportOutcome: 'success',
        timestampMs: 1,
      },
    ]);
    const a = attributor.attribute({ feedbackId: 'f1', requestId: 'r1', kind: 'positive' });
    expect(a?.candidateKey).toBe('p/m@1');
  });
});

describe('memory event schema versioning and validation', () => {
  it('accepts a complete v1 event', () => {
    expect(validateLearningEvent(ev())).toEqual([]);
  });

  it('rejects a v1 attempt-scoped event without an attemptId', () => {
    expect(validateLearningEvent(ev({ attemptId: undefined }))).toContain('attemptId');
  });

  it('rejects a request-scoped event that carries an attemptId', () => {
    const errors = validateLearningEvent(ev({ type: 'request_created' }));
    expect(errors.some((e) => e.startsWith('attemptId'))).toBe(true);
    expect(
      validateLearningEvent(ev({ type: 'request_created', attemptId: undefined }))
    ).toEqual([]);
  });

  it('rejects a future event schema version instead of partially reading it', () => {
    expect(validateLearningEvent(ev({ eventSchemaVersion: 'learning-event-v99' }))).toContain(
      'eventSchemaVersion'
    );
  });

  it('validates identity parts and enums', () => {
    expect(validateLearningEvent(ev({ provider: '' }))).toContain('provider');
    expect(validateLearningEvent(ev({ modelVersion: '' }))).toContain('modelVersion');
    expect(validateLearningEvent(ev({ provider: 'p/x' })).join(' ')).toMatch(/candidateIdentity/);
    expect(validateLearningEvent(ev({ transportOutcome: 'weird' as never }))).toContain(
      'transportOutcome'
    );
    expect(validateLearningEvent(ev({ taskOutcome: 'maybe' as never }))).toContain('taskOutcome');
    expect(validateLearningEvent(ev({ verifierScore: 1.5 }))).toContain('verifierScore');
    expect(validateLearningEvent(ev({ verifierReliability: -0.1 }))).toContain(
      'verifierReliability'
    );
    expect(validateLearningEvent(ev({ evidenceStatus: 'made-up' as never }))).toContain(
      'evidenceStatus'
    );
    expect(validateLearningEvent(ev({ verifierKind: 'magic' as never }))).toContain(
      'verifierKind'
    );
    expect(validateLearningEvent(ev({ taskNiche: { coding: -1 } }))).toContain('taskNiche.coding');
    expect(validateLearningEvent(ev({ timestamp: 'not-a-date' }))).toContain('timestamp');
  });

  it('reports missing required fields by bare field name', () => {
    expect(validateLearningEvent({ ...ev(), eventId: undefined })).toContain('eventId');
    expect(validateLearningEvent(ev({ taskNiche: undefined as never }))).toContain('taskNiche');
  });

  it('legacy (unversioned) events remain valid and replayable', () => {
    const legacy = legacyEv();
    expect(eventSchemaVersionOf(legacy)).toBe(LEGACY_EVENT_SCHEMA_VERSION);
    expect(validateLearningEvent(legacy)).toEqual([]);

    const store = new PosteriorStore();
    const r = applyLearningEvent(legacy, { store }, new Set(), 1000);
    expect(r.status).toBe('applied');
    expect(store.getTransport(KEY).samples).toBe(1);
  });

  it('migration labels a legacy event v0 without rewriting its evidence', () => {
    const legacy = legacyEv();
    const migrated = migrateLearningEvent(legacy);
    expect(migrated.eventSchemaVersion).toBe(LEGACY_EVENT_SCHEMA_VERSION);
    expect(migrated.attemptId).toBeUndefined();
    expect(migrated.eventId).toBe(legacy.eventId);
    // A v1 event is unchanged.
    const v1 = ev();
    expect(migrateLearningEvent(v1)).toEqual(v1);
  });
});

describe('request / attempt lifecycle separation', () => {
  it('classifies request-scoped and attempt-scoped event types', () => {
    expect(eventScope('request_created')).toBe('request');
    expect(eventScope('routing_decision')).toBe('request');
    expect(eventScope('fallback_selected')).toBe('request');
    expect(eventScope('feedback_received')).toBe('request');
    expect(eventScope('attempt_started')).toBe('attempt');
    expect(eventScope('attempt_finished')).toBe('attempt');
    expect(eventScope('response_received')).toBe('attempt');
    expect(eventScope('stream_completed')).toBe('attempt');
    expect(eventScope('stream_aborted')).toBe('attempt');
    expect(eventScope('verification_completed')).toBe('attempt');
    expect(isRequestScopedEvent('request_created')).toBe(true);
    expect(isAttemptScopedEvent('attempt_finished')).toBe(true);
  });

  it('one logical request can carry many attempt events with distinct attemptIds', () => {
    const ledger = new InMemoryLedger();
    expect(
      ledger.append(
        ev({ type: 'request_created', attemptId: undefined, provider: undefined, model: undefined, modelVersion: undefined })
      )
    ).toBe(true);
    expect(ledger.append(ev({ attemptId: 'a1', type: 'attempt_finished' }))).toBe(true);
    expect(
      ledger.append(
        ev({ attemptId: 'a2', type: 'attempt_finished', parentAttemptId: 'a1', fallbackUsed: true })
      )
    ).toBe(true);
    expect(
      ledger.append(ev({ attemptId: 'a2', type: 'verification_completed', taskOutcome: 'success', verifierScore: 1 }))
    ).toBe(true);

    const all = ledger.all();
    expect(new Set(all.map((e) => e.requestId))).toEqual(new Set(['r1']));
    expect(all.filter((e) => e.type === 'attempt_finished').map((e) => e.attemptId)).toEqual([
      'a1',
      'a2',
    ]);
  });

  it('rejects a parentAttemptId that equals attemptId', () => {
    expect(
      validateLearningEvent(ev({ parentAttemptId: 'a1' })).some((e) => e.startsWith('parentAttemptId'))
    ).toBe(true);
  });
});

describe('idempotent ingestion and schema enforcement', () => {
  it('rejects an invalid event at append time and stores nothing', () => {
    const ledger = new InMemoryLedger();
    expect(() => ledger.append(ev({ attemptId: undefined }))).toThrow(InvalidLearningEventError);
    expect(ledger.all()).toHaveLength(0);
  });

  it('is idempotent by eventId across repeated ingestion and export/import', () => {
    const e = ev({ taskOutcome: 'success', verifierScore: 0.9 });
    const ledger = new InMemoryLedger();
    expect(ledger.append(e)).toBe(true);
    expect(ledger.append(e)).toBe(false);
    expect(ledger.has(e.eventId)).toBe(true);

    const payload = exportLedger(ledger);
    expect(payload.events[0].eventSchemaVersion).toBe(LEARNING_EVENT_SCHEMA_VERSION);
    const other = new InMemoryLedger();
    expect(importLedger(other, payload)).toMatchObject({ imported: 1, duplicates: 0, skipped: 0 });
    expect(importLedger(other, payload)).toMatchObject({ imported: 0, duplicates: 1, skipped: 0 });
  });

  it('import skips a future event schema version with a reason', () => {
    const dst = new InMemoryLedger();
    const future = ev({ eventSchemaVersion: 'learning-event-v99' });
    const r = importLedger(dst, { schemaVersion: 'learning-ledger-v1', events: [future] });
    expect(r).toMatchObject({ imported: 0, skipped: 1 });
    expect(r.skippedReasons.join(' ')).toMatch(/eventSchemaVersion/);
  });
});

describe('verifier identity, reliability and evidence provenance', () => {
  it('uses the explicit verifier reliability as posterior weight', () => {
    const store = new PosteriorStore();
    const e = ev({
      type: 'verification_completed',
      taskOutcome: 'success',
      verifierScore: 0.8,
      verifierId: 'unit-tests',
      verifierVersion: '2',
      verifierKind: 'deterministic',
      verifierReliability: 0.5,
      verifierReliabilityReason: 'agreement-with-holdout',
      evidenceType: 'deterministic',
      evidenceStatus: 'independently_verified',
      evidenceProvenance: 'ci://unit-tests@2',
      evidenceReferences: ['run-123'],
    });
    expect(validateLearningEvent(e)).toEqual([]);
    expect(verificationWeight(e)).toBe(0.5);

    expect(applyLearningEvent(e, { store }, new Set(), 2000).status).toBe('applied');
    const q = store.getQuality(KEY);
    // alpha = 1 + 0.5*0.8 = 1.4, beta = 1 + 0.5*0.2 = 1.1
    expect(q.alpha).toBeCloseTo(1.4, 9);
    expect(q.beta).toBeCloseTo(1.1, 9);
    expect(q.effectiveSamples).toBeCloseTo(0.5, 9);
    // Verifier identity/version recorded as the evidence source.
    expect(store.snapshot(KEY).quality.evidenceSource).toBe('unit-tests@2');
  });

  it('defaults to weight 1 for historical events without verifierReliability', () => {
    expect(verificationWeight(ev({ verifierReliability: undefined }))).toBe(1);
    const store = new PosteriorStore();
    applyLearningEvent(
      ev({ type: 'verification_completed', taskOutcome: 'success', verifierScore: 0.8, verifierId: 'v' }),
      { store },
      new Set(),
      2000
    );
    expect(store.getQuality(KEY).alpha).toBeCloseTo(1.8, 9);
  });

  it('zero reliability does not update the quality posterior', () => {
    const store = new PosteriorStore();
    const r = applyLearningEvent(
      ev({
        type: 'verification_completed',
        taskOutcome: 'success',
        verifierScore: 1,
        verifierReliability: 0,
        verifierId: 'v',
      }),
      { store },
      new Set(),
      2000
    );
    expect(r.status).toBe('not_learnable');
    expect(store.getQuality(KEY).samples).toBe(0);
  });
});

describe('evidence status and outcome treatment', () => {
  it('stale, superseded and contested evidence never moves a posterior', () => {
    for (const status of ['stale', 'superseded', 'contested'] as const) {
      const store = new PosteriorStore();
      const r = applyLearningEvent(
        ev({
          type: 'verification_completed',
          taskOutcome: 'success',
          verifierScore: 1,
          verifierId: 'v',
          evidenceStatus: status,
        }),
        { store },
        new Set(),
        2000
      );
      expect(r.status).toBe('not_learnable');
      expect(r.detail).toBe(`evidence_${status}`);
      expect(store.getQuality(KEY).samples).toBe(0);

      const store2 = new PosteriorStore();
      expect(
        applyLearningEvent(ev({ evidenceStatus: status, transportOutcome: 'success' }), { store: store2 }, new Set(), 2000)
          .status
      ).toBe('not_learnable');
      expect(store2.getTransport(KEY).samples).toBe(0);
    }
  });

  it('unknown transport outcome is not counted as failure', () => {
    const store = new PosteriorStore();
    const r = applyLearningEvent(ev({ transportOutcome: 'unknown' }), { store }, new Set(), 1000);
    expect(r.status).toBe('not_learnable');
    expect(r.detail).toBe('unknown_transport_outcome');
    expect(store.getTransport(KEY).samples).toBe(0);
    expect(store.getTransport(KEY).beta).toBe(1);
  });

  it('known transport failures do count as transport failures but never lower quality', () => {
    for (const outcome of ['provider_error', 'timeout', 'rate_limited', 'cancelled'] as const) {
      const store = new PosteriorStore();
      applyLearningEvent(ev({ transportOutcome: outcome }), { store }, new Set(), 1000);
      expect(store.getTransport(KEY).samples).toBe(1);
      expect(store.getTransport(KEY).beta).toBe(2);
      expect(store.getQuality(KEY).samples).toBe(0);
    }
  });

  it('unverified evidence is not failure and updates nothing', () => {
    const store = new PosteriorStore();
    const r = applyLearningEvent(
      ev({ type: 'verification_completed', taskOutcome: 'unverified', verifierScore: 0 }),
      { store },
      new Set(),
      0
    );
    expect(r.status).toBe('not_learnable');
    expect(store.getQuality(KEY).samples).toBe(0);
    expect(store.getQuality(KEY).alpha).toBe(1);
    expect(store.getQuality(KEY).beta).toBe(1);
  });

  it('a failed verification with a score is learnable negative evidence', () => {
    const store = new PosteriorStore();
    applyLearningEvent(
      ev({ type: 'verification_completed', taskOutcome: 'failure', verifierScore: 0, verifierId: 'v' }),
      { store },
      new Set(),
      0
    );
    expect(store.getQuality(KEY).alpha).toBe(1);
    expect(store.getQuality(KEY).beta).toBe(2);
  });

  it('missing evidence (no attempt outcome, no verification) is skipped, never guessed', () => {
    const store = new PosteriorStore();
    expect(applyLearningEvent(ev({ transportOutcome: undefined }), { store }, new Set(), 0).status).toBe(
      'not_learnable'
    );
    expect(applyLearningEvent(ev({ type: 'request_created', attemptId: undefined }), { store }, new Set(), 0).status).toBe(
      'not_learnable'
    );
    expect(store.getTransport(KEY).samples).toBe(0);
    expect(store.getQuality(KEY).samples).toBe(0);
  });
});

describe('deterministic replay with provenance', () => {
  const events: LearningEvent[] = [
    ev({ attemptId: 'a1', type: 'attempt_finished', transportOutcome: 'success', latencyMs: 120, actualCost: 0.001 }),
    ev({ attemptId: 'a2', type: 'attempt_finished', transportOutcome: 'timeout', latencyMs: 5000 }),
    ev({
      attemptId: 'a2',
      type: 'verification_completed',
      taskOutcome: 'success',
      verifierScore: 0.9,
      verifierId: 'tests',
      verifierVersion: '1',
      verifierReliability: 0.8,
      evidenceStatus: 'independently_verified',
    }),
    ev({
      attemptId: 'a2',
      type: 'verification_completed',
      taskOutcome: 'success',
      verifierScore: 1,
      verifierId: 'stale-judge',
      verifierReliability: 0.9,
      evidenceStatus: 'stale',
    }),
    ev({ type: 'request_created', attemptId: undefined, provider: undefined, model: undefined, modelVersion: undefined }),
  ];

  it('is identical regardless of input order and exposes provenance', () => {
    const a = replay(events);
    const b = replay([...events].reverse());
    expect(a.store.exportState()).toEqual(b.store.exportState());
    expect(a.applied).toBe(3); // transport success + transport timeout + verified quality; stale + request_created skipped
    expect(a.skipped).toBe(2);
    expect(a.store.getQuality(KEY).effectiveSamples).toBeCloseTo(0.8, 9);
    expect(a.store.getQuality(KEY).evidenceSource).toBe('tests@1');
  });

  it('is idempotent when the same events are fed twice', () => {
    const once = replay(events);
    const twice = replay([...events, ...events]);
    // Only learnable events enter the seen set, so the 3 applied events are
    // counted once more as duplicates; skipped events are skipped again.
    expect(twice.duplicates).toBe(3);
    expect(twice.store.exportState()).toEqual(once.store.exportState());
  });
});
