/**
 * Tests for src/benchmark/benchmarkContracts.ts (BENCHMARK_STRATEGY_V1 §4.4).
 */

import { describe, expect, it } from 'vitest';
import {
  BENCHMARK_RUN_SCHEMA_VERSION,
  BENCHMARK_SOURCE_MANIFEST_SCHEMA_VERSION,
  CANDIDATE_POOL_MANIFEST_SCHEMA_VERSION,
  TASK_OUTCOME_SCHEMA_VERSION,
  BestSingleModelPolicy,
  SeededRandomPolicy,
  canonicalJson,
  chooseBestSingleModel,
  createBenchmarkSourceManifest,
  createCandidatePoolManifest,
  hashBenchmarkSourceManifest,
  hashCandidatePoolManifest,
  sha256Hex,
  validateBenchmarkRun,
  validateBenchmarkSourceManifest,
  validateCandidatePoolManifest,
  validateTaskOutcome,
  type BenchmarkRun,
  type BenchmarkSourceManifest,
  type CandidatePoolManifest,
  type TaskOutcome,
} from '../src/benchmark/benchmarkContracts';
import { deriveTaskSignature } from '../src/learning/taskSignature';
import { candidateIdentity } from '../src/identity/candidateIdentity';

const A = candidateIdentity('alpha', 'model-a', '1');
const B = candidateIdentity('beta', 'model-b', '2');

function sourceInput() {
  return {
    benchmarkId: 'routerarena',
    benchmarkName: 'RouterArena',
    release: 'v1',
    sourceUrl: 'https://github.com/RouteWorks/RouterArena',
    sourceCommit: '00cb25a470165b846a24bf3f2112d22dfc5758ce',
    split: 'sub_10',
    datasetHash: 'd'.repeat(64),
    repositoryLicense: 'MIT',
    datasetLicense: 'CC-BY-4.0',
    retrievedAt: '2026-12-27T00:00:00.000Z',
    officialEvaluatorVersion: 'router_inference@00cb25a',
  };
}

function source(): BenchmarkSourceManifest {
  return createBenchmarkSourceManifest(sourceInput());
}

function pool(): CandidatePoolManifest {
  return createCandidatePoolManifest({
    poolId: 'pool-1',
    createdAt: '2026-12-27T00:00:00.000Z',
    candidates: [
      {
        candidateId: A,
        provider: 'alpha',
        model: 'model-a',
        modelVersion: '1',
        available: true,
        price: {
          inputPerMillionUsd: 0.115,
          outputPerMillionUsd: 0.51,
          currency: 'USD',
          priceSource: 'routerarena/model_profiles.yaml@00cb25a',
          retrievedAt: '2026-12-27T00:00:00.000Z',
        },
      },
      {
        candidateId: B,
        provider: 'beta',
        model: 'model-b',
        modelVersion: '2',
        available: true,
        price: null,
      },
    ],
  });
}

function run(): BenchmarkRun {
  return {
    schemaVersion: BENCHMARK_RUN_SCHEMA_VERSION,
    runId: 'run-1',
    createdAt: '2026-12-27T00:00:00.000Z',
    a3mCommit: '81aa83d',
    routerPolicyVersion: 'legacy-policy-v1',
    adapterVersion: 'routerarena-plugin-v1',
    benchmarkSource: source(),
    candidatePool: pool(),
    priceManifest: {
      source: 'routerarena/model_profiles.yaml',
      currency: 'USD',
      retrievedAt: '2026-12-27T00:00:00.000Z',
    },
    seed: 42,
    repeats: 3,
    systemPromptHash: 's'.repeat(64),
    taskHarness: 'router_inference@00cb25a',
    toolDefinitions: ['bash', 'read'],
    contextLimits: { maxContextTokens: 128000, maxOutputTokens: 2048 },
    runtime: {
      nodeVersion: 'v24.24.0',
      platform: 'darwin-arm64',
      region: 'local',
      concurrency: 2,
      timeoutMs: 60000,
      maxRetries: 1,
      cachePolicy: 'no_cache',
    },
    verifier: { id: 'gateway-contract-verifier', version: '1', kind: 'schema' },
    status: 'planned',
  };
}

