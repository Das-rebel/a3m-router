/**
 * V4 Phase 4: memory-backed shadow policy tests.
 *
 * Verifies that A3M_DECISION_ENGINE=memory evaluates the challenger and
 * records its recommendation while routeQuery returns the legacy decision
 * unchanged. Shadow validates integration/logging only.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeQuery } from '../src/routing/advancedRouter';
import { decisionEngineMode } from '../src/routing/shadowDecision';
import {
  InMemoryMemoryChallengerShadowSink,
  MEMORY_CHALLENGER_SHADOW_SCHEMA_VERSION,
  getMemoryChallengerShadowSink,
  recordMemoryChallengerShadow,
  resetMemoryChallengerShadowSinkForTests,
  setMemoryChallengerShadowSink,
} from '../src/routing/memoryChallengerShadow';
import {
  resetGatewayMemoryForTests,
  getGatewayMemory,
} from '../src/learning/durableMemory';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  type Episode,
} from '../src/learning/episodeStore';
import { deriveTaskSignature } from '../src/learning/taskSignature';
import { candidateIdentity } from '../src/identity/candidateIdentity';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const A1 = candidateIdentity('alpha', 'model-a', '1');
const NOW_MS = Date.parse('2026-12-21T12:00:00.000Z');

function makeEpisode(i: number, candidateId: string, cost: number): Episode {
  const rid = `ep-${i}`;
  const signature = deriveTaskSignature({ prompt: 'fix this typescript bug', streaming: false });
  return {
    request: {
      schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
      requestId: rid,
      idempotencyKey: `${rid}:idem`,
      taskSignature: {
        ...signature,
        toolsRequired: [`tag-${i}`],
        taskFingerprint: String(i).padStart(64, '0'),
      },
      candidateSet: [candidateId],
      selectedCandidate: candidateId,
      decisionPolicyVersion: 'legacy-policy-v1',
      routerVersion: '2.18.0',
      timestamp: new Date(NOW_MS).toISOString(),
    },
    attempts: [
      {
        schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
        attemptId: `${rid}:a1`,
        requestId: rid,
        attemptIndex: 1,
        candidateId,
        provider: 'alpha',
        model: 'model-a',
        modelVersion: '1',
        fallbackUsed: false,
        transportOutcome: 'success',
        responseUsability: 'usable',
        latencyMs: 50,
        actualCost: cost,
        verification:
          i < 3
            ? {
                outcome: 'success',
                verifierId: 'verifier-1',
                verifierVersion: '1',
                verifierKind: 'deterministic',
                verifierScore: 1,
                verifierReliability: 1,
                evidenceStatus: 'independently_verified',
              }
            : undefined,
        timestamp: new Date(NOW_MS).toISOString(),
      },
    ],
  };
}

const ENV_KEYS = [
  'A3M_DECISION_ENGINE',
  'A3M_MEMORY_ENABLED',
  'A3M_MEMORY_DIR',
  'A3M_MEMORY_BACKEND',
  'A3M_CHALLENGER_LOG',
] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'a3m-shadow-'));
  tmpDirs.push(d);
  return d;
}

beforeEach(() => {
  resetMemoryChallengerShadowSinkForTests();
  resetGatewayMemoryForTests();
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  resetMemoryChallengerShadowSinkForTests();
  resetGatewayMemoryForTests();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('decision engine modes', () => {
  it('accepts memory mode and still fails safe to legacy for unknown values', () => {
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'legacy' } as NodeJS.ProcessEnv)).toBe('legacy');
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'shadow' } as NodeJS.ProcessEnv)).toBe('shadow');
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'memory' } as NodeJS.ProcessEnv)).toBe('memory');
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'MEMORY' } as NodeJS.ProcessEnv)).toBe('memory');
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'nonsense' } as NodeJS.ProcessEnv)).toBe('legacy');
    expect(decisionEngineMode({} as NodeJS.ProcessEnv)).toBe('legacy');
  });
});

describe('memory-backed shadow records', () => {
  it('records the challenger recommendation without prompt text', () => {
    const sink = new InMemoryMemoryChallengerShadowSink();
    setMemoryChallengerShadowSink(sink);
    const prompt = 'SECRET_PROMPT_TEXT_NEVER_LOGGED';
    const episodes = [0, 1, 2, 3, 4].map((i) => makeEpisode(i, A1, 0.01));

    const record = recordMemoryChallengerShadow({
      requestId: 'shadow-1',
      prompt,
      legacyCandidateId: A1,
      episodes,
      candidates: [
        {
          candidateId: A1,
          provider: 'alpha',
          model: 'model-a',
          modelVersion: '1',
          available: true,
          supportsTools: true,
          costPer1kInputUsd: 0.001,
          costPer1kOutputUsd: 0.002,
        },
      ],
      nowMs: NOW_MS,
    })!;

    expect(record.schemaVersion).toBe(MEMORY_CHALLENGER_SHADOW_SCHEMA_VERSION);
    expect(record.mode).toBe('memory');
    expect(record.legacyCandidateId).toBe(A1);
    expect(record.challengerCandidateId).toBe(A1);
    expect(record.agreement).toBe(true);
    expect(record.eligibleCandidateIds).toEqual([A1]);
    expect(record.episodesConsidered).toBe(5);
    expect(JSON.stringify(record)).not.toContain(prompt);
    expect(sink.all()).toHaveLength(1);
    expect(getMemoryChallengerShadowSink()).toBe(sink);
  });

  it('records a no-selection recommendation when memory has no evidence', () => {
    setMemoryChallengerShadowSink(new InMemoryMemoryChallengerShadowSink());
    const record = recordMemoryChallengerShadow({
      requestId: 'shadow-2',
      prompt: 'hi',
      legacyCandidateId: A1,
      episodes: [],
      candidates: [
        {
          candidateId: A1,
          provider: 'alpha',
          model: 'model-a',
          modelVersion: '1',
          available: true,
        },
      ],
      nowMs: NOW_MS,
    })!;
    expect(record.challengerCandidateId).toBeNull();
    expect(record.agreement).toBe(false);
    expect(record.selectionReason).toBe('no_eligible_candidate');
  });
});

describe('routeQuery in memory mode', () => {
  it('returns the exact same legacy decision while logging the challenger recommendation', () => {
    const prompt = 'fix this typescript bug in my router';
    const legacy = routeQuery(prompt);

    const dir = tmpDir();
    const sink = new InMemoryMemoryChallengerShadowSink();
    setMemoryChallengerShadowSink(sink);
    process.env.A3M_DECISION_ENGINE = 'memory';
    process.env.A3M_MEMORY_ENABLED = '1';
    process.env.A3M_MEMORY_DIR = dir;
    process.env.A3M_MEMORY_BACKEND = 'sqlite';
    resetGatewayMemoryForTests();

    const memoryMode = routeQuery(prompt);

    // Selection is unchanged: the legacy decision's selection fields are identical.
    expect(memoryMode.primary_model).toBe(legacy.primary_model);
    expect(memoryMode.fallback_models).toEqual(legacy.fallback_models);
    expect(memoryMode.estimated_cost).toBe(legacy.estimated_cost);
    expect(memoryMode.estimated_latency).toBe(legacy.estimated_latency);

    const records = sink.all();
    expect(records).toHaveLength(1);
    expect(records[0].mode).toBe('memory');
    expect(records[0].legacyCandidateId).toBeTruthy();
    // Memory is enabled but empty -> challenger declines and backs off to legacy.
    expect(records[0].challengerCandidateId).toBeNull();
    expect(records[0].explanation.join('\n')).toMatch(/legacy router/);

    // Memory singleton was initialised (durable sqlite in the temp dir), no episode yet.
    const mem = getGatewayMemory();
    expect(mem).not.toBeNull();
    expect(mem!.episodes()).toHaveLength(0);
  });
});
