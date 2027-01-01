/**
 * Verifier policy manifest (A3M verified coding workload pilot).
 *
 * A trusted verification must not be defined by commands the caller supplies at
 * verification time: a caller could simply pass commands that always exit 0.
 * The policy is a versioned, locked manifest that fixes, before evaluation:
 *
 *   - the verifier identity and version,
 *   - the exact approved argv for build, test, acceptance and regression,
 *   - the acceptance and regression suite identity (path + digest),
 *   - the required artifacts and their expected SHA-256 digests,
 *   - the approved environment constraints,
 *   - its creation time, lock time and digest.
 *
 * The verifier signs receipts that reference the policy digest, so a receipt
 * can only be checked against the exact policy that was locked before the
 * evaluation started.
 */

import { canonicalJson, sha256Hex } from './verifierReceipt';

export const VERIFIER_POLICY_SCHEMA_VERSION = 'verifier-policy-v1';

export interface VerifierPolicyArtifactSpec {
  /** Repository-relative artifact path. */
  path: string;
  /**
   * Expected lowercase hex SHA-256 of the artifact, or null when the artifact
   * is produced by the run and only its digest should be bound into the receipt.
   */
  expectedSha256: string | null;
}

export interface VerifierPolicySuiteIdentity {
  id: string;
  /** Repository-relative path of the suite. */
  path: string;
  sha256: string;
}

export interface VerifierPolicyEnvironmentConstraints {
  platform?: string;
  arch?: string;
  nodeMajor?: number;
}

export interface VerifierPolicyIsolation {
  /** Which execution profile the commands run under. */
  profile: 'trusted_local' | 'sandboxed';
  /** Sandbox container image, used only by the `sandboxed` profile. */
  image?: string;
  /** Resource and network limits for the `sandboxed` profile. */
  limits?: {
    memoryMb?: number;
    cpus?: number;
    pids?: number;
    diskMb?: number;
    wallClockMs?: number;
    network?: 'none' | 'allowlist';
    allowedDestinations?: string[];
  };
}

export interface VerifierPolicyManifest {
  schemaVersion: typeof VERIFIER_POLICY_SCHEMA_VERSION;
  policyId: string;
  createdAt: string;
  verifier: { id: string; version: string };
  commands: {
    build: string[];
    test: string[];
    acceptance: string[];
    regression: string[];
  };
  acceptanceSuite: VerifierPolicySuiteIdentity | null;
  regressionSuite: VerifierPolicySuiteIdentity | null;
  requiredArtifacts: VerifierPolicyArtifactSpec[];
  environment: VerifierPolicyEnvironmentConstraints;
  /**
   * Dependency directories to expose inside the isolated verification worktree
   * (e.g. `node_modules`) so the approved commands can run without a network
   * install.
   */
  dependencyLinks: string[];
  /**
   * Execution isolation profile (ADR-014).
   *
   * `trusted_local` runs the commands in an isolated git worktree with the
   * invoking OS user's authority — acceptable only for the operator's own
   * repository. `sandboxed` requires a container backend and fails closed when
   * none is available.
   */
  isolation: VerifierPolicyIsolation;
  locked: boolean;
  lockedAt: string | null;
  /** SHA-256 of the canonical manifest payload (everything except `digest`). */
  digest: string;
}

export type VerifierPolicyInput = Omit<
  VerifierPolicyManifest,
  'schemaVersion' | 'locked' | 'lockedAt' | 'digest' | 'isolation'
