/**
 * Trusted coding verifier runner (A3M verified coding workload pilot).
 *
 * This is the ONLY sanctioned path from real work to a verified task outcome:
 * it actually executes the declared build, test, acceptance and regression
 * commands in the repository, records their exit statuses, hashes the named
 * test artifacts and signs a receipt. A receipt that was not signed by this
 * runner with the verifier secret is rejected downstream.
 *
 * Security note: commands are executed from an argv array with a shell
 * (`spawnSync(argv[0], argv.slice(1))`), never as a shell string, so there is
 * no shell-injection surface.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  VERIFIER_COMMAND_KINDS,
  VERIFIER_RECEIPT_SCHEMA_VERSION,
  canonicalJson,
  codingCriteriaFromReceipt,
  sha256Hex,
  signVerifierReceipt,
  validateVerifierReceipt,
  verifierReceiptDigest,
  type UnsignedVerifierReceipt,
  type VerifierArtifact,
  type VerifierCommandResult,
  type VerifierEnvironment,
  type VerifierReceipt,
} from './verifierReceipt';
import {
  evaluateWorkloadContract,
  validateWorkloadVerification,
  type TaskOutcomeContract,
  type WorkloadVerification,
} from './workloadContract';

/** The coding contract's verifier implementation identity. */
export const CODING_VERIFIER_ID = 'workload-coding-verifier';
export const CODING_VERIFIER_VERSION = '1';

export type CodingCommandArgv = string[];

export interface CodingVerifierCommands {
  build: CodingCommandArgv;
  test: CodingCommandArgv;
  acceptance: CodingCommandArgv;
  regression: CodingCommandArgv;
}

export interface CodingVerifierInput {
  taskId: string;
  provider: string;
  model: string;
  modelVersion: string;
  /** Directory of the checked-out repository under test. */
  repositoryDir: string;
  /** Commit SHA the candidate change started from. */
  baseSha: string;
  /** Commit SHA containing the candidate change. Defaults to `git rev-parse HEAD`. */
  resultSha?: string;
  verifierId?: string;
  verifierVersion?: string;
  /** Secret used to sign the receipt (HMAC-SHA256). */
  receiptSecret: string;
  commands: CodingVerifierCommands;
  /** Repository-relative paths of the test artifacts to hash. */
  artifactPaths?: string[];
  receiptId?: string;
  now?: Date;
  environment?: Partial<VerifierEnvironment>;
  /** Per-command timeout in milliseconds. */
  commandTimeoutMs?: number;
}

interface CommandExecution {
  exitCode: number;
  durationMs: number;
}

function runCommand(
  argv: CodingCommandArgv,
  cwd: string,
  timeoutMs?: number
): CommandExecution {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) {
    throw new Error('A verifier command must be a non-empty argv array of strings');
  }
  const started = Date.now();
  const res = spawnSync(argv[0], argv.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  const durationMs = Date.now() - started;
  if (res.error) {
    // ENOENT / timeout / spawn failure -> non-zero exit code
    const code = (res as { status?: number | null }).status;
    return { exitCode: typeof code === 'number' ? code : 1, durationMs };
  }
  return { exitCode: res.status ?? 1, durationMs };
}

