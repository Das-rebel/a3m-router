/**
 * Tests for `a3m-router memory inspect --versions`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryStore, GatewayMemory } from '../../src/learning/durableMemory';
import { deriveTaskSignature } from '../../src/learning/taskSignature';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const hasDist = existsSync(CLI);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'a3m-memory-inspect-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function seedMemory(records: { model: string; modelVersion: string; modelVersionSource: any }[]): void {
  const store = createMemoryStore({ dir, prefer: 'auto' });
  const mem = new GatewayMemory({
    store,
    routerVersion: 'test',
    decisionPolicyVersion: 'test',
    enableProjection: false,
  });
  const sig = deriveTaskSignature({ prompt: 'hello world', streaming: false });
  records.forEach((r, i) => {
    const requestId = `r-${i}`;
    const candidateId = `test/${r.model}@${r.modelVersion}`;
    mem.recordRequest({
      requestId,
      prompt: 'hello world',
      candidateSet: [candidateId],
      selectedCandidate: candidateId,
      endpoint: '/v1/chat/completions',
      streaming: false,
    });
    mem.recordAttemptFinish({
      requestId,
      attemptId: `${requestId}:a1`,
      attemptIndex: 1,
      candidateId,
      provider: 'test',
      model: r.model,
      modelVersion: r.modelVersion,
      modelVersionSource: r.modelVersionSource,
      fallbackUsed: false,
      taskNiche: sig.taskNiche,
      featureSchemaVersion: sig.featureSchemaVersion,
      executionMode: 'non_stream',
      transportOutcome: 'success',
      responseUsability: 'usable',
    });
  });
  store.close();
}

describe('a3m-router memory inspect', () => {
  it.skipIf(!hasDist)('reports version provenance as JSON', () => {
    seedMemory([
      { model: 'm-exact', modelVersion: '2024-08-06', modelVersionSource: 'exact_version' },
      { model: 'm-conf', modelVersion: '2024-11-20', modelVersionSource: 'configured_version' },
      { model: 'm-alias', modelVersion: 'unknown', modelVersionSource: 'mutable_alias' },
      { model: 'm-unknown', modelVersion: 'unknown', modelVersionSource: 'unknown_version' },
    ]);

    const res = spawnSync(
      process.execPath,
      [CLI, 'memory', 'inspect', '--versions', '--json', '--dir', dir],
      { encoding: 'utf8' }
    );
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.schemaVersion).toBe('memory-inspect-v1');
    expect(out.dir).toBe(dir);
    expect(out.attemptCount).toBe(4);
    expect(out.versions.total).toBe(4);
    expect(out.versions.exact_version).toBe(1);
    expect(out.versions.configured_version).toBe(1);
    expect(out.versions.mutable_alias).toBe(1);
    expect(out.versions.unknown_version).toBe(1);
    expect(out.versions.concreteVersionFraction).toBeCloseTo(0.5, 10);
  });

  it.skipIf(!hasDist)('prints a human-readable report', () => {
    seedMemory([
      { model: 'm-exact', modelVersion: '2024-08-06', modelVersionSource: 'exact_version' },
    ]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'memory', 'inspect', '--versions', '--dir', dir],
      { encoding: 'utf8' }
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('model version provenance');
    expect(res.stdout).toContain('exact_version');
    expect(res.stdout).toContain('100.0%');
  });

  it.skipIf(!hasDist)('omits the version breakdown unless --versions is passed', () => {
    seedMemory([
      { model: 'm-exact', modelVersion: '2024-08-06', modelVersionSource: 'exact_version' },
    ]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'memory', 'inspect', '--json', '--dir', dir],
      { encoding: 'utf8' }
    );
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.attemptCount).toBe(1);
    expect(out.versions).toBeUndefined();
  });

  it.skipIf(!hasDist)('rejects unknown flags with a non-zero exit', () => {
    const res = spawnSync(
      process.execPath,
      [CLI, 'memory', 'inspect', '--nope', '--dir', dir],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('unknown flag');
  });
});
