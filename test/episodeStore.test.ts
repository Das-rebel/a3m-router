/**
 * V4 Phase 2: durable episodic memory store tests.
 *
 * Verifies:
 * - request / attempt validation (canonical identity consistency, privacy)
 * - idempotent ingestion (requestId / attemptId / eventId)
 * - persistence across close+reopen (restart reconstruction)
 * - retention / deletion policies
 * - cross-process-safe JSONL fallback (lock + re-read)
 * - SQLite durable default with WAL, schema version rejection
 * - deterministic replay from durable events
 */

import { mkdtempSync, rmSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  InMemoryEpisodeStore,
  InvalidEpisodeError,
  JsonlEpisodeStore,
  REQUEST_RECORD_SCHEMA_VERSION,
  isNodeSqliteAvailable,
  loadNodeSqlite,
  type AttemptRecord,
  type RequestRecord,
} from '../src/learning/episodeStore';
import {
  GatewayMemory,
  JsonlMemoryStore,
  SqliteMemoryStore,
  createMemoryStore,
  MEMORY_DB_FILENAME,
} from '../src/learning/durableMemory';
import { candidateIdentity } from '../src/identity/candidateIdentity';
import { deriveTaskSignature } from '../src/learning/taskSignature';
import {
  LEARNING_EVENT_SCHEMA_VERSION,
  validateLearningEvent,
  type LearningEvent,
} from '../src/learning/eventLedger';
import { replay } from '../src/learning/replayEngine';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'a3m-episode-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length) {
    try {
      rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const CANON_A = candidateIdentity('alpha', 'model-a', '1');
const CANON_B = candidateIdentity('beta', 'model-b', '2');

function requestRecord(over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
    requestId: 'req-1',
    idempotencyKey: 'idem-1',
    taskSignature: deriveTaskSignature({ prompt: 'fix a bug in my TypeScript router', streaming: false }),
    candidateSet: [CANON_A, CANON_B],
    selectedCandidate: CANON_A,
    decisionPolicyVersion: 'legacy-policy-v1',
    routerVersion: '2.18.0',
    timestamp: '2026-12-21T00:00:00.000Z',
    retentionClass: 'default',
    expiresAt: '2026-12-28T00:00:00.000Z',
    ...over,
  };
}

function attemptRecord(over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
    attemptId: 'req-1:a1',
    requestId: 'req-1',
    attemptIndex: 1,
    candidateId: CANON_A,
    provider: 'alpha',
    model: 'model-a',
    modelVersion: '1',
    fallbackUsed: false,
    transportOutcome: 'success',
    responseUsability: 'usable',
    latencyMs: 42,
    timestamp: '2026-12-21T00:00:00.000Z',
    completedAt: '2026-12-21T00:00:00.042Z',
    ...over,
  };
}

function eventFor(requestId: string, attemptId: string, eventId: string): LearningEvent {
  return {
    eventId,
    requestId,
    attemptId,
    type: 'attempt_finished',
    eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
    taskNiche: { coding: 1 },
    featureSchemaVersion: 'task-signature-v1',
    provider: 'alpha',
    model: 'model-a',
    modelVersion: '1',
    transportOutcome: 'success',
    latencyMs: 42,
    decisionPolicyVersion: 'legacy-policy-v1',
    timestamp: '2026-12-21T00:00:00.042Z',
  };
}

function requestEventFor(requestId: string, eventId: string): LearningEvent {
  return {
    eventId,
    requestId,
    type: 'request_created',
    eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
    taskNiche: { coding: 1 },
    featureSchemaVersion: 'task-signature-v1',
    decisionPolicyVersion: 'legacy-policy-v1',
    timestamp: '2026-12-21T00:00:00.000Z',
  };
}

