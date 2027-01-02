/**
 * Trusted coding verifier runner (A3M verified coding workload pilot).
 *
 * This is the ONLY sanctioned path from real work to a verified task outcome.
 * It:
 *
 *   - refuses to trust caller-supplied commands: the commands come from a
 *     locked `VerifierPolicyManifest` (see `verifierPolicy.ts`),
 *   - checks the repository state: HEAD must equal the result SHA, the base SHA
 *     must be an ancestor of it, and the working tree must be clean,
 *   - runs the approved commands in an isolated temporary git worktree of the
 *     result commit (so the candidate checkout is not the execution boundary),
 *   - passes the commands a restrictive environment allowlist that excludes the
 *     HMAC signing secret and provider API keys,
 *   - checks the acceptance / regression suite digests and the required artifact
 *     digests against the locked policy,
 *   - signs the receipt (in the parent process) with the verifier secret.
 *
 * Security note: commands are executed from an argv array
 * (`spawnSync(argv[0], argv.slice(1))`), never as a shell string, so there is no
 * shell-injection surface.
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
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
import {
  validateVerifierPolicyManifest,
  type VerifierPolicyManifest,
} from './verifierPolicy';

/** The coding contract's verifier implementation identity. */
import {
  normalizeSandboxLimits,
  runSandboxedCommand,
  type VerifierIsolationProfile,
  type VerifierSandboxBackend,
} from './verifierSandbox';
import type { VerifierIsolationRecord } from './verifierReceipt';

export const CODING_VERIFIER_ID = 'workload-coding-verifier';
export const CODING_VERIFIER_VERSION = '1';

export type CodingCommandArgv = string[];

/**
 * Environment variables forwarded to verification commands. Everything else is
 * dropped, and anything matching VERIFIER_ENV_DENY_PATTERNS is dropped too.
 *
 * The HMAC signing secret (`A3M_VERIFIER_RECEIPT_SECRET`) is deliberately not
 * listed, and provider credentials (OPENAI_API_KEY, AWS_*, ...) are denied by
 * pattern.
 */
export const VERIFIER_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'CI',
  'NODE_ENV',
  'npm_config_cache',
  'npm_config_registry',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_REGISTRY',
] as const;

export const VERIFIER_ENV_DENY_PATTERNS: RegExp[] = [
  /SECRET/i,
  /TOKEN/i,
  /PASSWORD/i,
  /CREDENTIAL/i,
  /API_KEY/i,
  /_KEY$/i,
  /^AWS_/i,
  /^OPENAI/i,
  /^ANTHROPIC/i,
  /^GOOGLE/i,
  /^GEMINI/i,
  /^VERTEX/i,
  /^HF_/i,
  /^HUGGINGFACE/i,
  /^MISTRAL/i,
  /^GROQ/i,
  /^DEEPSEEK/i,
  /^OPENROUTER/i,
  /^COHERE/i,
  /^AZURE/i,
];

/**
 * Build the environment passed to verification commands: an allowlist only,
 * with the receipt signing secret and provider credentials explicitly removed.
 */
