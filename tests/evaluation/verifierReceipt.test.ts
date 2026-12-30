/**
 * Verifier receipts and the trusted coding verifier runner.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CODING_VERIFIER_ID,
  CODING_VERIFIER_VERSION,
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
import { CODING_WORKLOAD_CONTRACT } from '../../src/evaluation/workloadContract';
import {
  TEST_SECRET,
  makeReceipt,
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

describe('receipt signing', () => {
  const base: UnsignedVerifierReceipt = {
    schemaVersion: VERIFIER_RECEIPT_SCHEMA_VERSION,
    receiptId: 'receipt-1',
    taskId: 'task-1',
    candidateId: 'acme/coder@1',
    provider: 'acme',
    model: 'coder',
    modelVersion: '1',
    repository: { baseSha: 'a'.repeat(40), resultSha: 'b'.repeat(40) },
    verifier: { id: CODING_VERIFIER_ID, version: CODING_VERIFIER_VERSION },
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
    const modified: VerifierReceipt = {
      ...signed,
      commands: signed.commands.map((c, i) => (i === 1 ? { ...c, exitCode: 0 } : c)),
    };
    expect(verifyVerifierReceiptSignature(modified, TEST_SECRET)).toBe(true); // not changed yet
    const tampered: VerifierReceipt = {
      ...signed,
      commands: signed.commands.map((c, i) => (i === 1 ? { ...c, exitCode: 1 } : c)),
    };
    expect(verifyVerifierReceiptSignature(tampered, TEST_SECRET)).toBe(false);
    expect(verifierReceiptDigest(signed)).not.toBe(verifierReceiptDigest(tampered));
  });

  it('rejects a receipt signed with a different secret', () => {
    const forged = signVerifierReceipt(base, 'wrong-secret');
    expect(validateVerifierReceipt(forged, { secret: TEST_SECRET }).join(' ')).toContain(
      'signature'
    );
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

  it('rejects malformed SHAs, artifacts and timestamps', () => {
    const r = makeReceipt({ taskId: 'task-1' });
    const bad = {
      ...r,
      repository: { baseSha: 'not-a-sha', resultSha: 'b'.repeat(40) },
      artifacts: [{ path: 'report.json', sha256: 'deadbeef' }],
      executedAt: 'yesterday',
    };
    const errors = validateVerifierReceipt(bad, { secret: TEST_SECRET }).join(' ');
    expect(errors).toContain('repository.baseSha');
    expect(errors).toContain('artifacts[0].sha256');
    expect(errors).toContain('executedAt');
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

  it('rejects a receipt bound to a different task or candidate', () => {
    const r = makeReceipt({ taskId: 'task-1' });
    const errors = validateVerifierReceipt(r, {
      secret: TEST_SECRET,
      expectedTaskId: 'task-2',
      expectedCandidateId: 'acme/other@1',
    });
    expect(errors).toContain('taskId (does not match the task)');
    expect(errors).toContain('candidateId (does not match the candidate)');
  });
});

describe('codingCriteriaFromReceipt', () => {
  it('maps command exit codes to the coding criteria', () => {
    const r = makeReceipt({ taskId: 'task-1', exitCodes: { build: 0, test: 1, acceptance: 0, regression: 2 } });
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

describe('runCodingVerifier (real command execution)', () => {
  it('runs the declared commands and records their real exit codes', () => {
    const work = join(dir, 'repo');
    mkdirSync(work, { recursive: true });
    const receipt = runCodingVerifier({
      taskId: 'task-1',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      repositoryDir: work,
      baseSha: 'a'.repeat(40),
      resultSha: 'b'.repeat(40),
      receiptSecret: TEST_SECRET,
      now: new Date('2026-12-29T12:00:00.000Z'),
      receiptId: 'receipt-run-1',
      commands: {
        build: [process.execPath, '-e', 'process.exit(0)'],
        test: [process.execPath, '-e', 'process.exit(1)'],
        acceptance: [process.execPath, '-e', 'process.exit(0)'],
        regression: [process.execPath, '-e', 'process.exit(0)'],
      },
    });
    expect(receipt.schemaVersion).toBe(VERIFIER_RECEIPT_SCHEMA_VERSION);
    expect(receipt.verifier).toEqual({
      id: CODING_VERIFIER_ID,
      version: CODING_VERIFIER_VERSION,
    });
    const byKind = Object.fromEntries(receipt.commands.map((c) => [c.kind, c.exitCode]));
    expect(byKind).toEqual({ build: 0, test: 1, acceptance: 0, regression: 0 });
    expect(validateVerifierReceipt(receipt, { secret: TEST_SECRET })).toEqual([]);
    // The verification derived from it must be a failure, because tests failed.
    const v = verificationFromReceipt(CODING_WORKLOAD_CONTRACT, receipt, {
      receiptSecret: TEST_SECRET,
      taskId: 'task-1',
      candidateId: 'acme/coder@1',
    });
    expect(v.outcome).toBe('failure');
    expect(v.receiptId).toBe('receipt-run-1');
    expect(v.receiptDigest).toBe(verifierReceiptDigest(receipt));
  });

  it('records success only when all four commands exit 0', () => {
    const work = join(dir, 'repo-ok');
    mkdirSync(work, { recursive: true });
    const receipt = runCodingVerifier({
      taskId: 'task-2',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      repositoryDir: work,
      baseSha: 'a'.repeat(40),
      resultSha: 'b'.repeat(40),
      receiptSecret: TEST_SECRET,
      now: new Date('2026-12-29T12:00:00.000Z'),
      commands: {
        build: [process.execPath, '-e', 'process.exit(0)'],
        test: [process.execPath, '-e', 'process.exit(0)'],
        acceptance: [process.execPath, '-e', 'process.exit(0)'],
        regression: [process.execPath, '-e', 'process.exit(0)'],
      },
    });
    const v = verificationFromReceipt(CODING_WORKLOAD_CONTRACT, receipt, {
      receiptSecret: TEST_SECRET,
      taskId: 'task-2',
      candidateId: 'acme/coder@1',
    });
    expect(v.outcome).toBe('success');
  });

  it('binds artifact digests of the files it actually hashes', () => {
    const work = join(dir, 'repo-art');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'test-report.json'), '{"passed":3,"failed":0}', 'utf8');
    const receipt = runCodingVerifier({
      taskId: 'task-3',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      repositoryDir: work,
      baseSha: 'a'.repeat(40),
      resultSha: 'b'.repeat(40),
      receiptSecret: TEST_SECRET,
      artifactPaths: ['test-report.json'],
      now: new Date('2026-12-29T12:00:00.000Z'),
      commands: {
        build: [process.execPath, '-e', 'process.exit(0)'],
        test: [process.execPath, '-e', 'process.exit(0)'],
        acceptance: [process.execPath, '-e', 'process.exit(0)'],
        regression: [process.execPath, '-e', 'process.exit(0)'],
      },
    });
    expect(receipt.artifacts).toHaveLength(1);
    expect(receipt.artifacts[0].path).toBe('test-report.json');
    expect(receipt.artifacts[0].sha256).toBe(sha256Hex('{"passed":3,"failed":0}'));
    // Changing the artifact content changes the expected digest.
    expect(hashVerifierArtifacts(work, ['test-report.json'])[0].sha256).toBe(
      receipt.artifacts[0].sha256
    );
    writeFileSync(join(work, 'test-report.json'), '{"passed":0,"failed":3}', 'utf8');
    expect(hashVerifierArtifacts(work, ['test-report.json'])[0].sha256).not.toBe(
      receipt.artifacts[0].sha256
    );
  });

  it('rejects a missing artifact path', () => {
    const work = join(dir, 'repo-missing');
    mkdirSync(work, { recursive: true });
    expect(() => hashVerifierArtifacts(work, ['nope.json'])).toThrow(/not found/);
  });

  it('records a non-zero exit code instead of throwing when a command is missing', () => {
    const work = join(dir, 'repo-enoent');
    mkdirSync(work, { recursive: true });
    const receipt = runCodingVerifier({
      taskId: 'task-4',
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      repositoryDir: work,
      baseSha: 'a'.repeat(40),
      resultSha: 'b'.repeat(40),
      receiptSecret: TEST_SECRET,
      now: new Date('2026-12-29T12:00:00.000Z'),
      commands: {
        build: ['definitely-not-a-real-binary-xyz', 'arg'],
        test: [process.execPath, '-e', 'process.exit(0)'],
        acceptance: [process.execPath, '-e', 'process.exit(0)'],
        regression: [process.execPath, '-e', 'process.exit(0)'],
      },
    });
    const build = receipt.commands.find((c) => c.kind === 'build')!;
    expect(build.exitCode).not.toBe(0);
    expect(receipt.commands.find((c) => c.kind === 'test')!.exitCode).toBe(0);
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
      { receiptSecret: TEST_SECRET, taskId: 'task-1', candidateId: 'acme/coder@1' }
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
});
