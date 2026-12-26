/**
 * V4 Phase 5: walk-forward evaluation over REAL durable memory episodes.
 *
 * Ensures counterfactual selections are reported as unobserved (never as
 * failures), outcomes are inherited only when the policy matches the recorded
 * candidate (or backs off to legacy), and the durable SQLite store round-trips
 * episodes correctly.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateObservedMemoryEpisodes,
  formatObservedMemoryReport,
  OBSERVED_MEMORY_EVAL_SCHEMA_VERSION,
} from '../src/benchmark/memoryBenchmark';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  type AttemptRecord,
  type Episode,
  type RequestRecord,
} from '../src/learning/episodeStore';
import { deriveTaskSignature, type TaskSignature } from '../src/learning/taskSignature';
import { candidateIdentity, parseCandidateIdentity } from '../src/identity/candidateIdentity';
import { createMemoryStore, MEMORY_DB_FILENAME, SqliteMemoryStore } from '../src/learning/durableMemory';

const A1 = candidateIdentity('alpha', 'model-a', '1');
const B1 = candidateIdentity('beta', 'model-b', '1');
const BASE_MS = Date.parse('2026-12-21T08:00:00.000Z');

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'a3m-observed-'));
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

function baseSig(over: Partial<TaskSignature> = {}): TaskSignature {
  return { ...deriveTaskSignature({ prompt: 'fix this typescript bug', streaming: false }), ...over };
}

const UNRELATED_SIG = baseSig({
  intent: 'unknown',
  language: 'unknown',
  outputContract: 'tool_call_or_text',
  toolsRequired: ['zzz'],
  riskClass: 'high',
  complexity: 0.9,
  contextSizeTokens: 50_000,
  taskNiche: { other: 1 },
  taskFingerprint: 'f'.repeat(64),
});

function makeEpisode(opts: {
  id: string;
  minute: number;
  candidateId: string;
  recordedCandidate: string;
  signature: TaskSignature;
  verified?: boolean | null;
}): Episode {
  const parsed = parseCandidateIdentity(opts.candidateId)!;
  const ts = new Date(BASE_MS + opts.minute * 60_000).toISOString();
  const request: RequestRecord = {
    schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
    requestId: opts.id,
    idempotencyKey: `${opts.id}:idem`,
    taskSignature: opts.signature,
    candidateSet: [A1, B1],
    selectedCandidate: opts.recordedCandidate,
    decisionPolicyVersion: 'legacy-policy-v1',
    routerVersion: '2.18.0',
    timestamp: ts,
  };
  const verification =
    opts.verified === true
      ? {
          outcome: 'success' as const,
          verifierId: 'offline-verifier',
          verifierVersion: '1',
          verifierKind: 'deterministic' as const,
          verifierScore: 1,
          verifierReliability: 1,
          evidenceStatus: 'independently_verified' as const,
        }
      : opts.verified === false
        ? {
            outcome: 'failure' as const,
            verifierId: 'offline-verifier',
            verifierVersion: '1',
            verifierKind: 'deterministic' as const,
            verifierScore: 0,
            verifierReliability: 1,
            evidenceStatus: 'independently_verified' as const,
          }
        : undefined;
  const attempt: AttemptRecord = {
    schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
    attemptId: `${opts.id}:a1`,
    requestId: opts.id,
    attemptIndex: 1,
    candidateId: opts.candidateId,
    provider: parsed.provider,
    model: parsed.model,
    modelVersion: parsed.modelVersion,
    fallbackUsed: false,
    transportOutcome: 'success',
    responseUsability: 'usable',
    verification,
    latencyMs: 50,
    actualCost: 0.01,
    timestamp: ts,
    completedAt: ts,
  };
  return { request, attempts: [attempt] };
}

function buildEpisodes(): Episode[] {
  const train: Episode[] = [];
  for (let i = 0; i < 6; i++) {
    train.push(
      makeEpisode({
        id: `train-${i}`,
        minute: i,
        candidateId: A1,
        recordedCandidate: A1,
        signature: baseSig({
          toolsRequired: [`train-tool-${i}`],
          taskFingerprint: String(i).padStart(64, '0'),
        }),
        verified: true,
      })
    );
  }
  const holdout: Episode[] = [
    // observed selection, verified success
    makeEpisode({
      id: 'hold-1',
      minute: 10,
      candidateId: A1,
      recordedCandidate: A1,
      signature: baseSig({ toolsRequired: ['hold-tool-1'], taskFingerprint: 'a'.repeat(64) }),
      verified: true,
    }),
    // observed selection, unverified -> not counted in verifiedTasks
    makeEpisode({
      id: 'hold-2',
      minute: 11,
      candidateId: A1,
      recordedCandidate: A1,
      signature: baseSig({ toolsRequired: ['hold-tool-2'], taskFingerprint: 'b'.repeat(64) }),
      verified: null,
    }),
    // recorded B1, but memory only knows A1 -> challenger picks A1 -> UNOBSERVED
    makeEpisode({
      id: 'hold-3',
      minute: 12,
      candidateId: B1,
      recordedCandidate: B1,
      signature: baseSig({ toolsRequired: ['hold-tool-3'], taskFingerprint: 'c'.repeat(64) }),
      verified: true,
    }),
    // unrelated task -> no retrieval -> backoff -> recorded outcome is observed
    makeEpisode({
      id: 'hold-4',
      minute: 13,
      candidateId: B1,
      recordedCandidate: B1,
      signature: UNRELATED_SIG,
      verified: true,
    }),
  ];
  return [...train, ...holdout];
}

describe('observed memory evaluation (walk-forward)', () => {
  it('splits chronologically, locks the holdout hash and never treats unobserved picks as failures', () => {
    const episodes = buildEpisodes();
    const res = evaluateObservedMemoryEpisodes(episodes);
    expect(res.schemaVersion).toBe(OBSERVED_MEMORY_EVAL_SCHEMA_VERSION);
    expect(res.source).toBe('durable_episodes');
    expect(res.counterfactualAvailable).toBe(false);
    expect(res.totalEpisodes).toBe(10);
    expect(res.trainEpisodes).toBe(6);
    expect(res.holdoutEpisodes).toBe(4);
    expect(res.holdoutIds).toEqual(['hold-1', 'hold-2', 'hold-3', 'hold-4']);
    expect(res.holdoutHash).toMatch(/^[0-9a-f]{64}$/);

    // Recorded baseline: hold-1, hold-3, hold-4 verified successes; hold-2 unverified.
    expect(res.recordedBaseline).toMatchObject({
      tasks: 4,
      verifiedTasks: 3,
      verifiedSuccesses: 3,
      verifiedSuccessRate: 1,
    });

    const hybrid = res.byPolicy.hybrid_memory;
    expect(hybrid.tasks).toBe(4);
    expect(hybrid.observedSelections + hybrid.unobservedSelections).toBe(4);
    // hold-3 is the only counterfactual (challenger prefers A1, recorded B1).
    expect(hybrid.unobservedSelections).toBe(1);
    expect(hybrid.observedSelections).toBe(3);
    expect(hybrid.backoffCount).toBe(1); // hold-4 unrelated -> backoff
    // Unobserved selection has no outcome and is NOT a failure.
    expect(hybrid.verifiedTasks).toBe(2); // hold-1 + hold-4 (backoff inherited)
    expect(hybrid.verifiedSuccesses).toBe(2);
    expect(hybrid.verifiedSuccessRate).toBe(1);
    expect(hybrid.observedCoverage).toBe(0.75);

    // Structured-only retrieval cannot match training tools -> every task backs off.
    const structured = res.byPolicy.structured_memory;
    expect(structured.backoffCount).toBe(4);
    expect(structured.unobservedSelections).toBe(0);
    expect(structured.observedCoverage).toBe(1);

    expect(res.notes.join(' ')).toMatch(/never counted as failures/i);
  });

  it('is deterministic regardless of input order', () => {
    const episodes = buildEpisodes();
    const a = evaluateObservedMemoryEpisodes(episodes);
    const b = evaluateObservedMemoryEpisodes([...episodes].reverse());
    expect(a).toEqual(b);
  });

  it('reads back identical episodes from the durable SQLite store after reopen', () => {
    const dir = tmpDir();
    const path = join(dir, MEMORY_DB_FILENAME);
    const store = new SqliteMemoryStore(path);
    for (const ep of buildEpisodes()) {
      store.appendRequest(ep.request);
      store.appendAttempt(ep.attempts[0]);
    }
    store.close();

    const reopened = createMemoryStore({ dir, prefer: 'sqlite' });
    const episodes = reopened.episodes();
    reopened.close();
    expect(episodes).toHaveLength(10);

    const res = evaluateObservedMemoryEpisodes(episodes);
    expect(res.totalEpisodes).toBe(10);
    expect(res.holdoutIds).toEqual(['hold-1', 'hold-2', 'hold-3', 'hold-4']);
    expect(res.byPolicy.hybrid_memory.unobservedSelections).toBe(1);
  });

  it('formats an honest report', () => {
    const report = formatObservedMemoryReport(evaluateObservedMemoryEpisodes(buildEpisodes()));
    expect(report).toMatch(/observed-memory evaluation/);
    expect(report).toMatch(/counterfactualAvailable: false/);
    expect(report).toMatch(/selection bias is reported, not hidden/);
    expect(report).toMatch(/hybrid_memory/);
    expect(report).toMatch(/unobserved/);
  });
});