export function buildVerifierCommandEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of VERIFIER_ENV_ALLOWLIST) {
    if (VERIFIER_ENV_DENY_PATTERNS.some((re) => re.test(key))) continue;
    const value = sourceEnv[key];
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

/**
 * Resolve the execution isolation profile.
 *
 * The manifest declares it. `A3M_VERIFIER_REQUIRE_SANDBOX=1` forces the
 * sandboxed profile regardless, which is the operator switch for "this
 * repository is untrusted".
 */
export function resolveIsolationProfile(
  policy: { isolation?: { profile?: VerifierIsolationProfile } | undefined }
): VerifierIsolationProfile {
  if (process.env.A3M_VERIFIER_REQUIRE_SANDBOX === '1') return 'sandboxed';
  const declared = policy.isolation?.profile;
  return declared === 'sandboxed' ? 'sandboxed' : 'trusted_local';
}

export interface CodingVerifierInput {
  taskId: string;
  /** One candidate's attempt to complete one logical task. */
  trajectoryId: string;
  /** The evidence record ids (attempts) of that trajectory. */
  attemptIds: string[];
  provider: string;
  model: string;
  modelVersion: string;
  /** Directory of the checked-out repository under test. */
  repositoryDir: string;
  /** Commit SHA the candidate change started from (must be an ancestor of resultSha). */
  baseSha: string;
  /** Commit SHA containing the candidate change. Defaults to `git rev-parse HEAD`. */
  resultSha?: string;
  /**
   * Locked verifier policy. The approved commands, suite identities, artifact
   * digests and environment constraints all come from here — never from the
   * caller at verification time.
   */
  policy: VerifierPolicyManifest;
  /** Secret used to sign the receipt (HMAC-SHA256). Only used in this process. */
  receiptSecret: string;
  receiptId?: string;
  now?: Date;
  environment?: Partial<VerifierEnvironment>;
  /** Per-command timeout in milliseconds. */
  commandTimeoutMs?: number;
  /**
   * Run the commands in an isolated temporary git worktree of the result
   * commit. Defaults to true; false is for diagnostics only and is still
   * policy-constrained.
   */
  isolate?: boolean;
  /**
   * Sandbox backend for the `sandboxed` isolation profile. When omitted, an
   * available docker/podman backend is resolved. When none is available the
   * verifier fails closed rather than running unsandboxed.
   */
  sandboxBackend?: VerifierSandboxBackend | null;
}

interface CommandExecution {
  exitCode: number;
  durationMs: number;
}

function runCommand(
  argv: CodingCommandArgv,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number
): CommandExecution {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) {
    throw new Error('A verifier command must be a non-empty argv array of strings');
  }
  const started = Date.now();
  const res = spawnSync(argv[0], argv.slice(1), {
    cwd,
    env,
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

export interface RepositoryState {
  headSha: string;
  baseSha: string;
  resultSha: string;
}

/**
 * Verify the repository state before running anything.
 *
 * Enforces: HEAD equals resultSha, baseSha is a real commit and an ancestor of
 * resultSha, and the working tree is clean (the evaluated commit is
 * unmodified).
 */
export function checkRepositoryState(
  repositoryDir: string,
  baseSha: string,
  resultSha?: string
): RepositoryState {
  const headSha = git(['rev-parse', 'HEAD'], repositoryDir);
  const effectiveResult = resultSha ?? headSha;
  if (headSha !== effectiveResult) {
    throw new Error(
      `Repository HEAD ${headSha} does not match resultSha ${effectiveResult}`
    );
  }
  const baseCheck = spawnSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], {
    cwd: repositoryDir,
  });
  if (baseCheck.status !== 0) {
    throw new Error(`baseSha ${baseSha} is not a commit in the repository`);
  }
  const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', baseSha, effectiveResult], {
    cwd: repositoryDir,
  });
  if (ancestry.status !== 0) {
    throw new Error(
      `baseSha ${baseSha} is not an ancestor of resultSha ${effectiveResult}`
    );
  }
  const porcelain = git(['status', '--porcelain'], repositoryDir);
  if (porcelain.trim().length > 0) {
    throw new Error(
      'Repository has uncommitted changes (dirty working tree); refusing to verify'
    );
  }
  return { headSha, baseSha, resultSha: effectiveResult };
}

function createVerificationWorktree(repositoryDir: string, commitSha: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'a3m-verifier-'));
  const worktreeDir = join(parent, 'worktree');
  git(['worktree', 'add', '--detach', '--force', worktreeDir, commitSha], repositoryDir);
  return worktreeDir;
}