> & {
  schemaVersion?: typeof VERIFIER_POLICY_SCHEMA_VERSION;
  locked?: boolean;
  lockedAt?: string | null;
  /**
   * The execution isolation profile. REQUIRED: there is no default.
   *
   * Choosing `trusted_local` for a repository that is not the operator's own
   * is an explicit decision, and making the field mandatory means that
   * decision is always explicit, recorded in the locked digest, and visible
   * in the receipt (ADR-014).
   */
  isolation: VerifierPolicyIsolation;
};

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIsoTimestamp(v: unknown): boolean {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

/** SHA-256 of the canonical policy payload, excluding the `digest` field itself. */
export function computeVerifierPolicyDigest(policy: Record<string, unknown> | VerifierPolicyManifest): string {
  const { digest: _digest, ...rest } = policy as VerifierPolicyManifest;
  return sha256Hex(canonicalJson(rest));
}

/**
 * The trust profile is mandatory (ADR-014).
 *
 * There is no default: an omitted profile must fail loudly at creation time
 * rather than silently meaning "trusted".
 */
function requireIsolationProfile(
  isolation: VerifierPolicyIsolation | undefined
): 'trusted_local' | 'sandboxed' {
  if (!isolation || typeof isolation !== 'object') {
    throw new Error(
      "A verifier policy must declare its isolation profile: 'trusted_local' or 'sandboxed'."
    );
  }
  if (isolation.profile !== 'trusted_local' && isolation.profile !== 'sandboxed') {
    throw new Error(
      `Unknown verifier isolation profile '${String(isolation.profile)}': expected 'trusted_local' or 'sandboxed'.`
    );
  }
  return isolation.profile;
}

/** Create an unlocked policy manifest (digest over the payload). */
export function createVerifierPolicyManifest(input: VerifierPolicyInput): VerifierPolicyManifest {
  const base: VerifierPolicyManifest = {
    schemaVersion: VERIFIER_POLICY_SCHEMA_VERSION,
    policyId: input.policyId,
    createdAt: input.createdAt,
    verifier: { ...input.verifier },
    commands: {
      build: [...input.commands.build],
      test: [...input.commands.test],
      acceptance: [...input.commands.acceptance],
      regression: [...input.commands.regression],
    },
    acceptanceSuite: input.acceptanceSuite ? { ...input.acceptanceSuite } : null,
    regressionSuite: input.regressionSuite ? { ...input.regressionSuite } : null,
    requiredArtifacts: (input.requiredArtifacts ?? []).map((a) => ({ ...a })),
    environment: { ...(input.environment ?? {}) },
    dependencyLinks: [...(input.dependencyLinks ?? [])],
    isolation: {
      profile: requireIsolationProfile(input.isolation),
      ...(input.isolation.image ? { image: input.isolation.image } : {}),
      ...(input.isolation.limits ? { limits: { ...input.isolation.limits } } : {}),
    },
    locked: false,
    lockedAt: null,
    digest: '',
  };
  base.digest = computeVerifierPolicyDigest(base);
  return base;
}

/**
 * Lock a policy manifest. The digest is recomputed over the locked payload, so
 * a locked policy cannot be edited afterwards without the digest changing.
 */
export function lockVerifierPolicyManifest(
  policy: VerifierPolicyManifest,
  lockedAt: string = new Date().toISOString()
): VerifierPolicyManifest {
  const locked: VerifierPolicyManifest = {
    ...policy,
    locked: true,
    lockedAt,
    digest: '',
  };
  locked.digest = computeVerifierPolicyDigest(locked);
  return locked;
}

/** Validate a policy manifest. Returns a list of problems; empty means valid. */
export function validateVerifierPolicyManifest(policy: unknown): string[] {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return ['<not an object>'];
  const p = policy as Record<string, unknown>;
  const errors: string[] = [];
  if (p.schemaVersion !== VERIFIER_POLICY_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(p.policyId)) errors.push('policyId');
  if (!isIsoTimestamp(p.createdAt)) errors.push('createdAt');
  if (p.locked !== true) errors.push('locked (the policy must be locked before evaluation)');
  if (p.lockedAt !== null && p.lockedAt !== undefined && !isIsoTimestamp(p.lockedAt)) {
    errors.push('lockedAt');
  }
  if (p.locked === true && !isIsoTimestamp(p.lockedAt)) errors.push('lockedAt (required when locked)');

  const verifier = p.verifier as Record<string, unknown> | undefined;
  if (!verifier || typeof verifier !== 'object') errors.push('verifier');
  else {
    if (!isNonEmptyString(verifier.id)) errors.push('verifier.id');
    if (!isNonEmptyString(verifier.version)) errors.push('verifier.version');
  }

  const commands = p.commands as Record<string, unknown> | undefined;
  if (!commands || typeof commands !== 'object') errors.push('commands');
  else {
    for (const kind of ['build', 'test', 'acceptance', 'regression']) {
      const argv = commands[kind];
      if (
        !Array.isArray(argv) ||
        argv.length === 0 ||
        argv.some((a) => typeof a !== 'string' || a.length === 0)
      ) {
        errors.push(`commands.${kind}`);
      }
    }
  }

  const isolation = p.isolation as Record<string, unknown> | undefined;
  if (!isolation || typeof isolation !== 'object') errors.push('isolation');
  else {
    if (isolation.profile !== 'trusted_local' && isolation.profile !== 'sandboxed') {
      errors.push('isolation.profile');
    }
    if (isolation.image !== undefined && !isNonEmptyString(isolation.image)) {
      errors.push('isolation.image');
    }
    if (isolation.limits !== undefined && isolation.limits !== null) {
      const l = isolation.limits as Record<string, unknown>;
      if (!l || typeof l !== 'object') errors.push('isolation.limits');
      else {
        for (const key of ['memoryMb', 'cpus', 'pids', 'diskMb', 'wallClockMs']) {
          const v = l[key];
          if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) {
            errors.push(`isolation.limits.${key}`);
          }
        }
        if (
          l.network !== undefined &&
          l.network !== 'none' &&
          l.network !== 'allowlist'
        ) {
          errors.push('isolation.limits.network');
        }
        if (
          l.allowedDestinations !== undefined &&
          !Array.isArray(l.allowedDestinations)
        ) {
          errors.push('isolation.limits.allowedDestinations');
        }
      }
    }
  }

  const artifacts = p.requiredArtifacts;
  if (!Array.isArray(artifacts)) errors.push('requiredArtifacts');
  else {
    artifacts.forEach((a, i) => {
      const art = a as Record<string, unknown>;
      if (!art || typeof art !== 'object') {
        errors.push(`requiredArtifacts[${i}]`);
        return;
      }
      if (!isNonEmptyString(art.path)) errors.push(`requiredArtifacts[${i}].path`);
      if (
        art.expectedSha256 !== null &&
        (typeof art.expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(art.expectedSha256))
      ) {
        errors.push(`requiredArtifacts[${i}].expectedSha256`);
      }
    });
  }

  for (const suite of ['acceptanceSuite', 'regressionSuite'] as const) {
    const su = p[suite];
    if (su === null || su === undefined) continue;
    const s = su as Record<string, unknown>;
    if (!isNonEmptyString(s.id)) errors.push(`${suite}.id`);
    if (!isNonEmptyString(s.path)) errors.push(`${suite}.path`);
    if (typeof s.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(s.sha256)) {
      errors.push(`${suite}.sha256`);
    }
  }

  if (p.dependencyLinks !== undefined) {
    const links = p.dependencyLinks;
    if (!Array.isArray(links) || links.some((l) => typeof l !== 'string' || !l)) {
      errors.push('dependencyLinks');
    }
  }

  const env = p.environment;
  if (env !== undefined && (env === null || typeof env !== 'object')) errors.push('environment');
  else if (env && typeof env === 'object') {
    const e = env as Record<string, unknown>;
    for (const k of ['platform', 'arch']) {
      if (e[k] !== undefined && typeof e[k] !== 'string') errors.push(`environment.${k}`);
    }
    if (e.nodeMajor !== undefined && (typeof e.nodeMajor !== 'number' || !Number.isInteger(e.nodeMajor))) {
      errors.push('environment.nodeMajor');
    }
  }

  if (typeof p.digest !== 'string' || !/^[0-9a-f]{64}$/.test(p.digest)) {
    errors.push('digest (must be a 64-char lowercase hex SHA-256)');
  } else {
    try {
      const expected = computeVerifierPolicyDigest(p as unknown as VerifierPolicyManifest);
      if (expected !== p.digest) {
        errors.push('digest (does not match the policy payload; the policy was modified after locking)');
      }
    } catch {
      errors.push('digest (could not be computed)');
    }
  }
  return errors;
}

