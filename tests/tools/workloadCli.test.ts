/**
 * Tests for the workload CLI: audit, import, verify, policy lock/validate, report.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createVerifierPolicyManifest,
  lockVerifierPolicyManifest,
  type VerifierPolicyManifest,
} from '../../src/evaluation/verifierPolicy';
import { CODING_WORKLOAD_CONTRACT } from '../../src/evaluation/workloadContract';
import {
  createWorkloadReportPreregistration,
  type WorkloadReportPreregistration,
} from '../../src/benchmark/workloadReport';
import {
  TEST_SECRET,
  createTestGitRepo,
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

function validRecord(id: string, taskId: string, outcome: 'success' | 'unverified') {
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

function writePolicy(file: string, overrides: Partial<Parameters<typeof makePolicy>[0]> = {}): VerifierPolicyManifest {
  const policy = makePolicy(overrides);
  writeFileSync(file, JSON.stringify(policy, null, 2), 'utf8');
  return policy;
}

function makePolicy(
  overrides: Partial<Omit<VerifierPolicyManifest, 'schemaVersion' | 'locked' | 'lockedAt' | 'digest'>> = {}
): VerifierPolicyManifest {
  return lockVerifierPolicyManifest(
    createVerifierPolicyManifest({
      policyId: 'test/cli-policy',
      createdAt: '2026-12-29T12:00:00.000Z',
      verifier: {
        id: CODING_WORKLOAD_CONTRACT.verifier.id,
        version: CODING_WORKLOAD_CONTRACT.verifier.version,
      },
      commands: {
        build: [process.execPath, '-e', 'process.exit(0)'],
        test: [process.execPath, '-e', 'process.exit(0)'],
        acceptance: [process.execPath, '-e', 'process.exit(0)'],
        regression: [process.execPath, '-e', 'process.exit(0)'],
      },
      acceptanceSuite: null,
      regressionSuite: null,
      requiredArtifacts: [],
      environment: {},
      dependencyLinks: [],
      isolation: { profile: 'trusted_local' as const },
      ...overrides,
    }),
    '2026-12-29T12:00:00.000Z'
  );
}

const withSecret = (extra: Record<string, string> = {}) => ({
  ...process.env,
  A3M_VERIFIER_RECEIPT_SECRET: TEST_SECRET,
  ...extra,
});

const withoutSecret = (() => {
  const env = { ...process.env };
  delete env.A3M_VERIFIER_RECEIPT_SECRET;
  return env;
})();

describe('a3m-router workload CLI: audit and import', () => {
  it.skipIf(!hasDist)('audits a valid receipt-backed evidence file', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success'), validRecord('r2', 't2', 'unverified')]);
    const res = spawnSync(process.execPath, [CLI, 'workload', 'audit', '--file', file, '--json'], {
      encoding: 'utf8',
      env: withSecret(),
    });
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.ok).toBe(true);
    expect(out.records).toBe(2);
    expect(out.outcomes.success).toBe(1);
    expect(out.outcomes.unverified).toBe(1);
    expect(out.versionProvenance.exact_version).toBe(2);
    expect(out.issues).toEqual([]);
  });

  it.skipIf(!hasDist)('rejects a verified record when no receipt secret is supplied', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success')]);
    const res = spawnSync(process.execPath, [CLI, 'workload', 'audit', '--file', file, '--json'], {
      encoding: 'utf8',
      env: withoutSecret,
    });
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout);
    expect(out.ok).toBe(false);
    expect(out.issues.join(' ')).toContain('cannot be authenticated without a receipt secret');
  });

  it.skipIf(!hasDist)('rejects a verified record when the receipt secret is wrong', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success')]);
    const res = spawnSync(process.execPath, [CLI, 'workload', 'audit', '--file', file, '--json'], {
      encoding: 'utf8',
      env: withSecret({ A3M_VERIFIER_RECEIPT_SECRET: 'wrong-secret' }),
    });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout).issues.join(' ')).toContain('signature');
  });

  it.skipIf(!hasDist)('fails the audit when a recorded outcome its criteria do not prove', () => {
    const file = join(dir, 'tampered.jsonl');
    const rec = validRecord('r1', 't1', 'success');
    rec.verification.criteria[0].passed = false;
    writeJsonl(file, [rec]);
    const res = spawnSync(process.execPath, [CLI, 'workload', 'audit', '--file', file, '--json'], {
      encoding: 'utf8',
      env: withSecret(),
    });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout).issues.join(' ')).toContain('criteria give');
  });

  it.skipIf(!hasDist)('rejects raw content fields in an evidence file', () => {
    const file = join(dir, 'raw.jsonl');
    writeJsonl(file, [{ ...validRecord('r1', 't1', 'success'), prompt: 'secret prompt' }]);
    const res = spawnSync(process.execPath, [CLI, 'workload', 'audit', '--file', file, '--json'], {
      encoding: 'utf8',
      env: withSecret(),
    });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout).issues.join(' ')).toContain('raw content fields');
  });

  it.skipIf(!hasDist)('reports malformed JSON lines instead of skipping them', () => {
    const file = join(dir, 'bad.jsonl');
    writeFileSync(file, '{"schemaVersion":"workload-evidence-v1"\n', 'utf8');
    const res = spawnSync(process.execPath, [CLI, 'workload', 'audit', '--file', file, '--json'], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout).issues.join(' ')).toContain('invalid JSON');
  });

  it.skipIf(!hasDist)('imports valid evidence into the memory directory', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success'), validRecord('r2', 't2', 'unverified')]);
    const memoryDir = join(dir, 'memory');
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'import', '--file', file, '--dir', memoryDir, '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.imported).toBe(2);
    expect(out.rejected).toEqual([]);
    const lines = readFileSync(join(memoryDir, 'workload-evidence.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).recordId).toBe('r1');
  });

  it.skipIf(!hasDist)('rejects a verified record on import without a receipt secret', () => {
    const file = join(dir, 'evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success')]);
    const memoryDir = join(dir, 'memory');
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'import', '--file', file, '--dir', memoryDir, '--json'],
      { encoding: 'utf8', env: withoutSecret }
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
});

describe('a3m-router workload policy', () => {
  it.skipIf(!hasDist)('locks a policy file and validates it', () => {
    const file = join(dir, 'policy.json');
    writeFileSync(
      file,
      JSON.stringify({
        policyId: 'test/lockable',
        createdAt: '2026-12-29T00:00:00.000Z',
        verifier: {
          id: CODING_WORKLOAD_CONTRACT.verifier.id,
          version: CODING_WORKLOAD_CONTRACT.verifier.version,
        },
        commands: {
          build: ['node', '-e', 'process.exit(0)'],
          test: ['node', '-e', 'process.exit(0)'],
          acceptance: ['node', '-e', 'process.exit(0)'],
          regression: ['node', '-e', 'process.exit(0)'],
        },
      }),
      'utf8'
    );

    const before = spawnSync(
      process.execPath,
      [CLI, 'workload', 'policy', 'validate', '--file', file, '--json'],
      { encoding: 'utf8' }
    );
    expect(before.status).toBe(1); // not locked yet

    // The trust profile must be declared explicitly (ADR-014): locking
    // without one is refused.
    const noProfile = spawnSync(
      process.execPath,
      [
        CLI,
        'workload',
        'policy',
        'lock',
        '--file',
        file,
        '--locked-at',
        '2026-12-29T00:00:00.000Z',
        '--json',
      ],
      { encoding: 'utf8' }
    );
    expect(noProfile.status).toBe(1);
    expect(noProfile.stderr).toContain('trust profile');

    const lock = spawnSync(
      process.execPath,
      [
        CLI,
        'workload',
        'policy',
        'lock',
        '--file',
        file,
        '--locked-at',
        '2026-12-29T00:00:00.000Z',
        '--trust-profile',
        'trusted_local',
        '--json',
      ],
      { encoding: 'utf8' }
    );
    expect(lock.status, lock.stderr).toBe(0);
    const locked = JSON.parse(lock.stdout);
    expect(locked.locked).toBe(true);
    expect(locked.digest).toMatch(/^[0-9a-f]{64}$/);

    const after = spawnSync(
      process.execPath,
      [CLI, 'workload', 'policy', 'validate', '--file', file, '--json'],
      { encoding: 'utf8' }
    );
    expect(after.status, after.stderr).toBe(0);
    expect(JSON.parse(after.stdout).ok).toBe(true);

    // Modifying a locked policy invalidates its digest.
    const modified = JSON.parse(readFileSync(file, 'utf8'));
    modified.commands.test = ['node', '-e', 'process.exit(1)'];
    writeFileSync(file, JSON.stringify(modified), 'utf8');
    const tampered = spawnSync(
      process.execPath,
      [CLI, 'workload', 'policy', 'validate', '--file', file, '--json'],
      { encoding: 'utf8' }
    );
    expect(tampered.status).toBe(1);
    expect(JSON.parse(tampered.stdout).errors.join(' ')).toContain(
      'does not match the policy payload'
    );
  });
});

describe('a3m-router workload verify', () => {
  function verifyArgs(
    repo: string,
    policyFile: string,
    outDir: string,
    overrides: Record<string, string> = {}
  ): string[] {
    const defaults: Record<string, string> = {
      '--policy': policyFile,
      '--task-id': 'verify-task-1',
      '--provider': 'acme',
      '--model': 'coder',
      '--model-version': '1',
      '--repo': repo,
      '--base-sha': 'a'.repeat(40),
      '--result-sha': 'b'.repeat(40),
      '--trajectory-id': 'traj-1',
      '--receipt-id': 'receipt-cli-1',
      '--out-dir': outDir,
    };
    const merged = { ...defaults, ...overrides };
    const args = ['workload', 'verify'];
    for (const [k, v] of Object.entries(merged)) {
      if (v !== '') args.push(k, v);
    }
    return args;
  }

  it.skipIf(!hasDist)('runs the policy commands in an isolated worktree and writes a signed receipt + auditable record', () => {
    const repo = createTestGitRepo(join(dir, 'repo'));
    const policyFile = join(dir, 'policy.json');
    writePolicy(policyFile);
    const outDir = join(dir, 'pilot');

    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(repo.dir, policyFile, outDir, { '--base-sha': repo.baseSha, '--result-sha': repo.resultSha }), '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status, res.stderr).toBe(0);
    const summary = JSON.parse(res.stdout);
    expect(summary.taskOutcome).toBe('success');
    expect(summary.receiptId).toBe('receipt-cli-1');
    expect(summary.trajectoryId).toBe('traj-1');
    expect(summary.attemptIds).toEqual(['verify:receipt-cli-1']);
    expect(summary.repository).toEqual({ baseSha: repo.baseSha, resultSha: repo.resultSha });
    expect(summary.policyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(summary.commands.map((c: { exitCode: number }) => c.exitCode)).toEqual([0, 0, 0, 0]);
    expect(summary.costUsd).toBeNull();
    expect(summary.agentStartedAt).toBeNull();
    expect(existsSync(summary.receiptPath)).toBe(true);
    expect(existsSync(summary.evidencePath)).toBe(true);

    // The stored record has a verifiable receipt and works with the audit command.
    const audit = spawnSync(
      process.execPath,
      [CLI, 'workload', 'audit', '--file', summary.evidencePath, '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(audit.status, audit.stderr).toBe(0);
    const auditOut = JSON.parse(audit.stdout);
    expect(auditOut.ok).toBe(true);
    expect(auditOut.outcomes.success).toBe(1);
  });

  it.skipIf(!hasDist)('records a failure outcome when a policy command exits non-zero', () => {
    const repo = createTestGitRepo(join(dir, 'repo-fail'));
    const policyFile = join(dir, 'policy-fail.json');
    writePolicy(policyFile, {
      commands: {
        build: [process.execPath, '-e', 'process.exit(0)'],
        test: [process.execPath, '-e', 'process.exit(1)'],
        acceptance: [process.execPath, '-e', 'process.exit(0)'],
        regression: [process.execPath, '-e', 'process.exit(0)'],
      },
    });
    const outDir = join(dir, 'pilot-fail');
    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(repo.dir, policyFile, outDir, { '--base-sha': repo.baseSha, '--result-sha': repo.resultSha }), '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status, res.stderr).toBe(0);
    const summary = JSON.parse(res.stdout);
    expect(summary.taskOutcome).toBe('failure');
    expect(summary.commands.find((c: { kind: string }) => c.kind === 'test').exitCode).toBe(1);
  });

  it.skipIf(!hasDist)('ignores arbitrary command flags not in the locked policy', () => {
    const repo = createTestGitRepo(join(dir, 'repo-argv'));
    const policyFile = join(dir, 'policy-argv.json');
    const marker = join(dir, 'should-not-exist.txt');
    writePolicy(policyFile);
    const outDir = join(dir, 'pilot-argv');
    const res = spawnSync(
      process.execPath,
      [
        CLI,
        ...verifyArgs(repo.dir, policyFile, outDir, {
          '--base-sha': repo.baseSha,
          '--result-sha': repo.resultSha,
        }),
        '--build',
        `${process.execPath} -e "require('fs').writeFileSync('${marker}', 'ran')"`,
        '--json',
      ],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status, res.stderr).toBe(0);
    // The policy command ran; the arbitrary --build command never did.
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(!hasDist)('reports missing required options', () => {
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'verify', '--task-id', 'x'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('--policy');
    expect(res.stderr).toContain('--repo');
  });

  it.skipIf(!hasDist)('requires the receipt secret in the environment (not a CLI flag)', () => {
    const repo = createTestGitRepo(join(dir, 'repo-secret'));
    const policyFile = join(dir, 'policy-secret.json');
    writePolicy(policyFile);
    const outDir = join(dir, 'pilot-secret');
    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(repo.dir, policyFile, outDir, { '--base-sha': repo.baseSha, '--result-sha': repo.resultSha }), '--json'],
      { encoding: 'utf8', env: withoutSecret }
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('A3M_VERIFIER_RECEIPT_SECRET');
  });

  it.skipIf(!hasDist)('rejects a malformed base SHA instead of signing it', () => {
    const repo = createTestGitRepo(join(dir, 'repo-badsha'));
    const policyFile = join(dir, 'policy-badsha.json');
    writePolicy(policyFile);
    const outDir = join(dir, 'pilot-badsha');
    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(repo.dir, policyFile, outDir, { '--base-sha': 'not-a-sha', '--result-sha': repo.resultSha }), '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('baseSha');
  });

  it.skipIf(!hasDist)('rejects a dirty repository', () => {
    const repo = createTestGitRepo(join(dir, 'repo-dirty'));
    const policyFile = join(dir, 'policy-dirty.json');
    writePolicy(policyFile);
    writeFileSync(join(repo.dir, 'dirty.txt'), 'dirty\n');
    const outDir = join(dir, 'pilot-dirty');
    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(repo.dir, policyFile, outDir, { '--base-sha': repo.baseSha, '--result-sha': repo.resultSha }), '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('dirty working tree');
  });

  it.skipIf(!hasDist)('rejects a policy that is not locked', () => {
    const repo = createTestGitRepo(join(dir, 'repo-unlocked'));
    const policy = createVerifierPolicyManifest({
      policyId: 'test/unlocked',
      createdAt: '2026-12-29T00:00:00.000Z',
      verifier: {
        id: CODING_WORKLOAD_CONTRACT.verifier.id,
        version: CODING_WORKLOAD_CONTRACT.verifier.version,
      },
      commands: {
        build: ['node', '-e', 'process.exit(0)'],
        test: ['node', '-e', 'process.exit(0)'],
        acceptance: ['node', '-e', 'process.exit(0)'],
        regression: ['node', '-e', 'process.exit(0)'],
      },
      acceptanceSuite: null,
      regressionSuite: null,
      requiredArtifacts: [],
      environment: {},
      dependencyLinks: [],
      isolation: { profile: 'trusted_local' },
    });
    const policyFile = join(dir, 'policy-unlocked.json');
    writeFileSync(policyFile, JSON.stringify(policy), 'utf8');
    const outDir = join(dir, 'pilot-unlocked');
    const res = spawnSync(
      process.execPath,
      [CLI, ...verifyArgs(repo.dir, policyFile, outDir, { '--base-sha': repo.baseSha, '--result-sha': repo.resultSha }), '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('must be locked');
  });
});

describe('a3m-router workload report', () => {
  function verifyOnce(repo: { dir: string; baseSha: string; resultSha: string }, policyFile: string, outDir: string, taskId: string, model: string) {
    return spawnSync(
      process.execPath,
      [
        CLI,
        'workload',
        'verify',
        '--policy',
        policyFile,
        '--task-id',
        taskId,
        '--provider',
        'acme',
        '--model',
        model,
        '--model-version',
        '1',
        '--repo',
        repo.dir,
        '--base-sha',
        repo.baseSha,
        '--result-sha',
        repo.resultSha,
        '--trajectory-id',
        `traj:${taskId}:${model}`,
        '--receipt-id',
        `receipt:${taskId}:${model}`,
        '--out-dir',
        outDir,
        '--json',
      ],
      { encoding: 'utf8', env: withSecret() }
    );
  }

  it.skipIf(!hasDist)('emits a JSON audit report with trajectory accounting', () => {
    const repo = createTestGitRepo(join(dir, 'repo-report'));
    const policyFile = join(dir, 'policy-report.json');
    writePolicy(policyFile);
    const outDir = join(dir, 'pilot-report');
    const v = verifyOnce(repo, policyFile, outDir, 'report-task', 'coder');
    expect(v.status, v.stderr).toBe(0);
    const evidenceFile = JSON.parse(v.stdout).evidencePath;

    const prereg: WorkloadReportPreregistration = createWorkloadReportPreregistration({
      incumbentCandidateId: 'acme/coder@1',
      primaryChallengerCandidateId: 'acme/other@1',
      minSharedTasks: 1,
      minLiftLowerBound: 0,
      maxCostRatio: 1.25,
      registeredAt: '2026-12-30T00:00:00.000Z',
    });
    const preregFile = join(dir, 'prereg.json');
    writeFileSync(preregFile, JSON.stringify(prereg), 'utf8');

    const report = spawnSync(
      process.execPath,
      [CLI, 'workload', 'report', '--file', evidenceFile, '--preregistration', preregFile, '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(report.status, report.stderr).toBe(0);
    const parsed = JSON.parse(report.stdout);
    expect(parsed.schemaVersion).toBe('workload-report-v1');
    expect(parsed.audit.ok).toBe(true);
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0].completedBy).toEqual(['acme/coder@1']);
    expect(parsed.trajectories).toHaveLength(1);
    expect(parsed.trajectories[0].attempts).toHaveLength(1);
    expect(parsed.byCandidate[0].verifiedSuccesses).toBe(1);
    // cost unavailable -> null, never 0
    expect(parsed.byCandidate[0].costPerVerifiedSuccessUsd).toBeNull();
    // only one candidate has evidence, so the pre-registered challenger cannot be compared
    expect(parsed.recommendation.action).toBe('insufficient_evidence');
  });

  it.skipIf(!hasDist)('prints a markdown report by default', () => {
    const repo = createTestGitRepo(join(dir, 'repo-md'));
    const policyFile = join(dir, 'policy-md.json');
    writePolicy(policyFile);
    const outDir = join(dir, 'pilot-md');
    const v = verifyOnce(repo, policyFile, outDir, 'report-task-md', 'coder');
    const evidenceFile = JSON.parse(v.stdout).evidencePath;
    const report = spawnSync(
      process.execPath,
      [CLI, 'workload', 'report', '--file', evidenceFile],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(report.status, report.stderr).toBe(0);
    expect(report.stdout).toContain('# AI Coding Model Audit');
    expect(report.stdout).toContain('Which model completed each task?');
    expect(report.stdout).toContain('## Recommendation');
  });

  it.skipIf(!hasDist)('fails when a record was tampered with', () => {
    const repo = createTestGitRepo(join(dir, 'repo-bad'));
    const policyFile = join(dir, 'policy-bad.json');
    writePolicy(policyFile);
    const outDir = join(dir, 'pilot-bad');
    const v = verifyOnce(repo, policyFile, outDir, 'report-task-bad', 'coder');
    const evidenceFile = JSON.parse(v.stdout).evidencePath;
    const records = readFileSync(evidenceFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    records[0].verification.criteria[0].passed = false;
    writeFileSync(evidenceFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const report = spawnSync(
      process.execPath,
      [CLI, 'workload', 'report', '--file', evidenceFile, '--json'],
      { encoding: 'utf8', env: withSecret() }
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

describe('a3m-router workload policy-tournament CLI', () => {
  it.skipIf(!hasDist)('replays evidence and emits the tournament result', () => {
    const file = join(dir, 'pt-evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success'), validRecord('r2', 't2', 'success'), validRecord('r3', 't3', 'unverified')]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'policy-tournament', '--file', file, '--json'],
      { encoding: 'utf8', env: withSecret() }
    );
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.schemaVersion).toBe('workload-policy-tournament-v1');
    expect(parsed.ok).toBe(true);
    expect(parsed.issues).toEqual([]);
    expect(Array.isArray(parsed.result.byPolicy)).toBe(true);
    // unverified record excluded by design
    expect(parsed.result.exclusions.length).toBeGreaterThan(0);
  });

  it.skipIf(!hasDist)('requires the receipt secret', () => {
    const file = join(dir, 'pt-evidence.jsonl');
    writeJsonl(file, [validRecord('r1', 't1', 'success')]);
    const res = spawnSync(
      process.execPath,
      [CLI, 'workload', 'policy-tournament', '--file', file, '--json'],
      { encoding: 'utf8', env: withoutSecret }
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('A3M_VERIFIER_RECEIPT_SECRET');
  });

  it.skipIf(!hasDist)('requires --file', () => {
    const res = spawnSync(process.execPath, [CLI, 'workload', 'policy-tournament', '--json'], { encoding: 'utf8', env: withSecret() });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('--file');
  });
});