function removeVerificationWorktree(repositoryDir: string, worktreeDir: string): void {
  try {
    git(['worktree', 'remove', '--force', worktreeDir], repositoryDir);
  } catch {
    /* fall through to rm */
  }
  try {
    if (existsSync(worktreeDir)) {
      rmSync(worktreeDir, { recursive: true, force: true });
    }
    const parent = join(worktreeDir, '..');
    if (existsSync(parent)) rmSync(parent, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  try {
    git(['worktree', 'prune'], repositoryDir);
  } catch {
    /* best effort */
  }
}

function linkDependencies(
  repositoryDir: string,
  worktreeDir: string,
  dependencyLinks: string[]
): void {
  for (const rel of dependencyLinks) {
    const source = join(repositoryDir, rel);
    const dest = join(worktreeDir, rel);
    if (!existsSync(source)) continue;
    if (existsSync(dest)) continue;
    try {
      if (!lstatSync(source)) continue;
    } catch {
      continue;
    }
    mkdirSync(join(dest, '..'), { recursive: true });
    symlinkSync(source, dest, 'dir');
  }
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

function checkEnvironmentConstraints(policy: VerifierPolicyManifest): void {
  const constraints = policy.environment ?? {};
  if (constraints.platform && constraints.platform !== process.platform) {
    throw new Error(
      `Environment platform ${process.platform} does not satisfy the policy (${constraints.platform})`
    );
  }
  if (constraints.arch && constraints.arch !== process.arch) {
    throw new Error(
      `Environment arch ${process.arch} does not satisfy the policy (${constraints.arch})`
    );
  }
  if (constraints.nodeMajor !== undefined) {
    const major = Number(process.versions.node.split('.')[0]);
    if (major !== constraints.nodeMajor) {
      throw new Error(
        `Node major version ${major} does not satisfy the policy (${constraints.nodeMajor})`
      );
    }
  }
}

function verifySuiteDigests(
  workDir: string,
  policy: VerifierPolicyManifest
): VerifierArtifact[] {
  const out: VerifierArtifact[] = [];
  for (const suite of [policy.acceptanceSuite, policy.regressionSuite]) {
    if (!suite) continue;
    const full = join(workDir, suite.path);
    if (!existsSync(full)) {
      throw new Error(`Required verifier suite not found: ${suite.path}`);
    }
    const actual = sha256Hex(readFileSync(full));
    if (actual !== suite.sha256) {
      throw new Error(
        `Verifier suite digest mismatch for ${suite.path}: expected ${suite.sha256}, got ${actual}`
      );
    }
    out.push({ path: suite.path, sha256: actual });
  }
  return out;
}

function verifyRequiredArtifacts(
  workDir: string,
  policy: VerifierPolicyManifest
): VerifierArtifact[] {
  const out: VerifierArtifact[] = [];
  for (const spec of policy.requiredArtifacts ?? []) {
    const full = isAbsolute(spec.path) ? spec.path : join(workDir, spec.path);
    if (!existsSync(full)) {
      throw new Error(`Required verifier artifact not found: ${spec.path}`);
    }
    const actual = sha256Hex(readFileSync(full));
    if (spec.expectedSha256 !== null && spec.expectedSha256 !== actual) {
      throw new Error(
        `Required verifier artifact digest mismatch for ${spec.path}: expected ${spec.expectedSha256}, got ${actual}`
      );
    }
    out.push({ path: spec.path, sha256: actual });
  }
  return out;
}

/**
 * Execute the locked policy's verification commands and return a signed receipt.
 *
 * A command that fails produces a non-zero exit code in the receipt; it does not
 * throw, because the receipt is the record of what happened. Policy, repository
 * state, suite digest, artifact digest and environment violations DO throw: no
 * receipt is issued for a run that was not the approved verification.
 */
export function runCodingVerifier(input: CodingVerifierInput): VerifierReceipt {
  if (!input.receiptSecret) {
    throw new Error('A verifier receipt secret is required');
  }
  if (
    !Array.isArray(input.attemptIds) ||
    input.attemptIds.length === 0 ||
    input.attemptIds.some((a) => typeof a !== 'string' || a.length === 0)
  ) {
    throw new Error('attemptIds must be a non-empty array of attempt record ids');
  }
  if (!input.trajectoryId || !input.trajectoryId.trim()) {
    throw new Error('trajectoryId is required');
  }

  const policy = input.policy;
  if (!policy) {
    throw new Error('A locked verifier policy is required');
  }
  const policyErrors = validateVerifierPolicyManifest(policy);
  if (policyErrors.length > 0) {
    throw new Error(`Invalid verifier policy: ${policyErrors.join('; ')}`);
  }
  checkEnvironmentConstraints(policy);

  const state = checkRepositoryState(
    input.repositoryDir,
    input.baseSha,
    input.resultSha
  );

  const sandboxBackend = input.sandboxBackend ?? null;
  const isolate = input.isolate !== false;
  const workDir = isolate
    ? createVerificationWorktree(input.repositoryDir, state.resultSha)
    : input.repositoryDir;

  let commands: VerifierCommandResult[];
  let artifacts: VerifierArtifact[];
  let isolationRecord: VerifierIsolationRecord | undefined;
  try {
    if (isolate) {
      linkDependencies(input.repositoryDir, workDir, policy.dependencyLinks ?? []);
    }
    const suiteArtifacts = verifySuiteDigests(workDir, policy);
    const env = buildVerifierCommandEnv();
    const profile = resolveIsolationProfile(policy);
    const limits = normalizeSandboxLimits(policy.isolation?.limits);
    commands = VERIFIER_COMMAND_KINDS.map((kind) => {
      const argv = policy.commands[kind];
      if (profile === 'sandboxed') {
        // Fail closed: no backend means no execution at all.
        const execution = runSandboxedCommand(
          {
            argv: [...argv],
            cwd: workDir,
            env,
            timeoutMs: input.commandTimeoutMs ?? limits.wallClockMs,
            limits,
          },
          sandboxBackend
        );
        isolationRecord = {
          profile,
          backend: execution.backend,
          image: execution.image,
          imageDigest: execution.imageDigest,
          limits,
        };
        return {
          kind,
          argv: [...argv],
          command: argv.join(' '),
          exitCode: execution.exitCode,
          durationMs: execution.durationMs,
        };
      }
      isolationRecord = { profile };
      const { exitCode, durationMs } = runCommand(
        argv,
        workDir,
        env,
        input.commandTimeoutMs
      );
      return {
        kind,
        argv: [...argv],
        command: argv.join(' '),
        exitCode,
        durationMs,
      };
    });
    const requiredArtifacts = verifyRequiredArtifacts(workDir, policy);
    // De-duplicate artifacts by path, keeping the first digest.
    const byPath = new Map<string, VerifierArtifact>();
    for (const a of [...suiteArtifacts, ...requiredArtifacts]) {
      if (!byPath.has(a.path)) byPath.set(a.path, a);
    }
    artifacts = [...byPath.values()];
  } finally {
    if (isolate) {
      removeVerificationWorktree(input.repositoryDir, workDir);
    }
  }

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
  const attemptIds = [...new Set(input.attemptIds)].sort();
  const unsigned: UnsignedVerifierReceipt = {
    schemaVersion: VERIFIER_RECEIPT_SCHEMA_VERSION,
    receiptId: input.receiptId ?? `receipt-${randomUUID()}`,
    taskId: input.taskId,
    trajectoryId: input.trajectoryId,
    attemptIds,
    candidateId,
    provider: input.provider,
    model: input.model,
    modelVersion: input.modelVersion,
    repository: {
      baseSha: state.baseSha,
      resultSha: state.resultSha,
    },
    verifier: { id: policy.verifier.id, version: policy.verifier.version },
    policyDigest: policy.digest,
    isolation: isolationRecord,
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
 * identity, to the task, the candidate, the trajectory and the attempt ids;
 * derives the criterion results from the recorded exit codes; and stamps the
 * receipt id and digest onto the verification so the ledger can re-check
 * authenticity later.
 */
export function verificationFromReceipt(
  contract: TaskOutcomeContract,
  receipt: VerifierReceipt,
  opts: {
    receiptSecret: string;
    taskId: string;
    candidateId: string;
    trajectoryId?: string;
    /** Exact set of attempt ids bound by the receipt. */
    attemptIds?: string[];
    /** One attempt id that the receipt must bind (membership check). */
    attemptId?: string;
    policyDigest?: string;
    timestamp?: string;
  }
): WorkloadVerification {
  const errors = validateVerifierReceipt(receipt, {
    secret: opts.receiptSecret,
    expectedTaskId: opts.taskId,
    expectedCandidateId: opts.candidateId,
    ...(opts.trajectoryId !== undefined ? { expectedTrajectoryId: opts.trajectoryId } : {}),
    ...(opts.attemptIds !== undefined ? { expectedAttemptIds: opts.attemptIds } : {}),
    ...(opts.attemptId !== undefined ? { expectedAttemptId: opts.attemptId } : {}),
    ...(opts.policyDigest !== undefined ? { expectedPolicyDigest: opts.policyDigest } : {}),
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
 * Returns an error list: the receipt must be authentic and bound to the task,
 * candidate, trajectory and attempts; and the recorded criteria and outcome must
 * match the criteria derived from the receipt.
 */
export function validateVerificationAgainstReceipt(
  contract: TaskOutcomeContract,
  verification: WorkloadVerification,
  receipt: VerifierReceipt,
  opts: {
    receiptSecret: string;
    taskId: string;
    candidateId: string;
    trajectoryId?: string;
    attemptIds?: string[];
    attemptId?: string;
    policyDigest?: string;
  }
): string[] {
  const receiptErrors = validateVerifierReceipt(receipt, {
    secret: opts.receiptSecret,
    expectedTaskId: opts.taskId,
    expectedCandidateId: opts.candidateId,
    ...(opts.trajectoryId !== undefined ? { expectedTrajectoryId: opts.trajectoryId } : {}),
    ...(opts.attemptIds !== undefined ? { expectedAttemptIds: opts.attemptIds } : {}),
    ...(opts.attemptId !== undefined ? { expectedAttemptId: opts.attemptId } : {}),
    ...(opts.policyDigest !== undefined ? { expectedPolicyDigest: opts.policyDigest } : {}),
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
