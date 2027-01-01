/**
 * Verifier receipts (A3M verified coding workload pilot).
 *
 * A verifier identity string is NOT evidence that a verifier ran. This module
 * defines the signed receipt that the trusted coding verifier runner emits, and
 * the checks that reject forged, incomplete, mismatched or modified receipts.
 *
 * The receipt binds:
 *   - task and candidate identity
 *   - repository base and resulting commit SHA
 *   - verifier implementation identity and version
 *   - the build/test/acceptance/regression commands and their exit statuses
 *   - environment identity
 *   - test artifact digests
 *   - execution timestamp
 *
 * Authenticity is an HMAC-SHA256 signature over the canonical JSON of the
 * receipt payload, made with the verifier secret. Any modification to any bound
 * field changes the payload and invalidates the signature.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { WorkloadCriterionResult } from './workloadContract';

export const VERIFIER_RECEIPT_SCHEMA_VERSION = 'verifier-receipt-v1';

export const VERIFIER_COMMAND_KINDS = [
  'build',
  'test',
  'acceptance',
  'regression',
] as const;
export type VerifierCommandKind = (typeof VERIFIER_COMMAND_KINDS)[number];

export interface VerifierCommandResult {
  kind: VerifierCommandKind;
  /** Exact argv that was executed (no shell). */
  argv: string[];
  /** argv joined by spaces, for display. */
  command: string;
  exitCode: number;
  durationMs?: number;
}

export interface VerifierArtifact {
  /** Path relative to the repository root. */
  path: string;
  /** Lowercase hex SHA-256 of the artifact content. */
  sha256: string;
}

/**
 * How the verifier commands were isolated (ADR-014).
 *
 * `trusted_local` means the commands ran in an isolated git worktree with the
 * invoking OS user's authority. `sandboxed` means they ran inside a
 * disposable container with no network, no host home directory and explicit
 * resource limits.
 */
export interface VerifierIsolationRecord {
  profile: 'trusted_local' | 'sandboxed';
  backend?: string;
  image?: string;
  imageDigest?: string | null;
  limits?: {
    memoryMb: number;
    cpus: number;
    pids: number;
    diskMb: number;
    wallClockMs: number;
    network: 'none' | 'allowlist';
    allowedDestinations: string[];
  };
}

export interface VerifierEnvironment {
  node: string;
  platform: string;
  arch: string;
  ci?: boolean;
}

export interface VerifierReceipt {
  schemaVersion: typeof VERIFIER_RECEIPT_SCHEMA_VERSION;
  receiptId: string;
  taskId: string;
  /**
   * One candidate's attempt to complete one logical task. A trajectory may
   * contain several provider requests, retries and tool attempts.
   */
  trajectoryId: string;
  /**
   * The exact evidence record ids (attempts) this receipt verifies, sorted and
   * unique. Binds the receipt to one trajectory, not to every record that
   * happens to share the same task and candidate.
   */
  attemptIds: string[];
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  repository: {
    baseSha: string;
    resultSha: string;
  };
  verifier: {
    id: string;
    version: string;
  };
  /** SHA-256 digest of the locked verifier policy manifest this receipt was issued under. */
  policyDigest: string;
  commands: VerifierCommandResult[];
  environment: VerifierEnvironment;
  /** How the commands were isolated (ADR-014). */
  isolation?: VerifierIsolationRecord;
  artifacts: VerifierArtifact[];
  executedAt: string;
  signature: string;
}

export type UnsignedVerifierReceipt = Omit<VerifierReceipt, 'signature'>;

/** Canonical JSON: recursively sorted keys, no undefined values. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** The payload that is signed: the receipt without its signature. */
export function verifierReceiptSigningPayload(
  receipt: UnsignedVerifierReceipt | VerifierReceipt
): string {
  const { signature: _signature, ...rest } = receipt as VerifierReceipt;
  return canonicalJson(rest);
}

/** Sign a receipt payload with the verifier secret. Returns the signed receipt. */
export function signVerifierReceipt(
  receipt: UnsignedVerifierReceipt,
  secret: string
): VerifierReceipt {
  if (!secret || typeof secret !== 'string') {
    throw new Error('A verifier receipt secret is required');
  }
  const payload = verifierReceiptSigningPayload(receipt);
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  return { ...receipt, signature };
}

/**
 * Constant-time check that the receipt signature matches its payload under the
 * given secret.
 */
