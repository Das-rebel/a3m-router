/**
 * V4 public API surface: the memory-driven foundation is importable from the
 * package entry point.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as api from '../src/index';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'a3m-api-'));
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

describe('V4 public API exports', () => {
  it('exposes canonical identity, memory, retrieval, challenger, verifier and evaluation', () => {
    expect(api.CANDIDATE_IDENTITY_SCHEMA_VERSION).toBe('candidate-identity-v1');
    expect(api.candidateIdentity('alpha', 'model-a', '1')).toBe('alpha/model-a@1');
    expect(api.parseCandidateIdentity('alpha/model-a@1')).toEqual({
      provider: 'alpha',
      model: 'model-a',
      modelVersion: '1',
    });
    expect(typeof api.createMemoryStore).toBe('function');
    expect(typeof api.GatewayMemory).toBe('function');
    expect(typeof api.getGatewayMemory).toBe('function');
    expect(typeof api.deriveTaskSignature).toBe('function');
    expect(typeof api.retrieveEpisodes).toBe('function');
    expect(typeof api.aggregateScopedEvidence).toBe('function');
    expect(typeof api.evidenceForTask).toBe('function');
    expect(typeof api.selectWithMemoryChallenger).toBe('function');
    expect(typeof api.buildCapabilityProjection).toBe('function');
    expect(typeof api.verifyGatewayResponse).toBe('function');
    expect(typeof api.runMemoryBenchmarkSuite).toBe('function');
    expect(typeof api.evaluateObservedMemoryEpisodes).toBe('function');
    expect(api.LEARNING_EVENT_SCHEMA_VERSION).toBe('learning-event-v1');
    expect(api.REQUEST_RECORD_SCHEMA_VERSION).toBe('episode-request-v1');
    expect(api.ATTEMPT_RECORD_SCHEMA_VERSION).toBe('episode-attempt-v1');
  });

  it('supports a full record -> verify -> retrieve -> evidence loop via the public API', () => {
    const dir = tmpDir();
    const store = api.createMemoryStore({ dir, prefer: 'sqlite' });
    const mem = new api.GatewayMemory({
      store,
      routerVersion: '2.18.0',
      decisionPolicyVersion: 'legacy-policy-v1',
      retentionDays: 30,
    });
    const canon = api.candidateIdentity('alpha', 'model-a', '1');

    const rec = mem.recordRequest({
      requestId: 'api-1',
      prompt: 'return json for this task',
      candidateSet: [canon],
      selectedCandidate: canon,
      endpoint: '/v1/chat/completions',
      streaming: false,
    })!;
    const verification = api.verifyGatewayResponse({ content: '{"ok": true}' })!;
    expect(verification.outcome).toBe('success');

    const base = {
      requestId: 'api-1',
      attemptId: 'api-1:a1',
      attemptIndex: 1,
      candidateId: canon,
      provider: 'alpha',
      model: 'model-a',
      modelVersion: '1',
      fallbackUsed: false,
      taskNiche: rec.taskSignature.taskNiche,
      featureSchemaVersion: rec.taskSignature.featureSchemaVersion,
      executionMode: 'non_stream' as const,
      startedAt: '2026-12-21T00:00:00.000Z',
    };
    mem.recordAttemptStart(base);
    mem.recordAttemptFinish({
      ...base,
      transportOutcome: 'success',
      responseUsability: 'usable',
      latencyMs: 12,
      actualCost: 0.001,
      verification,
      completedAt: '2026-12-21T00:00:00.012Z',
    });

    const episodes = mem.episodes();
    expect(episodes).toHaveLength(1);
    expect(episodes[0].attempts[0].verification?.outcome).toBe('success');

    const retrieval = api.retrieveEpisodes(episodes, {
      taskSignature: rec.taskSignature,
      nowMs: Date.parse('2026-12-21T01:00:00.000Z'),
    });
    expect(retrieval.selected).toHaveLength(1);
    expect(retrieval.semanticRetrieval).toBe('not_implemented');

    const evidence = api.aggregateScopedEvidence(retrieval.selected);
    expect(evidence.byCandidate[canon].verification.success).toBe(1);
    expect(evidence.counterfactualAvailable).toBeUndefined();

    const decision = api.selectWithMemoryChallenger({
      taskSignature: rec.taskSignature,
      candidates: [
        {
          candidateId: canon,
          provider: 'alpha',
          model: 'model-a',
          modelVersion: '1',
          available: true,
          supportsTools: true,
          supportsMultimodal: false,
        },
      ],
      episodes,
      constraints: {
        minVerifiedQuality: 0.0,
        minTransportReliability: 0.0,
        minUsabilityRate: 0.0,
      },
      nowMs: Date.parse('2026-12-21T01:00:00.000Z'),
    });
    expect(decision.activated).toBe(false);
    expect(decision.selectedCandidate).toBe(canon);

    mem.close();
  });
});
