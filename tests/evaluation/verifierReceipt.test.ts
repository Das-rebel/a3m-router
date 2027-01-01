/**
 * Verifier receipts, the locked verifier policy and the trusted coding verifier runner.
 */

import { execFileSync as execFileSyncNode } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CODING_VERIFIER_ID,
  CODING_VERIFIER_VERSION,
  VERIFIER_ENV_ALLOWLIST,
  VERIFIER_ENV_DENY_PATTERNS,
  buildVerifierCommandEnv,
  checkRepositoryState,
  hashVerifierArtifacts,
  runCodingVerifier,
  validateVerificationAgainstReceipt,
  verificationFromReceipt,
} from '../../src/evaluation/codingVerifier';
import {
  VERIFIER_RECEIPT_SCHEMA_VERSION,
  canonicalJson,
  codingCriteriaFromReceipt,
  sha256Hex,
  signVerifierReceipt,
  validateVerifierReceipt,
  verifierReceiptDigest,
  verifyVerifierReceiptSignature,
  type UnsignedVerifierReceipt,
  type VerifierReceipt,
} from '../../src/evaluation/verifierReceipt';
import {
  VERIFIER_POLICY_SCHEMA_VERSION,
  computeVerifierPolicyDigest,
  createVerifierPolicyManifest,
  lockVerifierPolicyManifest,
  validateReceiptAgainstPolicy,
  validateVerifierPolicyManifest,
} from '../../src/evaluation/verifierPolicy';
import { CODING_WORKLOAD_CONTRACT } from '../../src/evaluation/workloadContract';
import {
  TEST_POLICY,
  TEST_POLICY_DIGEST,
  TEST_SECRET,
  createTestGitRepo,
  makeReceipt,
  makeTestPolicy,
  makeVerification,
} from '../helpers/workloadFixtures';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'a3m-verifier-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('canonicalJson', () => {
  it('sorts keys recursively and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson([3, { z: 1, a: 2 }])).toBe('[3,{"a":2,"z":1}]');
  });
});