export function verifyVerifierReceiptSignature(receipt: VerifierReceipt, secret: string): boolean {
  if (!receipt || typeof receipt !== 'object' || typeof receipt.signature !== 'string') {
    return false;
  }
  if (!secret || typeof secret !== 'string') return false;
  const expected = createHmac('sha256', secret)
    .update(verifierReceiptSigningPayload(receipt))
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(receipt.signature, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** SHA-256 digest of the whole signed receipt (canonical JSON). */
export function verifierReceiptDigest(receipt: VerifierReceipt): string {
  return createHash('sha256').update(canonicalJson(receipt)).digest('hex');
}

const SHA1_HEX = /^[0-9a-f]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIsoTimestamp(v: unknown): boolean {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

export interface ValidateVerifierReceiptOptions {
  /** Secret used to verify the HMAC signature. Required. */
  secret: string;
  expectedTaskId?: string;
  expectedCandidateId?: string;
  expectedTrajectoryId?: string;
  /** Exact set of attempt ids the receipt must bind (sorted comparison). */
  expectedAttemptIds?: string[];
  /** A single attempt id the receipt must bind (membership check). */
  expectedAttemptId?: string;
  expectedPolicyDigest?: string;
  expectedVerifierId?: string;
  expectedVerifierVersion?: string;
}

/**
 * Validate a verifier receipt: schema, required fields, command coverage,
 * artifact digests, environment identity, timestamp, signature, and binding to
 * the expected task / candidate / verifier.
 *
 * Returns a list of human-readable errors; empty means the receipt is complete,
 * authentic and correctly bound.
 */
export function validateVerifierReceipt(
  receipt: unknown,
  opts: ValidateVerifierReceiptOptions
): string[] {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return ['<not an object>'];
  }
  const r = receipt as Record<string, unknown>;
  const errors: string[] = [];

  if (r.schemaVersion !== VERIFIER_RECEIPT_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(r.receiptId)) errors.push('receiptId');
  if (!isNonEmptyString(r.taskId)) errors.push('taskId');
  if (!isNonEmptyString(r.candidateId)) errors.push('candidateId');
  if (!isNonEmptyString(r.provider)) errors.push('provider');
  if (!isNonEmptyString(r.model)) errors.push('model');
  if (!isNonEmptyString(r.modelVersion)) errors.push('modelVersion');
  if (!isNonEmptyString(r.trajectoryId)) errors.push('trajectoryId');
  if (
    !Array.isArray(r.attemptIds) ||
    r.attemptIds.length === 0 ||
    !r.attemptIds.every((a) => isNonEmptyString(a))
  ) {
    errors.push('attemptIds (must be a non-empty array of attempt record ids)');
  }
  if (!isNonEmptyString(r.policyDigest) || !SHA256_HEX.test(String(r.policyDigest))) {
    errors.push('policyDigest (must be a 64-char lowercase hex SHA-256)');
  }

  const repo = r.repository as Record<string, unknown> | undefined;
  if (!repo || typeof repo !== 'object') {
    errors.push('repository');
  } else {
    if (!isNonEmptyString(repo.baseSha) || !SHA1_HEX.test(repo.baseSha)) {
      errors.push('repository.baseSha (must be a 40-char lowercase hex SHA)');
    }
    if (!isNonEmptyString(repo.resultSha) || !SHA1_HEX.test(repo.resultSha)) {
      errors.push('repository.resultSha (must be a 40-char lowercase hex SHA)');
    }
  }

  const verifier = r.verifier as Record<string, unknown> | undefined;
  if (!verifier || typeof verifier !== 'object') {
    errors.push('verifier');
  } else {
    if (!isNonEmptyString(verifier.id)) errors.push('verifier.id');
    if (!isNonEmptyString(verifier.version)) errors.push('verifier.version');
  }

  const env = r.environment as Record<string, unknown> | undefined;
  if (!env || typeof env !== 'object') {
    errors.push('environment');
  } else {
    if (!isNonEmptyString(env.node)) errors.push('environment.node');
    if (!isNonEmptyString(env.platform)) errors.push('environment.platform');
    if (!isNonEmptyString(env.arch)) errors.push('environment.arch');
  }

  const artifacts = r.artifacts;
  if (!Array.isArray(artifacts)) {
    errors.push('artifacts');
  } else {
    artifacts.forEach((a, i) => {
      const art = a as Record<string, unknown>;
      if (!art || typeof art !== 'object') {
        errors.push(`artifacts[${i}]`);
        return;
      }
      if (!isNonEmptyString(art.path)) errors.push(`artifacts[${i}].path`);
      if (!isNonEmptyString(art.sha256) || !SHA256_HEX.test(String(art.sha256))) {
        errors.push(`artifacts[${i}].sha256 (must be a 64-char lowercase hex SHA-256)`);
      }
    });
  }

  if (!isIsoTimestamp(r.executedAt)) errors.push('executedAt');
  if (!isNonEmptyString(r.signature)) errors.push('signature');

  const commands = r.commands;
  if (!Array.isArray(commands)) {
    errors.push('commands');
  } else {
    const seen = new Map<string, number>();
    commands.forEach((c, i) => {
      const cmd = c as Record<string, unknown>;
      if (!cmd || typeof cmd !== 'object') {
        errors.push(`commands[${i}]`);
        return;
      }
      if (
        typeof cmd.kind !== 'string' ||
        !(VERIFIER_COMMAND_KINDS as readonly string[]).includes(cmd.kind)
      ) {
        errors.push(`commands[${i}].kind`);
      } else {
        seen.set(cmd.kind, (seen.get(cmd.kind) ?? 0) + 1);
      }
      if (
        !Array.isArray(cmd.argv) ||
        cmd.argv.length === 0 ||
        !cmd.argv.every((x) => typeof x === 'string')
      ) {
        errors.push(`commands[${i}].argv`);
      }
      if (!isNonEmptyString(cmd.command)) errors.push(`commands[${i}].command`);
      if (
        typeof cmd.exitCode !== 'number' ||
        !Number.isInteger(cmd.exitCode) ||
        cmd.exitCode < 0
      ) {
        errors.push(`commands[${i}].exitCode`);
      }
      if (
        cmd.durationMs !== undefined &&
        (typeof cmd.durationMs !== 'number' || !Number.isFinite(cmd.durationMs) || cmd.durationMs < 0)
      ) {
        errors.push(`commands[${i}].durationMs`);
      }
    });
    for (const kind of VERIFIER_COMMAND_KINDS) {
      const n = seen.get(kind) ?? 0;
      if (n === 0) errors.push(`commands (missing required '${kind}' command)`);
      if (n > 1) errors.push(`commands (duplicate '${kind}' command)`);
    }
  }

  // Binding to what the caller expects.
  if (opts.expectedTaskId !== undefined && r.taskId !== opts.expectedTaskId) {
    errors.push('taskId (does not match the task)');
  }
  if (opts.expectedCandidateId !== undefined && r.candidateId !== opts.expectedCandidateId) {
    errors.push('candidateId (does not match the candidate)');
  }
  if (opts.expectedTrajectoryId !== undefined && r.trajectoryId !== opts.expectedTrajectoryId) {
    errors.push('trajectoryId (does not match the trajectory)');
  }
  if (opts.expectedAttemptId !== undefined) {
    const actual = Array.isArray(r.attemptIds) ? (r.attemptIds as string[]) : [];
    if (!actual.includes(opts.expectedAttemptId)) {
      errors.push('attemptIds (do not include this attempt)');
    }
  }
  if (opts.expectedAttemptIds !== undefined) {
    const expected = [...opts.expectedAttemptIds].sort();
    const actual = Array.isArray(r.attemptIds) ? [...(r.attemptIds as string[])].sort() : [];
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      errors.push('attemptIds (do not match the trajectory attempts)');
    }
  }
  if (opts.expectedPolicyDigest !== undefined && r.policyDigest !== opts.expectedPolicyDigest) {
    errors.push('policyDigest (does not match the locked policy)');
  }
  if (
    opts.expectedVerifierId !== undefined &&
    (verifier as Record<string, unknown> | undefined)?.id !== opts.expectedVerifierId
  ) {
    errors.push('verifier.id (does not match the contract)');
  }
  if (
    opts.expectedVerifierVersion !== undefined &&
    (verifier as Record<string, unknown> | undefined)?.version !== opts.expectedVerifierVersion
  ) {
    errors.push('verifier.version (does not match the contract)');
  }

  // Authenticity: the signature must verify over the canonical payload.
  if (isNonEmptyString(r.signature)) {
    let ok = false;
    try {
      ok = verifyVerifierReceiptSignature(receipt as VerifierReceipt, opts.secret);
    } catch {
      ok = false;
    }
    if (!ok) errors.push('signature (does not verify: receipt was forged or modified)');
  }

  return errors;
}

/**
 * Map a verified receipt's command exit codes to the coding contract's
 * criterion results. A command that did not exit 0 is a failed criterion; a
 * missing command is not evaluated (never a silent pass).
 */
export function codingCriteriaFromReceipt(
  receipt: VerifierReceipt
): WorkloadCriterionResult[] {
  const byKind = new Map(receipt.commands.map((c) => [c.kind, c]));
  const mapping: { criterionId: string; kind: VerifierCommandKind }[] = [
    { criterionId: 'build_succeeds', kind: 'build' },
    { criterionId: 'tests_pass', kind: 'test' },
    { criterionId: 'independent_acceptance', kind: 'acceptance' },
    { criterionId: 'no_regression', kind: 'regression' },
  ];
  return mapping.map(({ criterionId, kind }) => {
    const cmd = byKind.get(kind);
    return {
      criterionId,
      passed: cmd ? cmd.exitCode === 0 : null,
      ...(cmd ? { detail: `exit ${cmd.exitCode}: ${cmd.command}` } : {}),
    };
  });
}

/** Digest of one artifact (file content), lowercase hex SHA-256. */
export function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}
