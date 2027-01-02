/**
 * Tests for `a3m-router benchmark report`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BENCHMARK_ATTESTATION_SCHEMA_VERSION,
  signBenchmarkAttestation,
  summarizeBenchmarkCost,
  type BenchmarkRequestCostRecord,
  type UnsignedBenchmarkVerifierAttestation,
} from '../../src/evaluation/benchmarkAttestation';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const hasDist = existsSync(CLI);
const SECRET = 'benchmark-controller-secret';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'a3m-benchmark-cli-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function requestRecord(attemptId: string): BenchmarkRequestCostRecord {
  return {
    attemptId,
    provider: 'acme',
    model: 'coder',
    modelVersion: '1',
    promptTokens: 100,
    completionTokens: 50,
    actualCostUsd: 0.01,
    timestamp: '2026-12-31T12:00:00.000Z',
  };
}

function makeAttestation(overrides: Partial<UnsignedBenchmarkVerifierAttestation> = {}) {
  const requestRecords = [requestRecord('a1'), requestRecord('a2')];
  const base: UnsignedBenchmarkVerifierAttestation = {
    schemaVersion: BENCHMARK_ATTESTATION_SCHEMA_VERSION,
    attestationId: 'att-1',
    benchmark: { name: 'terminal_bench', release: 'terminal-bench-core==0.1.1' },
    officialTaskId: 'task-1',
    candidate: {
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      candidateId: 'acme/coder@1',
    },
    trajectoryId: 'traj-1',
    attemptIds: ['a1', 'a2'],
    result: { commitSha: 'a'.repeat(40) },
    officialVerifier: {
      id: 'terminal-bench-official-verifier',
      version: '3.0',
      verifiedProperty: 'terminal_bench_task_pass',
    },
    officialResult: { outcome: 'success', score: 1 },
    timing: {
      agentStartedAt: '2026-12-31T11:00:00.000Z',
      agentCompletedAt: '2026-12-31T11:05:00.000Z',
      verifierStartedAt: '2026-12-31T11:05:00.000Z',
      verifierCompletedAt: '2026-12-31T11:06:00.000Z',
    },
    cost: {
      requestRecords,
      ...summarizeBenchmarkCost(requestRecords),
    },
    retries: 0,
    fallbackUsed: false,
    modelChangedInSession: false,
    signedBy: 'terminal-bench-controller',
    executedAt: '2026-12-31T12:00:00.000Z',
    ...overrides,
  };
  return signBenchmarkAttestation(base, SECRET);
}

function writeJsonl(file: string, rows: unknown[]): void {
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('a3m-router benchmark report', () => {
  it.skipIf(!hasDist)('validates and aggregates signed attestations', () => {
    const file = join(dir, 'attestations.jsonl');
    writeJsonl(file, [makeAttestation()]);
    const res = spawnSync(process.execPath, [CLI, 'benchmark', 'report', '--file', file, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, A3M_BENCHMARK_ATTESTATION_SECRET: SECRET },
    });
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.ok).toBe(true);
    expect(out.accepted).toBe(1);
    expect(out.rejected).toEqual([]);
    expect(out.byCandidate).toHaveLength(1);
    expect(out.byCandidate[0].trajectories).toBe(1);
    expect(out.byCandidate[0].verifiedSuccesses).toBe(1);
    expect(out.byCandidate[0].totalCostUsd).toBeCloseTo(0.02, 10);
  });

  it.skipIf(!hasDist)('rejects a forged attestation and exits 1', () => {
    const file = join(dir, 'forged.jsonl');
    writeJsonl(file, [makeAttestation(), { ...makeAttestation(), attestationId: 'att-forged', officialResult: { outcome: 'failure', score: 0 } }]);
    const res = spawnSync(process.execPath, [CLI, 'benchmark', 'report', '--file', file, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, A3M_BENCHMARK_ATTESTATION_SECRET: SECRET },
    });
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    expect(out.ok).toBe(false);
    expect(out.rejected).toHaveLength(1);
    expect(out.rejected[0]).toContain('att-forged');
  });

  it.skipIf(!hasDist)('requires the attestation secret in the environment', () => {
    const file = join(dir, 'attestations.jsonl');
    writeJsonl(file, [makeAttestation()]);
    const env = { ...process.env };
    delete env.A3M_BENCHMARK_ATTESTATION_SECRET;
    const res = spawnSync(process.execPath, [CLI, 'benchmark', 'report', '--file', file], {
      encoding: 'utf8',
      env,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('A3M_BENCHMARK_ATTESTATION_SECRET');
  });

  it.skipIf(!hasDist)('reports a missing required flag', () => {
    const res = spawnSync(process.execPath, [CLI, 'benchmark', 'report'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--file');
  });

  it.skipIf(!hasDist)('prints a human-readable table by default', () => {
    const file = join(dir, 'attestations.jsonl');
    writeJsonl(file, [makeAttestation()]);
    const res = spawnSync(process.execPath, [CLI, 'benchmark', 'report', '--file', file], {
      encoding: 'utf8',
      env: { ...process.env, A3M_BENCHMARK_ATTESTATION_SECRET: SECRET },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('A3M benchmark verifier attestation report');
    expect(res.stdout).toContain('| Candidate | Trajectories |');
    expect(res.stdout).toContain('acme/coder@1');
  });
});