function git(headArgs: string[], cwd: string): string {
  const res = spawnSync('git', headArgs, { cwd, encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    throw new Error(
      `git ${headArgs.join(' ')} failed in ${cwd}: ${res.error?.message ?? res.stderr?.trim() ?? 'unknown error'}`
    );
  }
  return String(res.stdout).trim();
}

/** Compute SHA-256 digests of the named artifacts (relative to the repo root). */
export function hashVerifierArtifacts(
  repositoryDir: string,
  artifactPaths: string[]
): VerifierArtifact[] {
  return artifactPaths.map((relPath) => {
    const full = isAbsolute(relPath) ? relPath : join(repositoryDir, relPath);
    if (!existsSync(full)) {
      throw new Error(`Verifier artifact not found: ${relPath}`);
    }
    return { path: relPath, sha256: sha256Hex(readFileSync(full)) };
  });
}

/**
 * Execute the declared coding verification and return a signed receipt.
 *
 * This really runs the commands. A command that fails produces a non-zero exit
 * code in the receipt; it does not throw, because the receipt is the record of
 * what happened.
 */
export function runCodingVerifier(input: CodingVerifierInput): VerifierReceipt {
  if (!input.receiptSecret) {
    throw new Error('A verifier receipt secret is required');
  }
  const verifierId = input.verifierId ?? CODING_VERIFIER_ID;
  const verifierVersion = input.verifierVersion ?? CODING_VERIFIER_VERSION;

  const commands: VerifierCommandResult[] = VERIFIER_COMMAND_KINDS.map((kind) => {
    const argv = input.commands[kind];
    if (!Array.isArray(argv) || argv.length === 0) {
      throw new Error(`Missing verifier command for '${kind}'`);
    }
    const { exitCode, durationMs } = runCommand(argv, input.repositoryDir, input.commandTimeoutMs);
    return {
      kind,
      argv: [...argv],
      command: argv.join(' '),
      exitCode,
      durationMs,
    };
  });

  const resultSha = input.resultSha ?? git(['rev-parse', 'HEAD'], input.repositoryDir);
  const artifacts = hashVerifierArtifacts(input.repositoryDir, input.artifactPaths ?? []);

  const environment: VerifierEnvironment = {
    node: input.environment?.node ?? process.version,
    platform: input.environment?.platform ?? process.platform,
    arch: input.environment?.arch ?? process.arch,
    ...(input.environment?.ci !== undefined
      ? { ci: input.environment.ci }
      : process.env.CI
        ? { ci: true }
        : {}),
  };

  const candidateId = `${input.provider}/${input.model}@${input.modelVersion}`;
  const unsigned: UnsignedVerifierReceipt = {
    schemaVersion: VERIFIER_RECEIPT_SCHEMA_VERSION,
    receiptId: input.receiptId ?? `receipt-${randomUUID()}`,
    taskId: input.taskId,
    candidateId,
    provider: input.provider,
    model: input.model,
    modelVersion: input.modelVersion,
    repository: {
      baseSha: input.baseSha,
      resultSha,
    },
    verifier: { id: verifierId, version: verifierVersion },
    commands,
    environment,
    artifacts,
    executedAt: (input.now ?? new Date()).toISOString(),
  };

  return signVerifierReceipt(unsigned, input.receiptSecret);
}

/**
 * Build a contract verification from a signed receipt.
 *
 * Validates the receipt's signature and binding to the contract's verifier
 * identity and to the task/candidate, derives the criterion results from the
 * recorded exit codes, and stamps the receipt id and digest onto the
 * verification so the ledger can re-check authenticity later.
 */
export function verificationFromReceipt(
  contract: TaskOutcomeContract,
  receipt: VerifierReceipt,
  opts: {
    receiptSecret: string;
    taskId: string;
    candidateId: string;
    timestamp?: string;
  }
): WorkloadVerification {
  const errors = validateVerifierReceipt(receipt, {
    secret: opts.receiptSecret,
    expectedTaskId: opts.taskId,
    expectedCandidateId: opts.candidateId,
    expectedVerifierId: contract.verifier.id,
    expectedVerifierVersion: contract.verifier.version,
  });
  if (errors.length > 0) {
    throw new Error(`Invalid verifier receipt: ${errors.join('; ')}`);
  }

  const criteria = codingCriteriaFromReceipt(receipt);
  const verification = evaluateWorkloadContract(contract, criteria, {
    timestamp: opts.timestamp ?? receipt.executedAt,
    evidence: `receipt ${receipt.receiptId}`,
  });
  verification.receiptId = receipt.receiptId;
  verification.receiptDigest = verifierReceiptDigest(receipt);

  const verificationErrors = validateWorkloadVerification(contract, verification);
  if (verificationErrors.length > 0) {
    throw new Error(`Invalid workload verification: ${verificationErrors.join('; ')}`);
  }
  return verification;
}

/**
 * Re-check that a verification is exactly what the receipt proves.
 *
 * Returns an error list: the receipt must be authentic and bound, and the
 * recorded criteria and outcome must match the criteria derived from the
 * receipt. A verification whose criteria were edited after the receipt was
 * signed is rejected.
 */
export function validateVerificationAgainstReceipt(
  contract: TaskOutcomeContract,
  verification: WorkloadVerification,
  receipt: VerifierReceipt,
  opts: { receiptSecret: string; taskId: string; candidateId: string }
): string[] {
  const receiptErrors = validateVerifierReceipt(receipt, {
    secret: opts.receiptSecret,
    expectedTaskId: opts.taskId,
    expectedCandidateId: opts.candidateId,
    expectedVerifierId: contract.verifier.id,
    expectedVerifierVersion: contract.verifier.version,
  });
  if (receiptErrors.length > 0) {
    return receiptErrors.map((e) => `receipt.${e}`);
  }

  const errors: string[] = [];
  if (verification.receiptId !== receipt.receiptId) {
    errors.push('verification.receiptId (does not match the receipt)');
  }
  if (verification.receiptDigest !== verifierReceiptDigest(receipt)) {
    errors.push('verification.receiptDigest (does not match the receipt)');
  }

  const derived = codingCriteriaFromReceipt(receipt);
  const recordedById = new Map(
    verification.criteria.map((c) => [c.criterionId, c.passed])
  );
  for (const d of derived) {
    if (recordedById.get(d.criterionId) !== d.passed) {
      errors.push(
        `verification.criteria['${d.criterionId}'] (recorded ${String(recordedById.get(d.criterionId))}, receipt proves ${String(d.passed)})`
      );
    }
  }
  return errors;
}

/** Stable digest of a command list (for debugging / display). */
export function verifierCommandsDigest(commands: VerifierCommandResult[]): string {
  return sha256Hex(canonicalJson(commands));
}