function outcome(over: Partial<TaskOutcome> = {}): TaskOutcome {
  return {
    schemaVersion: TASK_OUTCOME_SCHEMA_VERSION,
    benchmarkId: 'routerarena',
    taskId: 'task-1',
    candidateId: A,
    repeat: 0,
    outcome: 'verified_success',
    verifier: {
      id: 'unit-tests',
      version: '1',
      kind: 'deterministic',
      score: 1,
      reliability: 1,
      evidenceStatus: 'independently_verified',
      evidenceProvenance: 'routerarena://scorer',
      evidenceReferences: ['run-1'],
    },
    costUsd: 0.001,
    latencyMs: 123,
    timestamp: '2026-12-27T00:00:00.000Z',
    ...over,
  };
}

describe('canonical hashing', () => {
  it('sorts object keys recursively and is stable', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}'
    );
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('manifest hash is independent of key insertion order', () => {
    const s = source();
    const { manifestHash: _h, ...rest } = s;
    const reordered = Object.fromEntries(Object.entries(rest).reverse()) as typeof rest;
    expect(hashBenchmarkSourceManifest(reordered)).toBe(s.manifestHash);
  });
});

describe('BenchmarkSourceManifest', () => {
  it('creates a valid, hashed manifest with evaluationOnly defaulting to true', () => {
    const s = source();
    expect(s.schemaVersion).toBe(BENCHMARK_SOURCE_MANIFEST_SCHEMA_VERSION);
    expect(s.evaluationOnly).toBe(true);
    expect(s.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(validateBenchmarkSourceManifest(s)).toEqual([]);
  });

  it('detects tampering and reports missing fields', () => {
    const tampered = { ...source(), datasetHash: 'e'.repeat(64) };
    expect(validateBenchmarkSourceManifest(tampered)).toContain('manifestHash (mismatch)');

    expect(validateBenchmarkSourceManifest({ ...source(), benchmarkId: '' })).toContain('benchmarkId');
    expect(validateBenchmarkSourceManifest({ ...source(), sourceUrl: 'ftp://x' })).toContain('sourceUrl');
    expect(validateBenchmarkSourceManifest({ ...source(), sourceCommit: 'not-a-sha' })).toContain('sourceCommit');
  });
});

describe('CandidatePoolManifest', () => {
  it('creates a valid hashed pool with canonical identities and prices', () => {
    const p = pool();
    expect(p.schemaVersion).toBe(CANDIDATE_POOL_MANIFEST_SCHEMA_VERSION);
    expect(p.poolHash).toMatch(/^[0-9a-f]{64}$/);
    expect(validateCandidatePoolManifest(p)).toEqual([]);
    const { poolHash: _h, ...rest } = p;
    expect(hashCandidatePoolManifest({ ...rest, candidates: [...rest.candidates].reverse() as any })).not.toBe(
      p.poolHash
    );
  });

  it('rejects malformed identities, duplicates, bad prices and tampering', () => {
    expect(() =>
      createCandidatePoolManifest({
        poolId: 'x',
        createdAt: '2026-12-27T00:00:00.000Z',
        candidates: [
          { candidateId: 'not-canonical', provider: 'a', model: 'b', modelVersion: '1', available: true, price: null },
        ],
      })
    ).toThrow(/candidateId/);

    expect(() =>
      createCandidatePoolManifest({
        poolId: 'x',
        createdAt: '2026-12-27T00:00:00.000Z',
        candidates: [
          { candidateId: A, provider: 'wrong', model: 'model-a', modelVersion: '1', available: true, price: null },
        ],
      })
    ).toThrow(/provider/);

    expect(() =>
      createCandidatePoolManifest({
        poolId: 'x',
        createdAt: '2026-12-27T00:00:00.000Z',
        candidates: [
          { candidateId: A, provider: 'alpha', model: 'model-a', modelVersion: '1', available: true, price: null },
          { candidateId: A, provider: 'alpha', model: 'model-a', modelVersion: '1', available: true, price: null },
        ],
      })
    ).toThrow(/duplicate/);

    expect(() =>
      createCandidatePoolManifest({
        poolId: 'x',
        createdAt: '2026-12-27T00:00:00.000Z',
        candidates: [
          {
            candidateId: A,
            provider: 'alpha',
            model: 'model-a',
            modelVersion: '1',
            available: true,
            price: {
              inputPerMillionUsd: -1,
              outputPerMillionUsd: 1,
              currency: 'USD',
              priceSource: 'x',
              retrievedAt: '2026-12-27T00:00:00.000Z',
            },
          },
        ],
      })
    ).toThrow(/inputPerMillionUsd/);

    const p = pool();
    const tampered = {
      ...p,
      candidates: [{ ...p.candidates[0], price: { ...p.candidates[0].price!, outputPerMillionUsd: 9 } }, p.candidates[1]],
    };
    expect(validateCandidatePoolManifest(tampered)).toContain('poolHash (mismatch)');
  });
});

describe('BenchmarkRun', () => {
  it('validates a complete reproducibility envelope', () => {
    const r = run();
    expect(validateBenchmarkRun(r)).toEqual([]);
  });

  it('rejects missing/invalid reproducibility fields and bad embedded manifests', () => {
    expect(validateBenchmarkRun({ ...run(), a3mCommit: '' })).toContain('a3mCommit');
    expect(validateBenchmarkRun({ ...run(), a3mCommit: 'zzz' })).toContain('a3mCommit');
    expect(validateBenchmarkRun({ ...run(), repeats: 0 })).toContain('repeats');
    expect(validateBenchmarkRun({ ...run(), seed: undefined })).toContain('seed');
    expect(validateBenchmarkRun({ ...run(), status: 'bogus' })).toContain('status');
    expect(validateBenchmarkRun({ ...run(), runtime: { nodeVersion: '', platform: '' } })).toEqual(
      expect.arrayContaining(['runtime.nodeVersion', 'runtime.platform'])
    );
    expect(
      validateBenchmarkRun({
        ...run(),
        verifier: { id: 'v', version: '1', kind: 'bogus' },
      })
    ).toContain('verifier.kind');
    expect(
      validateBenchmarkRun({ ...run(), benchmarkSource: { ...source(), datasetHash: 'x' } })
    ).toContain('benchmarkSource.manifestHash (mismatch)');
    expect(
      validateBenchmarkRun({ ...run(), candidatePool: { ...pool(), poolHash: 'f'.repeat(64) } })
    ).toContain('candidatePool.poolHash (mismatch)');
  });
});

describe('TaskOutcome', () => {
  it('validates each outcome status with its verifier', () => {
    expect(validateTaskOutcome(outcome())).toEqual([]);
    expect(validateTaskOutcome(outcome({ outcome: 'verified_failure' }))).toEqual([]);
    expect(validateTaskOutcome(outcome({ outcome: 'unverified', verifier: { id: 'v', version: '1', kind: 'human' } }))).toEqual(
      []
    );
    expect(validateTaskOutcome(outcome({ outcome: 'unknown', verifier: { id: 'v', version: '1', kind: 'human' } }))).toEqual(
      []
    );
  });

  it('rejects invalid outcome, identity, ranges and withheld evidence for verified outcomes', () => {
    expect(validateTaskOutcome(outcome({ outcome: 'success' as never }))).toContain('outcome');
    expect(validateTaskOutcome(outcome({ candidateId: 'bad' }))).toContain('candidateId');
    expect(
      validateTaskOutcome(outcome({ verifier: { ...outcome().verifier, score: 1.5 } }))
    ).toContain('verifier.score');
    expect(validateTaskOutcome(outcome({ costUsd: -1 }))).toContain('costUsd');
    expect(validateTaskOutcome(outcome({ repeat: -1 }))).toContain('repeat');
    expect(
      validateTaskOutcome(outcome({ verifier: { ...outcome().verifier, evidenceStatus: 'stale' } }))
    ).toEqual(expect.arrayContaining(['outcome (withheld evidence cannot be a verified outcome)']));
    expect(
      validateTaskOutcome(
        outcome({ outcome: 'unverified', verifier: { ...outcome().verifier, evidenceStatus: 'stale' } })
      )
    ).toEqual([]);
  });
});

describe('common routing policies and best-single baseline', () => {
  const taskSignature = deriveTaskSignature({ prompt: 'fix this typescript bug', streaming: false });

  const candidates = [
    { candidateId: A, provider: 'alpha', model: 'model-a', modelVersion: '1', available: true },
    { candidateId: B, provider: 'beta', model: 'model-b', modelVersion: '2', available: true },
  ];

  const input = { taskId: 'task-1', taskSignature, candidates };

  it('BestSingleModelPolicy only returns its configured candidate when available', () => {
    expect(new BestSingleModelPolicy(A).select(input)).toBe(A);
    expect(new BestSingleModelPolicy(B).select(input)).toBe(B);
    expect(new BestSingleModelPolicy('gamma/model-c@1').select(input)).toBeNull();
    expect(
      new BestSingleModelPolicy(A).select({
        ...input,
        candidates: [{ ...candidates[0], available: false }, candidates[1]],
      })
    ).toBeNull();
  });

  it('SeededRandomPolicy is deterministic and only picks available candidates', () => {
    const c1 = [0, 1, 2, 3, 4].map((i) => {
      const p = new SeededRandomPolicy(7);
      // a fresh policy per call would repeat; use a shared policy below instead
      return p;
    });
    const p = new SeededRandomPolicy(7);
    const picks1 = [0, 1, 2, 3, 4].map(() => p.select(input));
    const p2 = new SeededRandomPolicy(7);
    const picks2 = [0, 1, 2, 3, 4].map(() => p2.select(input));
    expect(picks1).toEqual(picks2);
    expect(picks1.every((x) => x === A || x === B)).toBe(true);
    const unavailableOnly = new SeededRandomPolicy(7).select({
      ...input,
      candidates: [{ ...candidates[0], available: false }, { ...candidates[1], available: false }],
    });
    expect(unavailableOnly).toBeNull();
    expect(c1.length).toBe(5);
  });

  it('chooseBestSingleModel uses verified rates, tie-breaks by cost, ignores unverified/unknown', () => {
    const rows = [
      // A: 2/2 verified success, cost 1.0
      { candidateId: A, costUsd: 0.5, outcome: 'verified_success' as const },
      { candidateId: A, costUsd: 0.5, outcome: 'verified_success' as const },
      // B: 2/2 verified success, cost 0.4
      { candidateId: B, costUsd: 0.2, outcome: 'verified_success' as const },
      { candidateId: B, costUsd: 0.2, outcome: 'verified_success' as const },
      // noise
      { candidateId: B, costUsd: 0.0, outcome: 'unverified' as const },
      { candidateId: A, costUsd: 0.0, outcome: 'unknown' as const },
    ];
    expect(chooseBestSingleModel([A, B], rows)).toBe(B);
    const onlyUnverified = [
      { candidateId: A, costUsd: 0, outcome: 'unverified' as const },
      { candidateId: B, costUsd: 0, outcome: 'unknown' as const },
    ];
    expect(chooseBestSingleModel([A, B], onlyUnverified)).toBeNull();
  });
});
