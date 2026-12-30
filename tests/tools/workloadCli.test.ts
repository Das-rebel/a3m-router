/**
 * Tests for `a3m-router workload audit` and `a3m-router workload import`.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkloadEvidenceRecord } from '../../src/learning/workloadLedger';
import {
  TEST_SECRET,
  makeEvidenceRecord,
  makeUnverifiedRecord,
} from '../helpers/workloadFixtures';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const hasDist = existsSync(CLI);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'a3m-workload-cli-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function validRecord(id: string, taskId: string, outcome: 'success' | 'unverified'): WorkloadEvidenceRecord {
  if (outcome === 'unverified') {
    return makeUnverifiedRecord(id, taskId, 'openai', 'gpt-4o-2024-08-06', '2024-08-06');
  }
  return makeEvidenceRecord({
    recordId: id,
    taskId,
    provider: 'openai',
    model: 'gpt-4o-2024-08-06',
    modelVersion: '2024-08-06',
  });
}

function writeJsonl(file: string, records: unknown[]): void {
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('a3m-router workload CLI', () => {
  it.skipIf(!hasDist)('audits a valid receipt-backed evidence file and reports outcomes and provenance', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [
      validRecord('r1', 't1', 'success'),
      validRecord('r2', 't2', 'unverified'),
    ]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'audit', '--file', file, '--receipt-secret', TEST_SECRET, '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.ok).toBe(true);
    expect(out.records).toBe(2);
    expect(out.outcomes.success).toBe(1);
    expect(out.outcomes.unverified).toBe(1);
    expect(out.versionProvenance.exact_version).toBe(2);
    expect(out.issues).toEqual([]);
  });

  it.skipIf(!hasDist)('accepts the receipt secret from A3M_VERIFIER_RECEIPT_SECRET', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success')]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'audit', '--file', file, '--json'],
      { encoding: 'utf8', env: { ...process.env, A3M_VERIFIER_RECEIPT_SECRET: TEST_SECRET } }
    );
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).ok).toBe(true);
  });

  it.skipIf(!hasDist)('rejects a verified record when no receipt secret is supplied', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success')]);
    const env = { ...process.env };
    delete env.A3M_VERIFIER_RECEIPT_SECRET;
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'audit', '--file', file, '--json'],
      { encoding: 'utf8', env }
    );
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    expect(out.ok).toBe(false);
    expect(out.issues.join(' ')).toContain('cannot be authenticated without a receipt secret');
  });

  it.skipIf(!hasDist)('rejects a verified record when the receipt secret is wrong', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success')]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'audit', '--file', file, '--receipt-secret', 'wrong-secret', '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout).issues.join(' ')).toContain('signature');
  });

  it.skipIf(!hasDist)('fails the audit when a recorded outcome its criteria do not prove', () => {
    const file = join(dir, 'tampered.jsonl');
    const rec = validRecord('r1', 't1', 'success');
    rec.verification.criteria[0].passed = false;
    writeJsonl(file, [rec]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'audit', '--file', file, '--receipt-secret', TEST_SECRET, '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    expect(out.ok).toBe(false);
    expect(out.issues.join(' ')).toContain('criteria give');
  });

  it.skipIf(!hasDist)('rejects raw content fields in an evidence file', () => {
    const file = join(dir, 'raw.jsonl');
    writeJsonl(file, [{ ...validRecord('r1', 't1', 'success'), prompt: 'secret prompt' }]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'audit', '--file', file, '--receipt-secret', TEST_SECRET, '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    expect(out.issues.join(' ')).toContain('raw content fields');
  });

  it.skipIf(!hasDist)('reports malformed JSON lines instead of skipping them', () => {
    const file = join(dir, 'bad.jsonl');
    writeFileSync(file, '{"schemaVersion":"workload-evidence-v1"\n', 'utf8');
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'audit', '--file', file, '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    expect(out.issues.join(' ')).toContain('invalid JSON');
  });

  it.skipIf(!hasDist)('imports valid evidence into the memory directory', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success'), validRecord('r2', 't2', 'unverified')]);
    const memoryDir = join(dir, 'memory');
    const res = spawnSync(
      process.execPath,
      [
        CLI,
        'workload',
        'import',
        '--file',
        file,
        '--dir',
        memoryDir,
        '--receipt-secret',
        TEST_SECRET,
        '--json',
      ],
      { encoding: 'utf8' }
    );
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.imported).toBe(2);
    expect(out.rejected).toEqual([]);
    const target = join(memoryDir, 'workload-evidence.jsonl');
    const lines = readFileSync(target, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]);
    expect(first.recordId).toBe('r1');
  });

  it.skipIf(!hasDist)('rejects a verified record on import without a receipt secret', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success')]);
    const memoryDir = join(dir, 'memory');
    const env = { ...process.env };
    delete env.A3M_VERIFIER_RECEIPT_SECRET;
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'import', '--file', file, '--dir', memoryDir, '--json'],
      { encoding: 'utf8', env }
    );
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    expect(out.imported).toBe(0);
    expect(out.rejected.join(' ')).toContain('rejected by validation');
  });

  it.skipIf(!hasDist)('reports a missing required flag', () => {
    const res = spawnSync(process.execPath, [CLI, 'workload', 'audit'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--file');
  });

  it.skipIf(!hasDist)('reports an unknown workload subcommand', () => {
    const res = spawnSync(process.execPath, [CLI, 'workload', 'nope'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('unknown workload subcommand');
  });
});

describe('a3m-router workload verify', () => {
  const nodeCommand = (code: number) =>
    JSON.stringify([process.execPath, '-e', `process.exit(${code})`]);

  function verifyArgs(outDir: string, overrides: Record<string, string> = {}): string[] {
    const defaults: Record<string, string> = {
      '--task-id': 'verify-task-1',
      '--provider': 'acme',
      '--model': 'coder',
      '--model-version': '1',
      '--repo': dir,
      '--base-sha': 'a'.repeat(40),
      '--result-sha': 'b'.repeat(40),
      '--build': nodeCommand(0),
      '--test': nodeCommand(0),
      '--acceptance': nodeCommand(0),
      '--regression': nodeCommand(0),
      '--out-dir': outDir,
      '--receipt-secret': TEST_SECRET,
      '--receipt-id': 'receipt-cli-1',
    };
    const merged = { ...defaults, ...overrides };
    const args = ['workload', 'verify'];
    for (const [k, v] of Object.entries(merged)) {
      if (v !== '') args.push(k, v);
    }
    return args;
  }

  it.skipIf(!hasDist)('runs the verifier, writes a signed receipt and an auditable evidence record', () => {
    const outDir = join(dir, 'pilot');
    const res = spawnSync(process.execPath, [CLI, ...verifyArgs(outDir), '--json'], {
      encoding: 'utf8',
    });
    expect(res.status, res.stderr).toBe(0);
    const summary = JSON.parse(res.stdout);
    expect(summary.taskOutcome).toBe('success');
    expect(summary.receiptId).toBe('receipt-cli-1');
    expect(existsSync(summary.receiptPath)).toBe(true);
    expect(existsSync(summary.evidencePath)).toBe(true);
    expect(summary.commands.map((c: { exitCode: number }) => c.exitCode)).toEqual([0, 0, 0, 0]);
    expect(summary.repository).toEqual({ baseSha: 'a'.repeat(40), resultSha: 'b'.repeat(40) });
    expect(summary.costUsd).toBeNull();

    // The evidence record audit passes with the receipt secret.
    const audit = spawnSync(
      process.execPath,
      [
        CLI,
        'workload',
        'audit',
        '--file',
        summary.evidencePath,
        '--receipt-secret',
        TEST_SECRET,
        '--json',
      ],
      { encoding: 'utf8' }
    );
    expect(audit.status, audit.stderr).toBe(0);
    const auditOut = JSON.parse(audit.stdout);
    expect(auditOut.ok).toBe(true);
    expect(auditOut.outcomes.success).toBe(1);
  });

  it.skipIf(!hasDist)('records a failure outcome when a verifier command exits non-zero', () => {
    const outDir = join(dir, 'pilot-fail');
    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(outDir, { '--test': nodeCommand(1), '--receipt-id': 'receipt-cli-2' }), '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status, res.stderr).toBe(0);
    const summary = JSON.parse(res.stdout);
    expect(summary.taskOutcome).toBe('failure');
    expect(summary.commands.find((c: { kind: string }) => c.kind === 'test').exitCode).toBe(1);
  });

  it.skipIf(!hasDist)('reports missing required options', () => {
    const outDir = join(dir, 'pilot-missing');
    const args = verifyArgs(outDir, { '--task-id': '', '--build': '' });
    const res = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--task-id');
    expect(res.stderr).toContain('--build');
  });

  it.skipIf(!hasDist)('rejects a malformed base SHA instead of signing it', () => {
    const outDir = join(dir, 'pilot-badsha');
    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(outDir, { '--base-sha': 'not-a-sha' }), '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('repository.baseSha');
  });

  it.skipIf(!hasDist)('rejects a malformed JSON command argv', () => {
    const outDir = join(dir, 'pilot-badargv');
    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(outDir, { '--build': '[1,2]' }), '--json'],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('JSON array of non-empty strings');
  });

  it.skipIf(!hasDist)('accepts the receipt secret from A3M_VERIFIER_RECEIPT_SECRET', () => {
    const outDir = join(dir, 'pilot-env');
    const args = verifyArgs(outDir, { '--receipt-secret': '' });
    const res = spawnSync(process.execPath, [CLI, ...args, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, A3M_VERIFIER_RECEIPT_SECRET: TEST_SECRET },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).taskOutcome).toBe('success');
  });
});

describe('a3m-router workload report', () => {
  it.skipIf(!hasDist)('emits a JSON audit report over a verified ledger', () => {
    const outDir = join(dir, 'pilot-report');
    const verify = spawnSync(
      process.execPath,
      [
        CLI,
        'workload',
        'verify',
        '--task-id',
        'report-task',
        '--provider',
        'acme',
        '--model',
        'coder',
        '--model-version',
        '1',
        '--repo',
        dir,
        '--base-sha',
        'a'.repeat(40),
        '--result-sha',
        'b'.repeat(40),
        '--build',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--test',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--acceptance',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--regression',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--out-dir',
        outDir,
        '--receipt-secret',
        TEST_SECRET,
        '--json',
      ],
      { encoding: 'utf8' }
    );
    expect(verify.status, verify.stderr).toBe(0);
    const evidenceFile = JSON.parse(verify.stdout).evidencePath;

    const report = spawnSync(
      process.execPath,
      [CLI, 'workload', 'report', '--file', evidenceFile, '--receipt-secret', TEST_SECRET, '--json'],
      { encoding: 'utf8' }
    );
    expect(report.status, report.stderr).toBe(0);
    const parsed = JSON.parse(report.stdout);
    expect(parsed.schemaVersion).toBe('workload-report-v1');
    expect(parsed.audit.ok).toBe(true);
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0].completedBy).toEqual(['acme/coder@1']);
    expect(parsed.byCandidate).toHaveLength(1);
    expect(parsed.byCandidate[0].verifiedSuccesses).toBe(1);
    expect(parsed.recommendation.action).toBe('insufficient_evidence');
  });

  it.skipIf(!hasDist)('prints a markdown report by default', () => {
    const outDir = join(dir, 'pilot-report-md');
    const verify = spawnSync(
      process.execPath,
      [
        CLI,
        'workload',
        'verify',
        '--task-id',
        'report-task-md',
        '--provider',
        'acme',
        '--model',
        'coder',
        '--model-version',
        '1',
        '--repo',
        dir,
        '--base-sha',
        'a'.repeat(40),
        '--result-sha',
        'b'.repeat(40),
        '--build',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--test',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--acceptance',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--regression',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--out-dir',
        outDir,
        '--receipt-secret',
        TEST_SECRET,
        '--json',
      ],
      { encoding: 'utf8' }
    );
    const evidenceFile = JSON.parse(verify.stdout).evidencePath;
    const report = spawnSync(
      process.execPath,
      [CLI, 'workload', 'report', '--file', evidenceFile, '--receipt-secret', TEST_SECRET],
      { encoding: 'utf8' }
    );
    expect(report.status, report.stderr).toBe(0);
    expect(report.stdout).toContain('# AI Coding Model Audit');
    expect(report.stdout).toContain('Which model completed each task?');
    expect(report.stdout).toContain('## Recommendation');
  });

  it.skipIf(!hasDist)('fails when a record was forged or tampered', () => {
    const outDir = join(dir, 'pilot-report-bad');
    const verify = spawnSync(
      process.execPath,
      [
        CLI,
        'workload',
        'verify',
        '--task-id',
        'report-task-bad',
        '--provider',
        'acme',
        '--model',
        'coder',
        '--model-version',
        '1',
        '--repo',
        dir,
        '--base-sha',
        'a'.repeat(40),
        '--result-sha',
        'b'.repeat(40),
        '--build',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--test',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--acceptance',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--regression',
        JSON.stringify([process.execPath, '-e', 'process.exit(0)']),
        '--out-dir',
        outDir,
        '--receipt-secret',
        TEST_SECRET,
        '--json',
      ],
      { encoding: 'utf8' }
    );
    const evidenceFile = JSON.parse(verify.stdout).evidencePath;
    // Tamper with the stored evidence: flip one criterion to false.
    const records = readFileSync(evidenceFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    records[0].verification.criteria[0].passed = false;
    writeFileSync(evidenceFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const report = spawnSync(
      process.execPath,
      [CLI, 'workload', 'report', '--file', evidenceFile, '--receipt-secret', TEST_SECRET, '--json'],
      { encoding: 'utf8' }
    );
    expect(report.status).toBe(1);
    const parsed = JSON.parse(report.stdout);
    expect(parsed.excludedRecords).toHaveLength(1);
    expect(parsed.excludedRecords[0].reasons.join(' ')).toMatch(/receipt proves|recorded/);
  });

  it.skipIf(!hasDist)('reports a missing required flag', () => {
    const res = spawnSync(process.execPath, [CLI, 'workload', 'report'], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--file');
  });
});
