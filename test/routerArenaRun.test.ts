/**
 * Tests for src/benchmark/routerArenaRun.ts (RouterArena manifest -> shared
 * BenchmarkSourceManifest / CandidatePoolManifest / BenchmarkRun envelope).
 */

import { describe, expect, it } from 'vitest';
import {
  ROUTERARENA_ADAPTER_VERSION,
  buildRouterArenaBenchmarkRun,
} from '../src/benchmark/routerArenaRun';
import {
  ROUTERARENA_MANIFEST_SCHEMA_VERSION,
  type RouterArenaA3MProfile,
  type RouterArenaManifest,
} from '../src/benchmark/routerArenaAdapter';
import {
  validateBenchmarkRun,
  validateBenchmarkSourceManifest,
  validateCandidatePoolManifest,
} from '../src/benchmark/benchmarkContracts';

const RA_COMMIT = '00cb25a470165b846a24bf3f2112d22dfc5758ce';
const priceSource = `https://github.com/RouteWorks/RouterArena/blob/${RA_COMMIT}/model_cost/model_profiles.yaml`;

const profiles: Record<string, RouterArenaA3MProfile> = {
  'cerebras/gpt-oss-120b': {
    name: 'cerebras/gpt-oss-120b',
    provider: 'cerebras',
    modelVersion: 'unknown',
    cost_per_1k_input: 0.115,
    cost_per_1k_output: 0.51,
  },
  'google/gemini-2.5-flash': {
    name: 'google/gemini-2.5-flash',
    provider: 'google',
    modelVersion: 'unknown',
    cost_per_1k_input: 0.3,
    cost_per_1k_output: 2.5,
  },
};

function manifest(): RouterArenaManifest {
  return {
    schemaVersion: ROUTERARENA_MANIFEST_SCHEMA_VERSION,
    decisionPolicy: 'legacy-stateless',
    priceManifest: {
      source: priceSource,
      asOf: '2026-12-27',
      sha256: 'b'.repeat(64),
      currency: 'USD',
      unit: 'USD per 1M tokens',
    },
    candidates: [
      {
        routerArenaModel: 'openai/gpt-oss-120b',
        a3mModelKey: 'cerebras/gpt-oss-120b',
        candidateId: 'cerebras/gpt-oss-120b@unknown',
        costPerMillionUsd: { input: 0.115, output: 0.51 },
      },
      {
        routerArenaModel: 'google/gemini-2.5-flash',
        a3mModelKey: 'google/gemini-2.5-flash',
        candidateId: 'google/gemini-2.5-flash@unknown',
        costPerMillionUsd: { input: 0.3, output: 2.5 },
      },
    ],
  };
}

function input(over: Record<string, unknown> = {}) {
  return {
    manifest: manifest(),
    a3mCommit: '166e754',
    split: 'sub_10',
    datasetHash: 'd'.repeat(64),
    runId: 'run-1',
    createdAt: '2026-12-27T00:00:00.000Z',
    seed: 42,
    repeats: 3,
    profiles,
    runtime: { platform: 'darwin-arm64' },
    ...over,
  };
}

