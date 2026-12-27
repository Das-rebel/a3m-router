/**
 * Tests for scripts/routerarena_benchmark_run.mjs (RouterArena manifest ->
 * shared BenchmarkRun JSON via the CLI).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateBenchmarkRun } from '../../src/benchmark/benchmarkContracts';

const CLI = join(process.cwd(), 'scripts', 'routerarena_benchmark_run.mjs');
const hasDist = existsSync(join(process.cwd(), 'dist', 'benchmark', 'routerArenaRun.js'));

const RA_COMMIT = '00cb25a470165b846a24bf3f2112d22dfc5758ce';

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'ra-run-cli-'));
  const home = join(base, 'home');
  mkdirSync(join(home, '.config', 'a3m-router'), { recursive: true });
  writeFileSync(
    join(home, '.config', 'a3m-router', 'providers.json'),
    JSON.stringify({
      version: '2.0',
      providers: {
        cerebras: {
          name: 'selection-only test',
          baseUrl: 'http://127.0.0.1:9/v1',
          apiKeyEnv: '',
          apiKey: 'selection-only-not-a-real-key',
          models: ['gpt-120b'],
          costPerK: { input: 0.115, output: 0.51 },
          format: 'openai',
          type: 'api',
          priority: 10,
        },
      },
    })
  );
  const manifest = {
    schemaVersion: 'routerarena-a3m-manifest-v1',
    decisionPolicy: 'legacy-stateless',
    priceManifest: {
      source: `https://github.com/RouteWorks/RouterArena/blob/${RA_COMMIT}/model_cost/model_profiles.yaml`,
      asOf: '2026-12-27',
      sha256: 'a'.repeat(64),
      currency: 'USD',
      unit: 'USD per 1M tokens',
    },
    candidates: [
      {
        routerArenaModel: 'openai/gpt-oss-120b',
        a3mModelKey: 'cerebras/gpt-120b',
        candidateId: 'cerebras/gpt-120b@unknown',
        costPerMillionUsd: { input: 0.115, output: 0.51 },
      },
    ],
  };
  const manifestPath = join(base, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { base, home, manifestPath, manifest };
}

describe('routerarena_benchmark_run.mjs CLI', () => {
  it('writes a validated BenchmarkRun JSON', () => {
    if (!hasDist) return;
    const { base, home, manifestPath } = setup();
    try {
      const outPath = join(base, 'benchmark-run.json');
      const stdout = execFileSync(
        process.execPath,
        [
          CLI,
          '--manifest',
          manifestPath,
          '--out',
          outPath,
          '--split',
          'sub_10',
          '--dataset-hash',
          'd'.repeat(64),
          '--a3m-commit',
          '1234567',
          '--run-id',
          'run-cli-1',
          '--created-at',
          '2026-12-27T00:00:00.000Z',
          '--seed',
          '3',
          '--repeats',
          '2',
        ],
        { encoding: 'utf8', env: { ...process.env, HOME: home } }
      );
      const printed = JSON.parse(stdout);
      expect(printed.runId).toBe('run-cli-1');
      expect(printed.split).toBe('sub_10');
      expect(printed.a3mCommit).toBe('1234567');
      expect(printed.candidates).toEqual(['cerebras/gpt-120b@unknown']);
      expect(printed.routerPolicyVersion).toBe('legacy-stateless');

      const run = JSON.parse(readFileSync(outPath, 'utf8'));
      expect(validateBenchmarkRun(run)).toEqual([]);
      expect(run.schemaVersion).toBe('benchmark-run-v1');
      expect(run.a3mCommit).toBe('1234567');
      expect(run.seed).toBe(3);
      expect(run.repeats).toBe(2);
      expect(run.status).toBe('planned');
      expect(run.benchmarkSource.sourceCommit).toBe(RA_COMMIT);
      expect(run.benchmarkSource.split).toBe('sub_10');
      expect(run.benchmarkSource.datasetHash).toBe('d'.repeat(64));
      expect(run.candidatePool.candidates[0].price).toMatchObject({
        inputPerMillionUsd: 0.115,
        outputPerMillionUsd: 0.51,
      });
      expect(run.verifier.kind).toBe('deterministic');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30000);

  it('rejects price drift and missing arguments with a non-zero exit', () => {
    if (!hasDist) return;
    const { base, home, manifestPath, manifest } = setup();
    try {
      const drifted = {
        ...manifest,
        candidates: [
          { ...manifest.candidates[0], costPerMillionUsd: { input: 0.2, output: 0.51 } },
        ],
      };
      const driftPath = join(base, 'drifted.json');
      writeFileSync(driftPath, JSON.stringify(drifted));
      const r = spawnSync(
        process.execPath,
        [
          CLI,
          '--manifest',
          driftPath,
          '--out',
          join(base, 'out.json'),
          '--split',
          'sub_10',
          '--dataset-hash',
          'd'.repeat(64),
          '--a3m-commit',
          '1234567',
        ],
        { encoding: 'utf8', env: { ...process.env, HOME: home } }
      );
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/Price mismatch/);

      const missing = spawnSync(process.execPath, [CLI, '--manifest', manifestPath], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home },
      });
      expect(missing.status).toBe(2);
      expect(missing.stderr).toMatch(/Missing --out/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30000);
});