/**
 * Validate a receipt against a locked policy: same digest, same verifier
 * identity, and the receipt's commands are exactly the policy's approved argv.
 */
export function validateReceiptAgainstPolicy(
  receipt: {
    policyDigest?: string;
    verifier?: { id?: string; version?: string };
    commands?: { kind: string; argv: string[] }[];
  },
  policy: VerifierPolicyManifest
): string[] {
  const errors: string[] = [];
  const policyErrors = validateVerifierPolicyManifest(policy);
  if (policyErrors.length > 0) {
    errors.push(...policyErrors.map((e) => `policy.${e}`));
    return errors;
  }
  if (receipt.policyDigest !== policy.digest) {
    errors.push('policyDigest (does not match the locked policy)');
  }
  if (receipt.verifier?.id !== policy.verifier.id) {
    errors.push('verifier.id (does not match the policy)');
  }
  if (receipt.verifier?.version !== policy.verifier.version) {
    errors.push('verifier.version (does not match the policy)');
  }
  for (const kind of ['build', 'test', 'acceptance', 'regression'] as const) {
    const approved = policy.commands[kind];
    const got = receipt.commands?.find((c) => c.kind === kind)?.argv;
    if (!got) {
      errors.push(`commands.${kind} (missing from receipt)`);
    } else if (JSON.stringify(got) !== JSON.stringify(approved)) {
      errors.push(`commands.${kind} (differs from the approved policy command)`);
    }
  }
  return errors;
}