describe('buildRouterArenaBenchmarkRun', () => {
  it('builds a validated source manifest, candidate pool and benchmark run', () => {
    const env = buildRouterArenaBenchmarkRun(input() as any);

    // Source manifest
    expect(env.source.benchmarkId).toBe('routerarena');
    expect(env.source.benchmarkName).toBe('RouterArena');
    expect(env.source.split).toBe('sub_10');
    expect(env.source.sourceCommit).toBe(RA_COMMIT);
    expect(env.source.evaluationOnly).toBe(true);
    expect(env.source.datasetHash).toBe('d'.repeat(64));
    // RouterArena licence metadata must not use the ambiguous MIT value.
    expect(env.source.repositoryLicense).toBe('Apache-2.0');
    expect(env.source.datasetLicense).toBe('CC-BY-4.0');
    expect((env.source as any).license).toBeUndefined();
    expect(JSON.stringify(env.source)).not.toContain('"MIT"');
    expect(env.source.manifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(validateBenchmarkSourceManifest(env.source)).toEqual([]);

    // Candidate pool
    expect(env.candidatePool.candidates).toHaveLength(2);
    expect(env.candidatePool.poolHash).toMatch(/^[0-9a-f]{64}$/);
    expect(validateCandidatePoolManifest(env.candidatePool)).toEqual([]);
    const c0 = env.candidatePool.candidates.find((c) => c.candidateId === 'cerebras/gpt-oss-120b@unknown')!;
    expect(c0.price).toMatchObject({
      inputPerMillionUsd: 0.115,
      outputPerMillionUsd: 0.51,
      currency: 'USD',
      retrievedAt: '2026-12-27T00:00:00.000Z',
    });
    expect(c0.price!.priceSource).toContain('github.com/RouteWorks/RouterArena');

    // BenchmarkRun
    expect(env.run.schemaVersion).toBe('benchmark-run-v1');
    expect(env.run.a3mCommit).toBe('166e754');
    expect(env.run.selectorCommit).toBe(undefined);
    expect(env.run.envelopeCommit).toBeUndefined();
    expect(env.run.routerPolicyVersion).toBe('legacy-stateless');
    expect(env.run.adapterVersion).toBe(ROUTERARENA_ADAPTER_VERSION);
    expect(env.run.seed).toBe(42);
    expect(env.run.repeats).toBe(3);
    expect(env.run.status).toBe('planned');
    expect(env.run.benchmarkSource.manifestHash).toBe(env.source.manifestHash);
    expect(env.run.candidatePool.poolHash).toBe(env.candidatePool.poolHash);
    expect(env.run.priceManifest).toEqual({
      source: priceSource,
      currency: 'USD',
      retrievedAt: '2026-12-27T00:00:00.000Z',
      sha256: 'b'.repeat(64),
    });
    expect(env.run.runtime.nodeVersion).toBe(process.version);
    expect(env.run.runtime.platform).toBe('darwin-arm64');
    expect(env.run.verifier.kind).toBe('deterministic');
    expect(validateBenchmarkRun(env.run)).toEqual([]);
  });

  it('is deterministic and supports explicit overrides', () => {
    const a = buildRouterArenaBenchmarkRun(input() as any);
    const b = buildRouterArenaBenchmarkRun(input() as any);
    expect(a).toEqual(b);

    const override = buildRouterArenaBenchmarkRun(
      input({ sourceCommit: 'abcdef1234567', split: 'robustness', runId: 'run-2' } as any)
    );
    expect(override.source.sourceCommit).toBe('abcdef1234567');
    expect(override.source.split).toBe('robustness');
    expect(override.run.runId).toBe('run-2');
  });

  it('records selectorCommit and envelopeCommit separately', () => {
    const env = buildRouterArenaBenchmarkRun(
      input({
        a3mCommit: '3f771eb',
        selectorCommit: '3f771eb',
        envelopeCommit: '9c11397',
      } as any)
    );
    expect(env.run.a3mCommit).toBe('3f771eb');
    expect(env.run.selectorCommit).toBe('3f771eb');
    expect(env.run.envelopeCommit).toBe('9c11397');
    expect(validateBenchmarkRun(env.run)).toEqual([]);
    expect(
      validateBenchmarkRun({ ...env.run, selectorCommit: 'not-hex' } as any)
    ).toContain('selectorCommit');
  });


  it('rejects price drift between the RouterArena manifest and A3M profiles', () => {
    const m = manifest();
    m.candidates[0].costPerMillionUsd.input = 0.2;
    expect(() => buildRouterArenaBenchmarkRun(input({ manifest: m }) as any)).toThrow(/Price mismatch/);
  });

  it('rejects missing required reproducibility inputs', () => {
    expect(() => buildRouterArenaBenchmarkRun(input({ datasetHash: '' }) as any)).toThrow(/datasetHash/);
    expect(() => buildRouterArenaBenchmarkRun(input({ a3mCommit: '' }) as any)).toThrow(/a3mCommit/);
    expect(() => buildRouterArenaBenchmarkRun(input({ split: '' }) as any)).toThrow(/split/);
    expect(() => buildRouterArenaBenchmarkRun(input({ runId: '' }) as any)).toThrow(/runId/);
    expect(() => buildRouterArenaBenchmarkRun(input({ createdAt: '' }) as any)).toThrow(/createdAt/);
  });
});
