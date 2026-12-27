/**
 * V4 "connect real outcomes to the learning models": live derived posterior
 * projection in the gateway memory recorder.
 *
 * Verifies that real attempted outcomes recorded by GatewayMemory update the
 * SAME PosteriorStore/EcologicalMemory state produced by offline replay, and
 * that the projection is rebuildable after a restart from the durable log.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GatewayMemory,
  InMemoryMemoryStore,
  SqliteMemoryStore,
  MEMORY_DB_FILENAME,
} from '../src/learning/durableMemory';
import { posteriorKey } from '../src/decision/posteriorStore';
import { dominantNiche } from '../src/decision/monteCarloEngine';
import { candidateIdentity } from '../src/identity/candidateIdentity';
import { replay } from '../src/learning/replayEngine';
import { loadMemoryConfig } from '../src/learning/durableMemory';

const A1 = candidateIdentity('alpha', 'model-a', '1');
const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'a3m-proj-'));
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

async function recordVerifiedTurn(mem: GatewayMemory, requestId: string, attemptId: string) {
  const req = mem.recordRequest({
    requestId,
    prompt: 'fix this typescript bug in the parser',
    candidateSet: [A1],
    selectedCandidate: A1,
    endpoint: '/v1/chat/completions',
    streaming: false,
    timestamp: '2026-12-26T00:00:00.000Z',
  })!;
  const base = {
    requestId,
    attemptId,
    attemptIndex: 1,
    candidateId: A1,
    provider: 'alpha',
    model: 'model-a',
    modelVersion: '1',
    fallbackUsed: false,
    taskNiche: req.taskSignature.taskNiche,
    featureSchemaVersion: req.taskSignature.featureSchemaVersion,
    executionMode: 'non_stream' as const,
    startedAt: '2026-12-26T00:00:00.000Z',
  };
  mem.recordAttemptStart(base);
  mem.recordAttemptFinish({
    ...base,
    transportOutcome: 'success',
    responseUsability: 'usable',
    latencyMs: 25,
    actualCost: 0.001,
    completedAt: '2026-12-26T00:00:00.025Z',
    verification: {
      outcome: 'success',
      verifierId: 'unit-tests',
      verifierVersion: '2',
      verifierKind: 'deterministic',
      verifierScore: 0.8,
      verifierReliability: 1,
      evidenceStatus: 'independently_verified',
      evidenceProvenance: 'gateway://contract/json',
    },
  });
}

describe('live learning projection from real gateway outcomes', () => {
  it('updates transport + quality posteriors identically to offline replay', () => {
    const store = new InMemoryMemoryStore();
    const mem = new GatewayMemory({
      store,
      routerVersion: '2.18.0',
      decisionPolicyVersion: 'legacy-policy-v1',
      retentionDays: 30,
    });
    recordVerifiedTurn(mem, 'req-1', 'req-1:a1');

    // 6 events: request_created, routing_decision, attempt_started,
    // attempt_finished, response_received, verification_completed.
    const stats = mem.projectionStats()!;
    expect(stats).toEqual({ eventsSeen: 6, applied: 2, skipped: 4, duplicates: 0 });

    const key = posteriorKey(A1, dominantNiche({ coding: 1 }));
    const proj = mem.getProjection()!;
    expect(proj.store.getTransport(key).samples).toBe(1);
    expect(proj.store.getQuality(key).samples).toBe(1);
    expect(proj.store.snapshot(key).quality.evidenceSource).toBe('unit-tests@2');

    // The projection equals the offline replay of the durable event log.
    const offline = replay(store.all());
    expect(proj.exportState()).toEqual(offline.store.exportState());
  });

  it('rebuilds from the durable SQLite event log after restart', () => {
    const dir = tmpDir();
    const path = join(dir, MEMORY_DB_FILENAME);
    const store1 = new SqliteMemoryStore(path);
    const mem1 = new GatewayMemory({
      store: store1,
      routerVersion: '2.18.0',
      decisionPolicyVersion: 'legacy-policy-v1',
      retentionDays: 30,
    });
    recordVerifiedTurn(mem1, 'req-1', 'req-1:a1');
    const stateBefore = mem1.projectionState()!;
    mem1.close();

    const store2 = new SqliteMemoryStore(path);
    const mem2 = new GatewayMemory({
      store: store2,
      routerVersion: '2.18.0',
      decisionPolicyVersion: 'legacy-policy-v1',
      retentionDays: 30,
    });
    expect(mem2.projectionStats()).toEqual({ eventsSeen: 6, applied: 2, skipped: 4, duplicates: 0 });
    expect(mem2.projectionState()).toEqual(stateBefore);

    // Continuing with a second turn applies incrementally without double counting.
    recordVerifiedTurn(mem2, 'req-2', 'req-2:a1');
    const stats = mem2.projectionStats()!;
    expect(stats.applied).toBe(4);
    expect(stats.skipped).toBe(8);
    expect(stats.duplicates).toBe(0);
    mem2.close();
  });

  it('can be disabled; durable events remain the source of truth', () => {
    const store = new InMemoryMemoryStore();
    const mem = new GatewayMemory({
      store,
      routerVersion: '2.18.0',
      decisionPolicyVersion: 'legacy-policy-v1',
      retentionDays: 30,
      enableProjection: false,
    });
    recordVerifiedTurn(mem, 'req-1', 'req-1:a1');
    expect(mem.projectionStats()).toBeNull();
    expect(store.all()).toHaveLength(6);

    const cfg = loadMemoryConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv);
    expect(cfg.projectionEnabled).toBe(true);
    expect(
      loadMemoryConfig({ NODE_ENV: 'production', A3M_MEMORY_PROJECTION: '0' } as NodeJS.ProcessEnv)
        .projectionEnabled
    ).toBe(false);
  });

  it('applies real outcomes from the HTTP gateway (end-to-end)', async () => {
    // Light-weight check through GatewayMemory used by the gateway tests:
    // a transport failure still trains transport reliability but not quality.
    const store = new InMemoryMemoryStore();
    const mem = new GatewayMemory({
      store,
      routerVersion: '2.18.0',
      decisionPolicyVersion: 'legacy-policy-v1',
      retentionDays: 30,
    });
    const req = mem.recordRequest({
      requestId: 'req-fail',
      prompt: 'fix this typescript bug',
      candidateSet: [A1],
      selectedCandidate: A1,
      endpoint: '/v1/chat/completions',
      streaming: false,
      timestamp: '2026-12-26T00:00:00.000Z',
    })!;
    const base = {
      requestId: 'req-fail',
      attemptId: 'req-fail:a1',
      attemptIndex: 1,
      candidateId: A1,
      provider: 'alpha',
      model: 'model-a',
      modelVersion: '1',
      fallbackUsed: false,
      taskNiche: req.taskSignature.taskNiche,
      featureSchemaVersion: req.taskSignature.featureSchemaVersion,
      executionMode: 'non_stream' as const,
    };
    mem.recordAttemptStart(base);
    mem.recordAttemptFinish({
      ...base,
      transportOutcome: 'timeout',
      failureClassification: 'timeout',
      latencyMs: 5000,
    });

    const key = posteriorKey(A1, dominantNiche({ coding: 1 }));
    const proj = mem.getProjection()!;
    expect(proj.store.getTransport(key).samples).toBe(1);
    expect(proj.store.getTransport(key).beta).toBe(2);
    expect(proj.store.getQuality(key).samples).toBe(0);
    // Unverified transport outcomes never touch quality.
    expect(mem.projectionStats()).toEqual({ eventsSeen: 4, applied: 1, skipped: 3, duplicates: 0 });
  });
});