describe('record validation', () => {
  it('rejects a candidate identity that disagrees with provider/model/modelVersion', () => {
    expect(() => new InMemoryEpisodeStore().appendAttempt(attemptRecord({ model: 'other' }))).toThrow(
      InvalidEpisodeError
    );
  });

  it('rejects an invalid retryCount', () => {
    const store = new InMemoryEpisodeStore();
    expect(() => store.appendAttempt(attemptRecord({ retryCount: -1 }))).toThrow(InvalidEpisodeError);
    expect(() => store.appendAttempt(attemptRecord({ retryCount: 1.5 }))).toThrow(InvalidEpisodeError);
    expect(store.appendAttempt(attemptRecord({ retryCount: 2 }))).toBe(true);
  });

  it('rejects an uncanonical candidate id and a selected candidate outside the set', () => {
    const store = new InMemoryEpisodeStore();
    expect(() => store.appendRequest(requestRecord({ candidateSet: ['not-a-canonical-id'] }))).toThrow(
      InvalidEpisodeError
    );
    expect(() =>
      store.appendRequest(requestRecord({ selectedCandidate: candidateIdentity('gamma', 'g', '1') }))
    ).toThrow(/not in candidateSet/);
  });

  it('rejects raw prompt/content fields (privacy)', () => {
    const store = new InMemoryEpisodeStore();
    expect(() =>
      store.appendRequest({ ...requestRecord(), prompt: 'secret prompt' } as unknown as RequestRecord)
    ).toThrow(InvalidEpisodeError);
    expect(() =>
      store.appendAttempt({ ...attemptRecord(), messages: [{ role: 'user', content: 'x' }] } as unknown as AttemptRecord)
    ).toThrow(InvalidEpisodeError);
  });

  it('rejects invalid enum and range values', () => {
    const store = new InMemoryEpisodeStore();
    expect(() => store.appendAttempt(attemptRecord({ transportOutcome: 'weird' as never }))).toThrow(
      InvalidEpisodeError
    );
    expect(() => store.appendAttempt(attemptRecord({ latencyMs: -1 }))).toThrow(InvalidEpisodeError);
    expect(() =>
      store.appendAttempt(
        attemptRecord({ verification: { outcome: 'success', verifierScore: 1.5 } })
      )
    ).toThrow(InvalidEpisodeError);
    expect(() => store.appendRequest(requestRecord({ propensity: 1.5 }))).toThrow(InvalidEpisodeError);
    expect(() => store.appendRequest(requestRecord({ propensity: -0.1 }))).toThrow(InvalidEpisodeError);
    expect(store.appendRequest(requestRecord({ propensity: 0.25 }))).toBe(true);
  });

  it('task signature stores a one-way fingerprint, never the prompt', () => {
    const rec = requestRecord();
    const serialized = JSON.stringify(rec);
    expect(serialized).not.toContain('fix a bug in my TypeScript router');
    expect(rec.taskSignature.taskFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(serialized).toContain(rec.taskSignature.taskFingerprint);
  });
});

describe('in-memory episode store', () => {
  it('is idempotent, returns episodes, deletes and expires', () => {
    const store = new InMemoryEpisodeStore();
    expect(store.appendRequest(requestRecord())).toBe(true);
    expect(store.appendRequest(requestRecord())).toBe(false);
    expect(store.appendAttempt(attemptRecord())).toBe(true);
    expect(store.appendAttempt(attemptRecord())).toBe(false);
    expect(store.appendAttempt(attemptRecord({ attemptId: 'req-1:a2', attemptIndex: 2, fallbackUsed: true, parentAttemptId: 'req-1:a1' }))).toBe(true);

    const ep = store.getEpisode('req-1')!;
    expect(ep.request.requestId).toBe('req-1');
    expect(ep.attempts.map((a) => a.attemptId)).toEqual(['req-1:a1', 'req-1:a2']);
    expect(store.countRequests()).toBe(1);
    expect(store.countAttempts()).toBe(2);

    // Expired deletion removes request + its attempts.
    expect(store.deleteExpired(Date.parse('2026-12-29T00:00:00.000Z'))).toBe(3);
    expect(store.countRequests()).toBe(0);
    expect(store.countAttempts()).toBe(0);
  });

  it('deleteRequest cascades to attempts', () => {
    const store = new InMemoryEpisodeStore();
    store.appendRequest(requestRecord());
    store.appendAttempt(attemptRecord());
    expect(store.deleteRequest('req-1')).toBe(2);
    expect(store.getEpisode('req-1')).toBeNull();
  });
});

describe('JSONL fallback store', () => {
  it('persists across reopen and is idempotent across two instances (lock + re-read)', () => {
    const path = join(tmpDir(), 'episodes.jsonl');
    const a = new JsonlEpisodeStore(path);
    expect(a.appendRequest(requestRecord())).toBe(true);
    expect(a.appendAttempt(attemptRecord())).toBe(true);

    // Second instance sees the durable state.
    const b = new JsonlEpisodeStore(path);
    expect(b.getRequest('req-1')?.selectedCandidate).toBe(CANON_A);
    expect(b.getEpisode('req-1')?.attempts).toHaveLength(1);

    // Second instance appending the same ids is rejected (cross-instance idempotency).
    expect(b.appendRequest(requestRecord())).toBe(false);
    expect(b.appendAttempt(attemptRecord())).toBe(false);

    // A new append from a is visible to b (offset re-read).
    expect(a.appendAttempt(attemptRecord({ attemptId: 'req-1:a2', attemptIndex: 2 }))).toBe(true);
    expect(b.getEpisode('req-1')?.attempts.map((x) => x.attemptId)).toEqual(['req-1:a1', 'req-1:a2']);

    // Deletion rewrites the file and is durable.
    expect(b.deleteRequest('req-1')).toBe(3);
    const c = new JsonlEpisodeStore(path);
    expect(c.countRequests()).toBe(0);
    expect(readFileSync(path, 'utf8').trim()).toBe('');
  });

  it('deleting a request also removes its ledger events in the JSONL fallback', () => {
    const dir = tmpDir();
    const store = new JsonlMemoryStore(join(dir, 'episodes.jsonl'), join(dir, 'events.jsonl'));
    store.appendRequest(requestRecord());
    store.appendAttempt(attemptRecord());
    store.append(eventFor('req-1', 'req-1:a1', 'e1'));
    store.append(requestEventFor('req-1', 'e2'));
    expect(store.all()).toHaveLength(2);
    expect(store.deleteRequest('req-1')).toBe(4);
    expect(store.all()).toHaveLength(0);
    store.close();
  });

  it('ignores a torn trailing line instead of corrupting the projection', () => {
    const path = join(tmpDir(), 'episodes.jsonl');
    const a = new JsonlEpisodeStore(path);
    a.appendRequest(requestRecord());
    // Simulate a crash mid-write: append an incomplete JSON line.
    appendFileSync(path, '{"kind":"request","record":{"requestId":"torn');
    const b = new JsonlEpisodeStore(path);
    expect(b.countRequests()).toBe(1);
    b.appendAttempt(attemptRecord()); // lock/load must tolerate the torn tail
    expect(b.countAttempts()).toBe(1);
  });
});

describe('SQLite durable store', () => {
  const itSqlite = isNodeSqliteAvailable() ? it : it.skip;

  itSqlite('persists requests, attempts and events across close+reopen', () => {
    const dir = tmpDir();
    const path = join(dir, MEMORY_DB_FILENAME);
    const store = new SqliteMemoryStore(path);

    expect(store.appendRequest(requestRecord())).toBe(true);
    expect(store.appendRequest(requestRecord())).toBe(false);
    expect(store.appendAttempt(attemptRecord())).toBe(true);
    expect(store.appendAttempt(attemptRecord())).toBe(false);
    expect(store.append(eventFor('req-1', 'req-1:a1', 'e1'))).toBe(true);
    expect(store.append(eventFor('req-1', 'req-1:a1', 'e1'))).toBe(false);
    store.close();

    const reopened = new SqliteMemoryStore(path);
    expect(reopened.countRequests()).toBe(1);
    expect(reopened.countAttempts()).toBe(1);
    expect(reopened.all()).toHaveLength(1);
    expect(reopened.getEpisode('req-1')!.attempts[0].candidateId).toBe(CANON_A);
    reopened.close();
  });

  itSqlite('deleting a request also removes its ledger events', () => {
    const path = join(tmpDir(), MEMORY_DB_FILENAME);
    const store = new SqliteMemoryStore(path);
    store.appendRequest(requestRecord());
    store.appendAttempt(attemptRecord());
    store.append(eventFor('req-1', 'req-1:a1', 'e1'));
    store.append(requestEventFor('req-1', 'e2'));
    expect(store.all()).toHaveLength(2);
    // 2 events + 1 attempt + 1 request
    expect(store.deleteRequest('req-1')).toBe(4);
    expect(store.countRequests()).toBe(0);
    expect(store.all()).toHaveLength(0);
    store.close();
  });

  itSqlite('supports retention expiry and cascade deletion in a transaction', () => {
    const path = join(tmpDir(), MEMORY_DB_FILENAME);
    const store = new SqliteMemoryStore(path);
    store.appendRequest(requestRecord({ expiresAt: '2026-12-28T00:00:00.000Z' }));
    store.appendAttempt(attemptRecord());
    store.appendRequest(requestRecord({ requestId: 'req-2', idempotencyKey: 'idem-2', expiresAt: '2027-01-01T00:00:00.000Z' }));
    store.appendAttempt(attemptRecord({ attemptId: 'req-2:a1', requestId: 'req-2' }));

    expect(store.deleteExpired(Date.parse('2026-12-29T00:00:00.000Z'))).toBe(2);
    expect(store.countRequests()).toBe(1);
    expect(store.countAttempts()).toBe(1);

    expect(store.deleteRequest('req-2')).toBe(2);
    expect(store.countRequests()).toBe(0);
    store.close();
  });

  itSqlite('rejects a database written by an incompatible future schema version', () => {
    const path = join(tmpDir(), MEMORY_DB_FILENAME);
    const s = new SqliteMemoryStore(path);
    s.close();
    // Corrupt the schema_version marker to simulate a newer build.
    const sqlite = loadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite missing');
    const raw = new sqlite.DatabaseSync(path);
    raw.exec("UPDATE a3m_meta SET value = 'episodes-v99' WHERE key = 'schema_version'");
    raw.close();
    expect(() => new SqliteMemoryStore(path)).toThrow(/Unsupported memory schema version/);
  });

  itSqlite('factory selects sqlite for auto and honours explicit preferences', () => {
    const dir = tmpDir();
    const auto = createMemoryStore({ dir });
    expect(auto.kind).toBe('sqlite');
    auto.close();
    const jsonl = createMemoryStore({ dir, prefer: 'jsonl' });
    expect(jsonl.kind).toBe('jsonl');
    jsonl.close();
    const mem = createMemoryStore({ dir, prefer: 'memory' });
    expect(mem.kind).toBe('memory');
    mem.close();
  });
});

describe('durable memory integration with learning events', () => {
  const itSqlite = isNodeSqliteAvailable() ? it : it.skip;

  itSqlite('reconstructs identical state after a simulated restart and replays deterministically', () => {
    const dir = tmpDir();
    const store = new SqliteMemoryStore(join(dir, MEMORY_DB_FILENAME));

    const sig = deriveTaskSignature({ prompt: 'explain a sorting algorithm', streaming: false });
    const mem = new GatewayMemory({
      store,
      routerVersion: '2.18.0',
      decisionPolicyVersion: 'legacy-policy-v1',
      retentionDays: 30,
    });

    mem.recordRequest({
      requestId: 'req-9',
      prompt: 'explain a sorting algorithm',
      candidateSet: [CANON_A, CANON_B],
      selectedCandidate: CANON_A,
      endpoint: '/v1/chat/completions',
      streaming: false,
    });
    const base = {
      requestId: 'req-9',
      attemptId: 'req-9:a1',
      attemptIndex: 1,
      candidateId: CANON_A,
      provider: 'alpha',
      model: 'model-a',
      modelVersion: '1',
      fallbackUsed: false,
      taskNiche: sig.taskNiche,
      featureSchemaVersion: sig.featureSchemaVersion,
      executionMode: 'non_stream' as const,
      startedAt: '2026-12-21T00:00:00.000Z',
    };
    mem.recordAttemptStart(base);
    mem.recordAttemptFinish({
      ...base,
      transportOutcome: 'success',
      responseUsability: 'usable',
      latencyMs: 10,
      completedAt: '2026-12-21T00:00:00.010Z',
      verification: {
        outcome: 'success',
        verifierId: 'unit-tests',
        verifierVersion: '1',
        verifierKind: 'deterministic',
        verifierScore: 1,
        verifierReliability: 0.9,
        evidenceStatus: 'independently_verified',
        evidenceProvenance: 'ci://unit-tests@1',
      },
    });
    mem.close();

    // "Restart": brand new store instance on the same file.
    const reopened = new SqliteMemoryStore(join(dir, MEMORY_DB_FILENAME));
    const episodes = reopened.episodes();
    expect(episodes).toHaveLength(1);
    expect(episodes[0].request.requestId).toBe('req-9');
    expect(episodes[0].attempts).toHaveLength(1);
    expect(episodes[0].attempts[0].verification?.verifierId).toBe('unit-tests');

    const events = reopened.all();
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events.every((e) => validateLearningEvent(e).length === 0)).toBe(true);

    // Deterministic replay from the durable events.
    const r1 = replay(events);
    const r2 = replay([...events].reverse());
    expect(r1.store.exportState()).toEqual(r2.store.exportState());
    expect(Object.keys(r1.store.exportState().quality)).toHaveLength(1);

    // Idempotent re-feeding.
    const r3 = replay([...events, ...events]);
    expect(r3.store.exportState()).toEqual(r1.store.exportState());
    reopened.close();
  });
});