describe('verifier policy manifest', () => {
  it('creates an unlocked manifest with a digest over its payload', () => {
    const p = createVerifierPolicyManifest({
      policyId: 'demo',
      createdAt: '2026-12-29T00:00:00.000Z',
      verifier: { id: CODING_VERIFIER_ID, version: CODING_VERIFIER_VERSION },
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
    expect(p.schemaVersion).toBe(VERIFIER_POLICY_SCHEMA_VERSION);
    expect(p.locked).toBe(false);
    expect(p.digest).toBe(computeVerifierPolicyDigest(p));
    // an unlocked policy is not usable for verification
    expect(validateVerifierPolicyManifest(p).join(' ')).toContain('must be locked');
  });

  it('locking recomputes the digest and changes it', () => {
    const unlocked = makeTestPolicy({ policyId: 'x' });
    const reLocked = lockVerifierPolicyManifest(
      {
        ...unlocked,
        commands: { ...unlocked.commands, build: ['node', '-e', 'process.exit(7)'] },
      },
      '2026-12-30T00:00:00.000Z'
    );
    expect(reLocked.digest).not.toBe(unlocked.digest);
    expect(validateVerifierPolicyManifest(reLocked)).toEqual([]);
  });

  it('rejects a policy modified after locking', () => {
    const tampered = {
      ...TEST_POLICY,
      commands: { ...TEST_POLICY.commands, test: ['node', '-e', 'process.exit(9)'] },
    };
    expect(validateVerifierPolicyManifest(tampered).join(' ')).toContain('does not match the policy payload');
  });

  it('rejects an incomplete policy', () => {
    const bad = {
      ...TEST_POLICY,
      policyId: '',
      commands: { ...TEST_POLICY.commands, regression: [] },
    };
    const errors = validateVerifierPolicyManifest(bad).join(' ');
    expect(errors).toContain('policyId');
    expect(errors).toContain('commands.regression');
  });

  it('compares a receipt against the locked policy (digest, verifier and exact argv)', () => {
    const receipt = makeReceipt({ taskId: 'task-1' });
    expect(validateReceiptAgainstPolicy(receipt, TEST_POLICY)).toEqual([]);

    const wrongDigest = { ...receipt, policyDigest: 'c'.repeat(64) };
    expect(validateReceiptAgainstPolicy(wrongDigest, TEST_POLICY).join(' ')).toContain('policyDigest');

    const wrongArgv = {
      ...receipt,
      commands: receipt.commands.map((c) =>
        c.kind === 'test' ? { ...c, argv: ['node', '-e', 'process.exit(1)'] } : c
      ),
    };
    expect(validateReceiptAgainstPolicy(wrongArgv, TEST_POLICY).join(' ')).toContain(
      'commands.test (differs from the approved policy command)'
    );
  });
});

describe('receipt signing', () => {
  const base: UnsignedVerifierReceipt = {
    schemaVersion: VERIFIER_RECEIPT_SCHEMA_VERSION,
    receiptId: 'receipt-1',
    taskId: 'task-1',
    trajectoryId: 'trajectory-task-1',
    attemptIds: ['record-1'],
    candidateId: 'acme/coder@1',
    provider: 'acme',
    model: 'coder',
    modelVersion: '1',
    repository: { baseSha: 'a'.repeat(40), resultSha: 'b'.repeat(40) },
    verifier: { id: CODING_VERIFIER_ID, version: CODING_VERIFIER_VERSION },
    policyDigest: TEST_POLICY_DIGEST,
    commands: (['build', 'test', 'acceptance', 'regression'] as const).map((kind) => ({
      kind,
      argv: ['true'],
      command: 'true',
      exitCode: 0,
      durationMs: 1,
    })),
    environment: { node: 'v22.0.0', platform: 'darwin', arch: 'arm64' },
    artifacts: [{ path: 'report.json', sha256: 'c'.repeat(64) }],
    executedAt: '2026-12-29T12:00:00.000Z',
  };

  it('signs and verifies deterministically', () => {
    const signed1 = signVerifierReceipt(base, TEST_SECRET);
    const signed2 = signVerifierReceipt(base, TEST_SECRET);
    expect(signed1.signature).toBe(signed2.signature);
    expect(verifyVerifierReceiptSignature(signed1, TEST_SECRET)).toBe(true);
    expect(verifyVerifierReceiptSignature(signed1, 'other-secret')).toBe(false);
  });

  it('requires a non-empty secret', () => {
    expect(() => signVerifierReceipt(base, '')).toThrow(/secret is required/);
  });

  it('detects modification of any signed field', () => {
    const signed = signVerifierReceipt(base, TEST_SECRET);
    const tampered: VerifierReceipt = {
      ...signed,
      commands: signed.commands.map((c, i) => (i === 1 ? { ...c, exitCode: 1 } : c)),
    };
    expect(verifyVerifierReceiptSignature(tampered, TEST_SECRET)).toBe(false);
    expect(verifierReceiptDigest(signed)).not.toBe(verifierReceiptDigest(tampered));
  });

  it('detects modification of the trajectory or attempt binding', () => {
    const signed = signVerifierReceipt(base, TEST_SECRET);
    const tamperedTrajectory: VerifierReceipt = { ...signed, trajectoryId: 'other-trajectory' };
    const tamperedAttempts: VerifierReceipt = { ...signed, attemptIds: ['record-2'] };
    expect(verifyVerifierReceiptSignature(tamperedTrajectory, TEST_SECRET)).toBe(false);
    expect(verifyVerifierReceiptSignature(tamperedAttempts, TEST_SECRET)).toBe(false);
  });

  it('rejects a receipt signed with a different secret', () => {
    const forged = signVerifierReceipt(base, 'wrong-secret');
    expect(validateVerifierReceipt(forged, { secret: TEST_SECRET }).join(' ')).toContain('signature');
  });
});

describe('validateVerifierReceipt', () => {
  it('accepts a complete, authentic, correctly bound receipt', () => {
    const r = makeReceipt({ taskId: 'task-1' });
    expect(
      validateVerifierReceipt(r, {
        secret: TEST_SECRET,
        expectedTaskId: 'task-1',
        expectedCandidateId: 'acme/coder@1',
        expectedTrajectoryId: 'trajectory:task-1',
        expectedAttemptIds: ['verify:receipt-task-1'],
        expectedPolicyDigest: TEST_POLICY_DIGEST,
        expectedVerifierId: CODING_VERIFIER_ID,
        expectedVerifierVersion: CODING_VERIFIER_VERSION,
      })
    ).toEqual([]);
  });

  it('rejects a receipt missing a required command kind', () => {
    const r = makeReceipt({ taskId: 'task-1' });
    const bad = { ...r, commands: r.commands.filter((c) => c.kind !== 'regression') };
    expect(validateVerifierReceipt(bad, { secret: TEST_SECRET }).join(' ')).toContain(
      "missing required 'regression' command"
    );
  });

  it('rejects duplicate command kinds', () => {
    const r = makeReceipt({ taskId: 'task-1' });
    const bad = { ...r, commands: [...r.commands, r.commands[0]] };
    expect(validateVerifierReceipt(bad, { secret: TEST_SECRET }).join(' ')).toContain(
      "duplicate 'build' command"
    );
  });

  it('rejects malformed SHAs, artifacts, policy digest and timestamps', () => {
    const r = makeReceipt({ taskId: 'task-1' });
    const bad = {
      ...r,
      repository: { baseSha: 'not-a-sha', resultSha: 'b'.repeat(40) },
      artifacts: [{ path: 'report.json', sha256: 'deadbeef' }],
      policyDigest: 'nope',
      executedAt: 'yesterday',
    };
    const errors = validateVerifierReceipt(bad, { secret: TEST_SECRET }).join(' ');
    expect(errors).toContain('repository.baseSha');
    expect(errors).toContain('artifacts[0].sha256');
    expect(errors).toContain('policyDigest');
    expect(errors).toContain('executedAt');
  });

  it('rejects a receipt without trajectoryId or attemptIds', () => {
    const r = makeReceipt({ taskId: 'task-1' });
    const bad = { ...r, trajectoryId: '', attemptIds: [] };
    const errors = validateVerifierReceipt(bad, { secret: TEST_SECRET }).join(' ');
    expect(errors).toContain('trajectoryId');
    expect(errors).toContain('attemptIds');
  });

  it('rejects a receipt bound to a different task, candidate, trajectory or attempts', () => {
    const r = makeReceipt({ taskId: 'task-1' });
    const errors = validateVerifierReceipt(r, {
      secret: TEST_SECRET,
      expectedTaskId: 'task-2',
      expectedCandidateId: 'acme/other@1',
      expectedTrajectoryId: 'trajectory-other',
      expectedAttemptIds: ['record-other'],
      expectedPolicyDigest: 'd'.repeat(64),
    });
    expect(errors).toContain('taskId (does not match the task)');
    expect(errors).toContain('candidateId (does not match the candidate)');
    expect(errors).toContain('trajectoryId (does not match the trajectory)');
    expect(errors).toContain('attemptIds (do not match the trajectory attempts)');
    expect(errors).toContain('policyDigest (does not match the locked policy)');
  });

  it('rejects a receipt bound to a different verifier identity', () => {
    const r = makeReceipt({ taskId: 'task-1', verifierId: 'someone-else' });
    expect(
      validateVerifierReceipt(r, {
        secret: TEST_SECRET,
        expectedVerifierId: CODING_VERIFIER_ID,
      }).join(' ')
    ).toContain('verifier.id (does not match the contract)');
  });
});

describe('codingCriteriaFromReceipt', () => {
  it('maps command exit codes to the coding criteria', () => {
    const r = makeReceipt({
      taskId: 'task-1',
      exitCodes: { build: 0, test: 1, acceptance: 0, regression: 2 },
    });
    const criteria = codingCriteriaFromReceipt(r);
    const byId = Object.fromEntries(criteria.map((c) => [c.criterionId, c.passed]));
    expect(byId).toEqual({
      build_succeeds: true,
      tests_pass: false,
      independent_acceptance: true,
      no_regression: false,
    });
  });
});

describe('verifier command environment', () => {
  it('forwards only allowlisted variables', () => {
    const env = buildVerifierCommandEnv({
      PATH: '/usr/bin',
      HOME: '/home/x',
      RANDOM_OTHER_VAR: 'nope',
      LANG: 'en_US.UTF-8',
    });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/x');
    expect(env.LANG).toBe('en_US.UTF-8');
    expect(env.RANDOM_OTHER_VAR).toBeUndefined();
  });

  it('never forwards the receipt signing secret or provider API keys', () => {
    const env = buildVerifierCommandEnv({
      PATH: '/usr/bin',
      A3M_VERIFIER_RECEIPT_SECRET: 'super-secret',
      OPENAI_API_KEY: 'sk-test',
      ANTHROPIC_API_KEY: 'sk-ant',
      AWS_SECRET_ACCESS_KEY: 'aws',
      HF_TOKEN: 'hf',
      GEMINI_API_KEY: 'gem',
      GITHUB_TOKEN: 'ghp',
      npm_config_cache: '/tmp/cache',
    });
    expect(env.A3M_VERIFIER_RECEIPT_SECRET).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.HF_TOKEN).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
    expect(env.npm_config_cache).toBe('/tmp/cache');
  });

  it('the allowlist itself contains no denied name', () => {
    for (const key of VERIFIER_ENV_ALLOWLIST) {
      expect(VERIFIER_ENV_DENY_PATTERNS.some((re) => re.test(key))).toBe(false);
    }
  });
});

describe('checkRepositoryState', () => {
  it('accepts a clean repo at the result commit with base as ancestor', () => {
    const repo = createTestGitRepo(join(dir, 'repo'));
    const state = checkRepositoryState(repo.dir, repo.baseSha, repo.resultSha);
    expect(state.headSha).toBe(repo.resultSha);
    expect(state.baseSha).toBe(repo.baseSha);
  });

  it('rejects an incorrect resultSha', () => {
    const repo = createTestGitRepo(join(dir, 'repo'));
    expect(() =>
      checkRepositoryState(repo.dir, repo.baseSha, repo.baseSha)
    ).toThrow(/does not match resultSha/);
  });

  it('rejects a baseSha that is not a commit in the repository', () => {
    const repo = createTestGitRepo(join(dir, 'repo'));
    const other = createTestGitRepo(join(dir, 'other'), {
      files: { 'OTHER.md': 'unrelated repository\n' },
      baseMessage: 'unrelated base',
    });
    expect(other.resultSha).not.toBe(repo.resultSha);
    expect(() =>
      checkRepositoryState(repo.dir, other.resultSha, repo.resultSha)
    ).toThrow(/is not a commit in the repository/);
  });

  it('rejects a baseSha from an unrelated branch (not an ancestor)', () => {
    const repo = createTestGitRepo(join(dir, 'repo'));
    // create an unrelated commit on another branch
    const originalBranch = execFileSyncNode('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repo.dir,
      encoding: 'utf8',
    }).trim();
    execFileSyncNode('git', ['checkout', '-q', '--orphan', 'side'], { cwd: repo.dir });
    writeFileSync(join(repo.dir, 'side.txt'), 'side\n');
    execFileSyncNode('git', ['add', '-A'], { cwd: repo.dir });
    execFileSyncNode('git', ['commit', '-q', '-m', 'side'], { cwd: repo.dir });
    const sideSha = execFileSyncNode('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
    execFileSyncNode('git', ['checkout', '-q', originalBranch], { cwd: repo.dir });
    expect(() => checkRepositoryState(repo.dir, sideSha, repo.resultSha)).toThrow(
      /is not an ancestor of resultSha/
    );
  });

  it('rejects a dirty working tree', () => {
    const repo = createTestGitRepo(join(dir, 'repo'));
    writeFileSync(join(repo.dir, 'dirty.txt'), 'uncommitted\n');
    expect(() => checkRepositoryState(repo.dir, repo.baseSha, repo.resultSha)).toThrow(
      /dirty working tree/
    );
  });
});

describe('runCodingVerifier (real command execution under a locked policy)', () => {
  function makePolicy(exitCodes: { build?: number; test?: number; acceptance?: number; regression?: number }) {
    return makeTestPolicy({
      commands: {
        build: ['node', '-e', `process.exit(${exitCodes.build ?? 0})`],
        test: ['node', '-e', `process.exit(${exitCodes.test ?? 0})`],
        acceptance: ['node', '-e', `process.exit(${exitCodes.acceptance ?? 0})`],
        regression: ['node', '-e', `process.exit(${exitCodes.regression ?? 0})`],
      },
    });
  }

  function baseInput(repo: { dir: string; baseSha: string; resultSha: string }, policy: ReturnType<typeof makeTestPolicy>) {
    return {
      taskId: 'task-1',
      trajectoryId: 'trajectory-task-1',
      attemptIds: ['attempt-1', 'attempt-2'],
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      repositoryDir: repo.dir,
      baseSha: repo.baseSha,
      resultSha: repo.resultSha,
      policy,
      receiptSecret: TEST_SECRET,
      now: new Date('2026-12-29T12:00:00.000Z'),
      receiptId: 'receipt-run-1',
    };
  }

  it('runs the policy commands in an isolated worktree and records real exit codes', () => {
    const repo = createTestGitRepo(join(dir, 'repo'));
    const policy = makePolicy({ test: 1 });
    const receipt = runCodingVerifier(baseInput(repo, policy));

    expect(receipt.schemaVersion).toBe(VERIFIER_RECEIPT_SCHEMA_VERSION);
    expect(receipt.trajectoryId).toBe('trajectory-task-1');
    expect(receipt.attemptIds).toEqual(['attempt-1', 'attempt-2']);
    expect(receipt.policyDigest).toBe(policy.digest);
    expect(receipt.verifier).toEqual({ id: CODING_VERIFIER_ID, version: CODING_VERIFIER_VERSION });
    const byKind = Object.fromEntries(receipt.commands.map((c) => [c.kind, c.exitCode]));
    expect(byKind).toEqual({ build: 0, test: 1, acceptance: 0, regression: 0 });
    expect(validateVerifierReceipt(receipt, { secret: TEST_SECRET })).toEqual([]);
    expect(validateReceiptAgainstPolicy(receipt, policy)).toEqual([]);

    // The verification derived from it is a failure, because tests failed.
    const v = verificationFromReceipt(CODING_WORKLOAD_CONTRACT, receipt, {
      receiptSecret: TEST_SECRET,
      taskId: 'task-1',
      candidateId: 'acme/coder@1',
      trajectoryId: 'trajectory-task-1',
      attemptIds: ['attempt-1', 'attempt-2'],
    });
    expect(v.outcome).toBe('failure');
    expect(v.receiptId).toBe('receipt-run-1');
    expect(v.receiptDigest).toBe(verifierReceiptDigest(receipt));
  });

  it('records success only when all four commands exit 0', () => {
    const repo = createTestGitRepo(join(dir, 'repo-ok'));
    const policy = makePolicy({});
    const receipt = runCodingVerifier(baseInput(repo, policy));
    const v = verificationFromReceipt(CODING_WORKLOAD_CONTRACT, receipt, {
      receiptSecret: TEST_SECRET,
      taskId: 'task-1',
      candidateId: 'acme/coder@1',
      trajectoryId: 'trajectory-task-1',
      attemptIds: receipt.attemptIds,
    });
    expect(v.outcome).toBe('success');
  });

  it('does not expose the signing secret or API keys to the commands it runs', () => {
    const repo = createTestGitRepo(join(dir, 'repo-env'));
    const outFile = join(dir, 'env-dump.json');
    const dumpCode = `require('fs').writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env))`;
    const policy = makeTestPolicy({
      commands: {
        build: ['node', '-e', dumpCode],
        test: ['node', '-e', 'process.exit(0)'],
        acceptance: ['node', '-e', 'process.exit(0)'],
        regression: ['node', '-e', 'process.exit(0)'],
      },
    });
    const prevSecret = process.env.A3M_VERIFIER_RECEIPT_SECRET;
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.A3M_VERIFIER_RECEIPT_SECRET = 'the-signing-secret';
    process.env.OPENAI_API_KEY = 'sk-should-not-leak';
    try {
      runCodingVerifier(baseInput(repo, policy));
    } finally {
      if (prevSecret === undefined) delete process.env.A3M_VERIFIER_RECEIPT_SECRET;
      else process.env.A3M_VERIFIER_RECEIPT_SECRET = prevSecret;
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
    const envDump = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(envDump.A3M_VERIFIER_RECEIPT_SECRET).toBeUndefined();
    expect(envDump.OPENAI_API_KEY).toBeUndefined();
    expect(envDump.PATH).toBeTruthy();
  });

  it('binds the artifact digest of the files it actually hashes', () => {
    const repo = createTestGitRepo(join(dir, 'repo-art'), {
      files: { 'test-report.json': '{"passed":3,"failed":0}' },
    });
    const policy = makeTestPolicy({
      requiredArtifacts: [{ path: 'test-report.json', expectedSha256: null }],
    });
    const receipt = runCodingVerifier(baseInput(repo, policy));
    const artifact = receipt.artifacts.find((a) => a.path === 'test-report.json');
    expect(artifact).toBeDefined();
    expect(artifact!.sha256).toBe(sha256Hex('{"passed":3,"failed":0}'));
    expect(hashVerifierArtifacts(repo.dir, ['test-report.json'])[0].sha256).toBe(artifact!.sha256);
  });

  it('rejects a modified acceptance artifact whose digest is pinned in the policy', () => {
    const repo = createTestGitRepo(join(dir, 'repo-art2'), {
      files: { 'acceptance.json': '{"ok":true}' },
    });
    const policy = makeTestPolicy({
      requiredArtifacts: [
        { path: 'acceptance.json', expectedSha256: sha256Hex('{"ok":true}') },
      ],
    });
    expect(() => runCodingVerifier(baseInput(repo, policy))).not.toThrow();

    // Now the artifact content changed after the policy was locked.
    writeFileSync(join(repo.dir, 'acceptance.json'), '{"ok":false}');
    const repo2 = createTestGitRepo(join(dir, 'repo-art3'), {
      files: { 'acceptance.json': '{"ok":false}' },
    });
    expect(() => runCodingVerifier(baseInput(repo2, policy))).toThrow(/artifact digest mismatch/i);
  });

  it('rejects a modified acceptance suite whose digest is pinned in the policy', () => {
    const repo = createTestGitRepo(join(dir, 'repo-suite'), {
      files: { 'suite.test.js': 'original suite' },
    });
    const policy = makeTestPolicy({
      acceptanceSuite: {
        id: 'acceptance/suite',
        path: 'suite.test.js',
        sha256: sha256Hex('original suite'),
      },
    });
    expect(() => runCodingVerifier(baseInput(repo, policy))).not.toThrow();

    const repo2 = createTestGitRepo(join(dir, 'repo-suite2'), {
      files: { 'suite.test.js': 'modified suite' },
    });
    expect(() => runCodingVerifier(baseInput(repo2, policy))).toThrow(/suite digest mismatch/i);
  });

  it('rejects a missing required artifact', () => {
    const repo = createTestGitRepo(join(dir, 'repo-missing-art'));
    const policy = makeTestPolicy({
      requiredArtifacts: [{ path: 'does-not-exist.json', expectedSha256: null }],
    });
    expect(() => runCodingVerifier(baseInput(repo, policy))).toThrow(/artifact not found/i);
  });

  it('runs the commands against the result commit even when the working repo is elsewhere', () => {
    // The policy test command reads CHANGED.txt, which only exists in the result commit.
    // A successful run proves the isolated worktree was checked out at resultSha.
    const repo = createTestGitRepo(join(dir, 'repo-iso'));
    const policy = makeTestPolicy({
      commands: {
        build: ['node', '-e', "if (!require('fs').existsSync('CHANGED.txt')) process.exit(1)"],
        test: ['node', '-e', 'process.exit(0)'],
        acceptance: ['node', '-e', 'process.exit(0)'],
        regression: ['node', '-e', 'process.exit(0)'],
      },
    });
    const receipt = runCodingVerifier(baseInput(repo, policy));
    expect(receipt.commands.find((c) => c.kind === 'build')!.exitCode).toBe(0);
  });

  it('records a non-zero exit code instead of throwing when a command is missing', () => {
    const repo = createTestGitRepo(join(dir, 'repo-enoent'));
    const policy = makeTestPolicy({
      commands: {
        build: ['definitely-not-a-real-binary-xyz', 'arg'],
        test: ['node', '-e', 'process.exit(0)'],
        acceptance: ['node', '-e', 'process.exit(0)'],
        regression: ['node', '-e', 'process.exit(0)'],
      },
    });
    const receipt = runCodingVerifier(baseInput(repo, policy));
    const build = receipt.commands.find((c) => c.kind === 'build')!;
    expect(build.exitCode).not.toBe(0);
    expect(receipt.commands.find((c) => c.kind === 'test')!.exitCode).toBe(0);
  });

  it('refuses an unlocked policy', () => {
    const repo = createTestGitRepo(join(dir, 'repo-unlocked'));
    const unlocked = { ...makeTestPolicy(), locked: false, lockedAt: null };
    expect(() => runCodingVerifier(baseInput(repo, unlocked))).toThrow(/must be locked/);
  });

  it('refuses an invalid receipt secret', () => {
    const repo = createTestGitRepo(join(dir, 'repo-nosecret'));
    const input = baseInput(repo, makeTestPolicy());
    expect(() => runCodingVerifier({ ...input, receiptSecret: '' })).toThrow(/secret is required/);
  });

  it('enforces environment constraints from the policy', () => {
    const repo = createTestGitRepo(join(dir, 'repo-envconstraint'));
    const policy = makeTestPolicy({ environment: { platform: 'not-this-platform' } });
    expect(() => runCodingVerifier(baseInput(repo, policy))).toThrow(/platform/);
  });

  it('rejects a dirty repository before running anything', () => {
    const repo = createTestGitRepo(join(dir, 'repo-dirty'));
    writeFileSync(join(repo.dir, 'dirty.txt'), 'dirty\n');
    expect(() => runCodingVerifier(baseInput(repo, makeTestPolicy()))).toThrow(
      /dirty working tree/
    );
  });

  it('rejects an empty attemptIds list', () => {
    const repo = createTestGitRepo(join(dir, 'repo-attempts'));
    const input = { ...baseInput(repo, makeTestPolicy()), attemptIds: [] };
    expect(() => runCodingVerifier(input)).toThrow(/attemptIds must be a non-empty array/);
  });
});

describe('verification <-> receipt binding', () => {
  it('detects a verification whose criteria were changed after the receipt was signed', () => {
    const receipt = makeReceipt({ taskId: 'task-1' });
    const verification = makeVerification(receipt);
    expect(
      validateVerificationAgainstReceipt(CODING_WORKLOAD_CONTRACT, verification, receipt, {
        receiptSecret: TEST_SECRET,
        taskId: 'task-1',
        candidateId: 'acme/coder@1',
        trajectoryId: receipt.trajectoryId,
        attemptIds: receipt.attemptIds,
      })
    ).toEqual([]);

    const tampered = {
      ...verification,
      criteria: verification.criteria.map((c) =>
        c.criterionId === 'tests_pass' ? { ...c, passed: false } : c
      ),
    };
    const errors = validateVerificationAgainstReceipt(
      CODING_WORKLOAD_CONTRACT,
      tampered,
      receipt,
      {
        receiptSecret: TEST_SECRET,
        taskId: 'task-1',
        candidateId: 'acme/coder@1',
        trajectoryId: receipt.trajectoryId,
        attemptIds: receipt.attemptIds,
      }
    );
    expect(errors.join(' ')).toContain('tests_pass');
  });

  it('rejects a verification built from a forged receipt', () => {
    const receipt = makeReceipt({ taskId: 'task-1', secret: 'forged' });
    expect(() =>
      verificationFromReceipt(CODING_WORKLOAD_CONTRACT, receipt, {
        receiptSecret: TEST_SECRET,
        taskId: 'task-1',
        candidateId: 'acme/coder@1',
      })
    ).toThrow(/Invalid verifier receipt/);
  });

  it('rejects a verification for a receipt signed for a different trajectory', () => {
    const receipt = makeReceipt({ taskId: 'task-1', trajectoryId: 'other-trajectory' });
    expect(() =>
      verificationFromReceipt(CODING_WORKLOAD_CONTRACT, receipt, {
        receiptSecret: TEST_SECRET,
        taskId: 'task-1',
        candidateId: 'acme/coder@1',
        trajectoryId: 'trajectory:task-1',
      })
    ).toThrow(/trajectoryId \(does not match the trajectory\)/);
  });
});
