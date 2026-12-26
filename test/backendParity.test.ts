/**
 * V4 durable memory backend parity: SQLite (production default) and the
 * lock-protected JSONL fallback must behave identically for:
 * - idempotent request/attempt/event ingestion,
 * - listing order and episode reconstruction,
 * - retention expiry and cascade deletion (including ledger events).
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JsonlMemoryStore,
  SqliteMemoryStore,
  MEMORY_DB_FILENAME,
  type MemoryStore,
} from '../src/learning/durableMemory';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  isNodeSqliteAvailable,
  type AttemptRecord,
  type RequestRecord,
} from '../src/learning/episodeStore';
import {
  LEARNING_EVENT_SCHEMA_VERSION,
  type LearningEvent,
} from '../src/learning/eventLedger';
import { deriveTaskSignature } from '../src/learning/taskSignature';
import { candidateIdentity } from '../src/identity/candidateIdentity';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'a3m-parity-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const A1 = candidateIdentity('alpha', 'model-a', '1');
const B1 = candidateIdentity('beta', 'model-b', '2');

function req(id: string, over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
    requestId: id,
    idempotencyKey: `${id}:idem`,
    taskSignature: deriveTaskSignature({ prompt: 'fix this typescript bug', streaming: false }),
    candidateSet: [A1, B1],
    selectedCandidate: A1,
    decisionPolicyVersion: 'legacy-policy-v1',
    routerVersion: '2.18.0',
    timestamp: `2026-12-21T00:00:0${id.slice(-1)}.000Z`,
    expiresAt: id === 'req-1' ? '2026-12-28T00:00:00.000Z' : '2027-01-28T00:00:00.000Z',
    ...over,
  };
}

function att(requestId: string, index: number, candidateId: string, provider: string, model: string, version: string): AttemptRecord {
  return {
    schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
    attemptId: `${requestId}:a${index}`,
    requestId,
    attemptIndex: index,
    candidateId,
    provider,
    model,
    modelVersion: version,
    fallbackUsed: index > 1,
    parentAttemptId: index > 1 ? `${requestId}:a${index - 1}` : undefined,
    retryCount: index === 1 ? 0 : 1,
    transportOutcome: index === 1 ? 'success' : 'timeout',
    responseUsability: index === 1 ? 'usable' : undefined,
    timestamp: `2026-12-21T00:00:0${index}.000Z`,
    completedAt: `2026-12-21T00:00:0${index}.100Z`,
  };
}

function ev(eventId: string, requestId: string, type: LearningEvent['type']): LearningEvent {
  const attemptScoped = type === 'attempt_finished' || type === 'verification_completed';
  return {
    eventId,
    requestId,
    ...(attemptScoped ? { attemptId: `${requestId}:a1` } : {}),
    type,
    eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
    taskNiche: { coding: 1 },
    featureSchemaVersion: 'task-signature-v1',
    ...(attemptScoped
      ? { provider: 'alpha', model: 'model-a', modelVersion: '1', transportOutcome: 'success' as const }
      : {}),
    decisionPolicyVersion: 'legacy-policy-v1',
    timestamp: '2026-12-21T00:00:00.000Z',
  };
}

function makeStores(dir: string): Array<{ name: string; store: MemoryStore }> {
  return [
    { name: 'sqlite', store: new SqliteMemoryStore(join(dir, MEMORY_DB_FILENAME)) },
    {
      name: 'jsonl',
      store: new JsonlMemoryStore(join(dir, 'episodes.jsonl'), join(dir, 'events.jsonl')),
    },
  ];
}

describe('SQLite and JSONL memory backend parity', () => {
  it('behaves identically for ingestion, ordering, idempotency, expiry and deletion', () => {
    if (!isNodeSqliteAvailable()) return;
    const dirA = tmpDir();
    const dirB = tmpDir();
    const pairs = [
      { name: 'sqlite', store: new SqliteMemoryStore(join(dirA, MEMORY_DB_FILENAME)) },
      {
        name: 'jsonl',
        store: new JsonlMemoryStore(join(dirB, 'episodes.jsonl'), join(dirB, 'events.jsonl')),
      },
    ];

    for (const { store } of pairs) {
      // Two requests, three attempts, two events; all appended twice.
      for (let i = 0; i < 2; i++) {
        expect(store.appendRequest(req('req-1'))).toBe(i === 0);
        expect(store.appendRequest(req('req-2'))).toBe(i === 0);
        expect(store.appendAttempt(att('req-1', 1, A1, 'alpha', 'model-a', '1'))).toBe(i === 0);
        expect(store.appendAttempt(att('req-1', 2, B1, 'beta', 'model-b', '2'))).toBe(i === 0);
        expect(store.appendAttempt(att('req-2', 1, A1, 'alpha', 'model-a', '1'))).toBe(i === 0);
        expect(store.append(ev('e1', 'req-1', 'request_created'))).toBe(i === 0);
        expect(store.append(ev('e2', 'req-2', 'attempt_finished'))).toBe(i === 0);
      }
      expect(store.countRequests()).toBe(2);
      expect(store.countAttempts()).toBe(3);
      expect(store.all()).toHaveLength(2);
      expect(store.listRequests().map((r) => r.requestId)).toEqual(['req-1', 'req-2']);
      expect(store.getEpisode('req-1')!.attempts.map((a) => a.attemptId)).toEqual([
        'req-1:a1',
        'req-1:a2',
      ]);
      expect(store.getEpisode('req-1')!.attempts[0].retryCount).toBe(0);
      expect(store.getEpisode('req-1')!.attempts[1].retryCount).toBe(1);
      expect(store.getAttempt('req-1:a2')!.parentAttemptId).toBe('req-1:a1');
    }

    // Expiry deletes only req-1 (expires 2026-12-28).
    const cutoff = Date.parse('2026-12-29T00:00:00.000Z');
    const sqliteDeleted = pairs[0].store.deleteExpired(cutoff);
    const jsonlDeleted = pairs[1].store.deleteExpired(cutoff);
    expect(sqliteDeleted).toBe(jsonlDeleted);

    // Compare the projections after expiry.
    const project = (s: MemoryStore) => ({
      requests: s.listRequests(),
      attempts: s.listAttempts(),
    });
    expect(project(pairs[0].store)).toEqual(project(pairs[1].store));

    // Explicit deletion removes the remaining request + its attempt + its event.
    const sqliteRemoved = pairs[0].store.deleteRequest('req-2');
    const jsonlRemoved = pairs[1].store.deleteRequest('req-2');
    expect(sqliteRemoved).toBe(jsonlRemoved);
    expect(pairs[0].store.countRequests()).toBe(0);
    expect(pairs[1].store.countRequests()).toBe(0);
    expect(pairs[0].store.all()).toHaveLength(0);
    expect(pairs[1].store.all()).toHaveLength(0);

    for (const { store } of pairs) store.close();
  });

  it('JSONL file is durable across reopen; SQLite database file exists', () => {
    if (!isNodeSqliteAvailable()) return;
    const dir = tmpDir();
    for (const { store } of makeStores(dir)) {
      store.appendRequest(req('req-1'));
      store.appendAttempt(att('req-1', 1, A1, 'alpha', 'model-a', '1'));
      store.append(ev('e1', 'req-1', 'request_created'));
      store.close();
    }
    expect(existsSync(join(dir, MEMORY_DB_FILENAME))).toBe(true);
    expect(existsSync(join(dir, 'episodes.jsonl'))).toBe(true);
    expect(existsSync(join(dir, 'events.jsonl'))).toBe(true);

    const sqlite = new SqliteMemoryStore(join(dir, MEMORY_DB_FILENAME));
    const jsonl = new JsonlMemoryStore(join(dir, 'episodes.jsonl'), join(dir, 'events.jsonl'));
    expect(sqlite.episodes()).toEqual(jsonl.episodes());
    expect(sqlite.all()).toEqual(jsonl.all());
    sqlite.close();
    jsonl.close();
  });
});
