/**
 * V4 Phase 2: real multi-process concurrency test.
 *
 * Spawns several OS processes that write overlapping requests/attempts/events
 * to the SAME store file and verifies:
 * - exactly one logical request (idempotent across processes),
 * - the union of attempts with no duplicates or lost writes,
 * - one ledger event (idempotent across processes).
 *
 * Uses the compiled `dist/` build (run `npm run build` first; skipped if dist
 * is absent so unit runs without a build still pass).
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonlMemoryStore } from '../src/learning/durableMemory';
import { MEMORY_DB_FILENAME } from '../src/learning/durableMemory';
import { loadNodeSqlite } from '../src/learning/episodeStore';

const DIST = join(process.cwd(), 'dist', 'learning', 'durableMemory.js');
const hasDist = existsSync(DIST);

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'a3m-mp-'));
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

function runChild(args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('close', (code) => resolve({ code: code ?? 1, stderr }));
  });
}

function childScript(): string {
  return `
const path = require('node:path');
const { SqliteMemoryStore, JsonlMemoryStore } = require(process.argv[2]);
const kind = process.argv[3];
const dir = process.argv[4];
const start = Number(process.argv[5]);
const count = Number(process.argv[6]);
const store = kind === 'sqlite'
  ? new SqliteMemoryStore(path.join(dir, 'memory.sqlite'))
  : new JsonlMemoryStore(path.join(dir, 'episodes.jsonl'), path.join(dir, 'events.jsonl'));
const canon = 'alpha/model-a@1';
const req = {
  schemaVersion: 'episode-request-v1',
  requestId: 'mp-1',
  idempotencyKey: 'mp-1',
  taskSignature: { schemaVersion: 'task-signature-v1', featureSchemaVersion: 'task-signature-v1', taskNiche: { coding: 1 }, taskFingerprint: 'a'.repeat(64), promptChars: 10, modality: 'text', complexity: 0.2, reasoningDepth: 0.2, riskClass: 'low', contextSizeTokens: 10, outputContract: 'text', toolsRequired: [], executionMode: 'non_stream' },
  candidateSet: [canon],
  selectedCandidate: canon,
  decisionPolicyVersion: 'legacy-policy-v1',
  routerVersion: '2.18.0',
  timestamp: '2026-12-21T00:00:00.000Z',
};
for (let i = 0; i < 5; i++) store.appendRequest(req);
for (let i = 0; i < count; i++) {
  const n = start + i;
  store.appendAttempt({
    schemaVersion: 'episode-attempt-v1',
    attemptId: 'mp-1:a' + n,
    requestId: 'mp-1',
    attemptIndex: n,
    candidateId: canon,
    provider: 'alpha',
    model: 'model-a',
    modelVersion: '1',
    fallbackUsed: false,
    transportOutcome: 'success',
    timestamp: '2026-12-21T00:00:00.000Z',
  });
}
store.append({
  eventId: 'mp-e1',
  requestId: 'mp-1',
  attemptId: 'mp-1:a1',
  type: 'attempt_finished',
  eventSchemaVersion: 'learning-event-v1',
  taskNiche: { coding: 1 },
  featureSchemaVersion: 'task-signature-v1',
  provider: 'alpha',
  model: 'model-a',
  modelVersion: '1',
  transportOutcome: 'success',
  decisionPolicyVersion: 'legacy-policy-v1',
  timestamp: '2026-12-21T00:00:00.000Z',
});
store.close();
`;
}

describe('multi-process durable writes', () => {
  it.skipIf(!hasDist)('SQLite store is idempotent and lossless across 4 OS processes', async () => {
    if (!loadNodeSqlite()) return;
    const dir = tmpDir();
    const script = join(dir, 'child.js');
    writeFileSync(script, childScript());

    // 4 processes, overlapping attempt ranges 1-15, 11-25, 21-35, 31-45
    // -> union is 45 attempts; each process also appends the same request 5x
    // and the same ledger event.
    const runs = await Promise.all([
      runChild([script, DIST, 'sqlite', dir, '1', '15']),
      runChild([script, DIST, 'sqlite', dir, '11', '15']),
      runChild([script, DIST, 'sqlite', dir, '21', '15']),
      runChild([script, DIST, 'sqlite', dir, '31', '15']),
    ]);
    for (const r of runs) expect(r.stderr).toBe('');
    expect(runs.every((r) => r.code === 0)).toBe(true);

    const { SqliteMemoryStore } = await import('../src/learning/durableMemory');
    const store = new SqliteMemoryStore(join(dir, MEMORY_DB_FILENAME));
    expect(store.countRequests()).toBe(1);
    expect(store.countAttempts()).toBe(45);
    expect(store.all()).toHaveLength(1);
    expect(store.getEpisode('mp-1')!.attempts).toHaveLength(45);
    store.close();
  });

  it.skipIf(!hasDist)('JSONL fallback is idempotent and lossless across 4 OS processes', async () => {
    const dir = tmpDir();
    const script = join(dir, 'child.js');
    writeFileSync(script, childScript());

    const runs = await Promise.all([
      runChild([script, DIST, 'jsonl', dir, '1', '15']),
      runChild([script, DIST, 'jsonl', dir, '11', '15']),
      runChild([script, DIST, 'jsonl', dir, '21', '15']),
      runChild([script, DIST, 'jsonl', dir, '31', '15']),
    ]);
    for (const r of runs) expect(r.stderr).toBe('');
    expect(runs.every((r) => r.code === 0)).toBe(true);

    const store = new JsonlMemoryStore(join(dir, 'episodes.jsonl'), join(dir, 'events.jsonl'));
    expect(store.countRequests()).toBe(1);
    expect(store.countAttempts()).toBe(45);
    expect(store.all()).toHaveLength(1);
    store.close();
  });
});
