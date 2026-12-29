/**
 * Task outcome contract for real customer workloads (V4 PR 3).
 *
 * A workload evaluation is only as trustworthy as the definition of "solved".
 * A contract declares:
 *   - the workload profile (`coding` or `structured_tool`),
 *   - the verifier identity and version that decides it,
 *   - the exact property being verified (so a test of "tests pass" is never
 *     reported as a test of "task accepted"),
 *   - the required criteria that together decide acceptance.
 *
 * Three dimensions are kept strictly separate everywhere:
 *   transport (did the call work?) | response usability (is there a payload?)
 *   | task outcome (was the task actually solved?).
 * A missing verification is `unverified`, never `failure`.
 *
 * No LLM judge is ever ground truth by default (`allowLlmJudge: false`).
 */

import type { VerifierKind } from './verifierRegistry';
import type { TaskOutcome } from './outcomeEvaluator';

export const WORKLOAD_CONTRACT_SCHEMA_VERSION = 'workload-contract-v1';
export const WORKLOAD_VERIFICATION_SCHEMA_VERSION = 'workload-verification-v1';
export const WORKLOAD_PROFILE_VERSION = 'workload-profile-v1';

export const WORKLOAD_PROFILES = ['coding', 'structured_tool'] as const;
export type WorkloadProfileId = (typeof WORKLOAD_PROFILES)[number];

export const WORKLOAD_CRITERION_KINDS = [
  'build',
  'test',
  'acceptance',
  'regression',
  'tool_selection',
  'schema_validity',
  'tool_execution',
  'postcondition',
] as const;
export type WorkloadCriterionKind = (typeof WORKLOAD_CRITERION_KINDS)[number];

export interface TaskOutcomeCriterion {
  /** Stable criterion id referenced by verification results. */
  id: string;
  description: string;
  kind: WorkloadCriterionKind;
  /** Required criteria decide acceptance; optional ones are reported only. */
  required: boolean;
}

export interface TaskVerifierIdentity {
  /** From the shared verifier registry taxonomy. */
  kind: VerifierKind;
  id: string;
  version: string;
  description: string;
}

export interface TaskOutcomeContract {
  schemaVersion: typeof WORKLOAD_CONTRACT_SCHEMA_VERSION;
  contractId: string;
  profile: WorkloadProfileId;
  profileVersion: string;
  /**
   * The exact property this contract's verifier actually tests, e.g.
   * `build_and_tests_pass` or `tool_call_schema_and_postconditions`.
   * Verification for a different property is rejected.
   */
  verifiedProperty: string;
  verifier: TaskVerifierIdentity;
  criteria: TaskOutcomeCriterion[];
  /**
   * Whether a model judge may be used as a verifier. False by default: a
   * model evaluator is low-confidence evidence, never ground truth.
   */
  allowLlmJudge: boolean;
}

export interface WorkloadCriterionResult {
  criterionId: string;
  /** `true` passed, `false` failed, `null` not evaluated. */
  passed: boolean | null;
  detail?: string;
}

export interface WorkloadVerification {
  schemaVersion: typeof WORKLOAD_VERIFICATION_SCHEMA_VERSION;
  contractId: string;
  verifierId: string;
  verifierVersion: string;
  /** Must equal the contract's `verifiedProperty`. */
  verifiedProperty: string;
  criteria: WorkloadCriterionResult[];
  /** Derived from the criteria, never supplied by the caller. */
  outcome: TaskOutcome;
  evidence?: string;
  timestamp: string;
  llmJudgeUsed?: boolean;
  /** Confidence reported by an external verifier, 0..1 (optional). */
  verifierConfidence?: number;
  /**
   * Id of the signed verifier receipt this verification was derived from.
   * Required for any verified (non-`unverified`) outcome.
   */
  receiptId?: string;
  /**
   * SHA-256 digest of the signed verifier receipt. Binds the verification to
   * the exact receipt that was signed.
   */
  receiptDigest?: string;
}

/**
 * The first pilot is coding only. Records for other profiles are rejected by the
 * workload evaluator rather than silently evaluated.
 */
export const PILOT_PROFILES: readonly WorkloadProfileId[] = ['coding'] as const;

// ============================================================
// Built-in profiles
// ============================================================

/**
 * Coding profile: a patch is accepted only when it builds, its tests pass,
 * an independent acceptance check passes and no regression is detected.
 */
export const CODING_WORKLOAD_CRITERIA: TaskOutcomeCriterion[] = [
  {
    id: 'build_succeeds',
    description: 'The project builds/compiles after the change.',
    kind: 'build',
    required: true,
  },
  {
    id: 'tests_pass',
    description: 'The test command provided with the task passes.',
    kind: 'test',
    required: true,
  },
  {
    id: 'independent_acceptance',
    description: 'An independent acceptance check (held-out tests) passes.',
    kind: 'acceptance',
    required: true,
  },
  {
    id: 'no_regression',
    description: 'Previously passing tests still pass.',
    kind: 'regression',
    required: true,
  },
];

/**
 * Structured/tool workflow profile: the tool call must be the right tool, its
 * arguments must be schema-valid, the tool must execute, and the required
 * postconditions must hold afterwards.
 */
export const STRUCTURED_TOOL_WORKLOAD_CRITERIA: TaskOutcomeCriterion[] = [
  {
    id: 'tool_selection',
    description: 'The model selected the correct tool.',
    kind: 'tool_selection',
    required: true,
  },
  {
    id: 'arguments_schema_valid',
    description: 'The tool arguments validate against the tool schema.',
    kind: 'schema_validity',
    required: true,
  },
  {
    id: 'tool_execution_succeeded',
    description: 'The tool executed successfully.',
    kind: 'tool_execution',
    required: true,
  },
  {
    id: 'postconditions_met',
    description: 'The required postconditions hold after execution.',
    kind: 'postcondition',
    required: true,
  },
];

export const CODING_WORKLOAD_CONTRACT: TaskOutcomeContract = {
  schemaVersion: WORKLOAD_CONTRACT_SCHEMA_VERSION,
  contractId: 'workload/coding/build-and-tests',
  profile: 'coding',
  profileVersion: WORKLOAD_PROFILE_VERSION,
  verifiedProperty: 'build_and_tests_pass',
  verifier: {
    kind: 'deterministic',
    id: 'workload-coding-verifier',
    version: '1',
    description:
      'Runs the build, the task test command, an independent acceptance check and the regression suite.',
  },
  criteria: CODING_WORKLOAD_CRITERIA,
  allowLlmJudge: false,
};

export const STRUCTURED_TOOL_WORKLOAD_CONTRACT: TaskOutcomeContract = {
  schemaVersion: WORKLOAD_CONTRACT_SCHEMA_VERSION,
  contractId: 'workload/structured_tool/schema-and-postconditions',
  profile: 'structured_tool',
  profileVersion: WORKLOAD_PROFILE_VERSION,
  verifiedProperty: 'tool_call_schema_and_postconditions',
  verifier: {
    kind: 'schema',
    id: 'workload-structured-tool-verifier',
    version: '1',
    description:
      'Checks tool selection, argument schema validity, tool execution and required postconditions.',
  },
  criteria: STRUCTURED_TOOL_WORKLOAD_CRITERIA,
  allowLlmJudge: false,
};

export function defaultContractForProfile(profile: WorkloadProfileId): TaskOutcomeContract {
  return profile === 'coding'
    ? { ...CODING_WORKLOAD_CONTRACT, criteria: CODING_WORKLOAD_CRITERIA.map((c) => ({ ...c })) }
    : {
        ...STRUCTURED_TOOL_WORKLOAD_CONTRACT,
        criteria: STRUCTURED_TOOL_WORKLOAD_CRITERIA.map((c) => ({ ...c })),
      };
}

// ============================================================
// Validation
// ============================================================

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIsoTimestamp(v: unknown): boolean {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

export function validateTaskOutcomeContract(contract: unknown): string[] {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return ['<not an object>'];
  const c = contract as Record<string, unknown>;
  const errors: string[] = [];
  if (c.schemaVersion !== WORKLOAD_CONTRACT_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(c.contractId)) errors.push('contractId');
  if (!isNonEmptyString(c.profileVersion)) errors.push('profileVersion');
  if (typeof c.profile !== 'string' || !(WORKLOAD_PROFILES as readonly string[]).includes(c.profile)) {
    errors.push('profile');
  }
  if (!isNonEmptyString(c.verifiedProperty)) errors.push('verifiedProperty');
  if (typeof c.allowLlmJudge !== 'boolean') errors.push('allowLlmJudge');
  const verifier = c.verifier as Record<string, unknown> | undefined;
  if (!verifier || typeof verifier !== 'object') {
    errors.push('verifier');
  } else {
    if (!isNonEmptyString(verifier.kind)) errors.push('verifier.kind');
    if (!isNonEmptyString(verifier.id)) errors.push('verifier.id');
    if (!isNonEmptyString(verifier.version)) errors.push('verifier.version');
    if (!isNonEmptyString(verifier.description)) errors.push('verifier.description');
  }
  const criteria = c.criteria;
  if (!Array.isArray(criteria) || criteria.length === 0) {
    errors.push('criteria');
  } else {
    const seen = new Set<string>();
    criteria.forEach((raw, i) => {
      const cr = raw as Record<string, unknown>;
      if (!cr || typeof cr !== 'object') {
        errors.push(`criteria[${i}]`);
        return;
      }
      if (!isNonEmptyString(cr.id)) errors.push(`criteria[${i}].id`);
      else if (seen.has(cr.id)) errors.push(`criteria[${i}].id (duplicate)`);
      else seen.add(cr.id);
      if (!isNonEmptyString(cr.description)) errors.push(`criteria[${i}].description`);
      if (
        typeof cr.kind !== 'string' ||
        !(WORKLOAD_CRITERION_KINDS as readonly string[]).includes(cr.kind)
      ) {
        errors.push(`criteria[${i}].kind`);
      }
      if (typeof cr.required !== 'boolean') errors.push(`criteria[${i}].required`);
    });
    if (
      Array.isArray(criteria) &&
      criteria.length > 0 &&
      !criteria.some((cr) => (cr as { required?: boolean }).required === true)
    ) {
      errors.push('criteria (at least one required criterion is needed)');
    }
  }
  return errors;
}

// ============================================================
// Evaluation
// ============================================================

/**
 * Derive a verification from per-criterion results.
 *
 * Outcome rules (never anything else):
 *   - any required criterion FAILED                    -> `failure`
 *   - every required criterion PASSED                   -> `success`
 *   - otherwise (some required criteria not evaluated)   -> `unverified`
 *
 * A missing criterion result is "not evaluated", never a pass and never a
 * failure. `partial` is never inferred from missing evidence.
 */
export function evaluateWorkloadContract(
  contract: TaskOutcomeContract,
  criterionResults: WorkloadCriterionResult[],
  meta: {
    timestamp: string;
    evidence?: string;
    llmJudgeUsed?: boolean;
  }
): WorkloadVerification {
  const contractErrors = validateTaskOutcomeContract(contract);
  if (contractErrors.length > 0) {
    throw new Error(`Invalid task outcome contract: ${contractErrors.join(', ')}`);
  }
  if (meta.llmJudgeUsed && !contract.allowLlmJudge) {
    throw new Error(
      'This contract does not allow an LLM judge as a verifier (allowLlmJudge is false)'
    );
  }

  const declared = new Map(contract.criteria.map((c) => [c.id, c]));
  const results = new Map<string, WorkloadCriterionResult>();
  for (const r of criterionResults) {
    if (!declared.has(r.criterionId)) {
      throw new Error(`Unknown criterion '${r.criterionId}' for contract ${contract.contractId}`);
    }
    if (results.has(r.criterionId)) {
      throw new Error(`Duplicate criterion result '${r.criterionId}'`);
    }
    results.set(r.criterionId, r);
  }

  const required = contract.criteria.filter((c) => c.required);
  const anyFailed = required.some((c) => results.get(c.id)?.passed === false);
  const allPassed =
    required.length > 0 && required.every((c) => results.get(c.id)?.passed === true);

  const outcome: TaskOutcome = anyFailed ? 'failure' : allPassed ? 'success' : 'unverified';

  // Only declared criteria are recorded, in contract order.
  const criteria: WorkloadCriterionResult[] = contract.criteria
    .map((c) => results.get(c.id))
    .filter((r): r is WorkloadCriterionResult => r !== undefined);

  return {
    schemaVersion: WORKLOAD_VERIFICATION_SCHEMA_VERSION,
    contractId: contract.contractId,
    verifierId: contract.verifier.id,
    verifierVersion: contract.verifier.version,
    verifiedProperty: contract.verifiedProperty,
    criteria,
    outcome,
    ...(meta.evidence !== undefined ? { evidence: meta.evidence } : {}),
    timestamp: meta.timestamp,
    ...(meta.llmJudgeUsed !== undefined ? { llmJudgeUsed: meta.llmJudgeUsed } : {}),
  };
}

/**
 * Validate a verification against the contract it claims to satisfy.
 *
 * Rejects: a mismatched contract id, a different verifier id/version, a
 * verification scoped to a different property, criteria that are not declared
 * by the contract, a missing result for a required criterion (treated as not
 * evaluated only when absent from the list), an outcome that does not follow
 * from the criteria, a non-ISO timestamp, and an LLM judge where the contract
 * forbids one.
 */
export function validateWorkloadVerification(
  contract: TaskOutcomeContract,
  verification: unknown
): string[] {
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) {
    return ['<not an object>'];
  }
  const v = verification as Record<string, unknown>;
  const errors: string[] = [];

  if (v.schemaVersion !== WORKLOAD_VERIFICATION_SCHEMA_VERSION) errors.push('schemaVersion');
  if (v.contractId !== contract.contractId) errors.push('contractId (mismatch)');
  if (v.verifierId !== contract.verifier.id) errors.push('verifierId (mismatch)');
  if (v.verifierVersion !== contract.verifier.version) errors.push('verifierVersion (mismatch)');
  if (v.verifiedProperty !== contract.verifiedProperty) {
    errors.push('verifiedProperty (mismatch)');
  }
  if (!isIsoTimestamp(v.timestamp)) errors.push('timestamp');
  if (v.llmJudgeUsed === true && !contract.allowLlmJudge) {
    errors.push('llmJudgeUsed (contract forbids an LLM judge)');
  }
  if (
    v.verifierConfidence !== undefined &&
    (typeof v.verifierConfidence !== 'number' ||
      !Number.isFinite(v.verifierConfidence) ||
      v.verifierConfidence < 0 ||
      v.verifierConfidence > 1)
  ) {
    errors.push('verifierConfidence (must be a number in [0, 1])');
  }
  if (v.receiptId !== undefined && (typeof v.receiptId !== 'string' || v.receiptId.trim() === '')) {
    errors.push('receiptId (must be a non-empty string when present)');
  }
  if (
    v.receiptDigest !== undefined &&
    (typeof v.receiptDigest !== 'string' || !/^[0-9a-f]{64}$/.test(v.receiptDigest))
  ) {
    errors.push('receiptDigest (must be a 64-char lowercase hex SHA-256 when present)');
  }

  const declared = new Map(contract.criteria.map((c) => [c.id, c]));
  const results = Array.isArray(v.criteria) ? (v.criteria as WorkloadCriterionResult[]) : null;
  if (!results) {
    errors.push('criteria');
  } else {
    const seen = new Set<string>();
    for (const [i, r] of results.entries()) {
      if (!r || typeof r !== 'object') {
        errors.push(`criteria[${i}]`);
        continue;
      }
      if (!declared.has(r.criterionId)) {
        errors.push(`criteria[${i}].criterionId (not declared by the contract)`);
      }
      if (seen.has(r.criterionId)) errors.push(`criteria[${i}].criterionId (duplicate)`);
      seen.add(r.criterionId);
      if (r.passed !== true && r.passed !== false && r.passed !== null) {
        errors.push(`criteria[${i}].passed`);
      }
    }

    // Re-derive the outcome and require the recorded one to match.
    const required = contract.criteria.filter((c) => c.required);
    const byId = new Map(results.map((r) => [r.criterionId, r]));
    const anyFailed = required.some((c) => byId.get(c.id)?.passed === false);
    const allPassed =
      required.length > 0 && required.every((c) => byId.get(c.id)?.passed === true);
    const expected: TaskOutcome = anyFailed ? 'failure' : allPassed ? 'success' : 'unverified';
    if (v.outcome !== expected) {
      errors.push(`outcome (recorded '${String(v.outcome)}', criteria give '${expected}')`);
    }
  }

  return errors;
}

/**
 * Human-readable summary of what a contract actually verifies, so a report can
 * never imply a stronger claim than the verifier tests.
 */
export function describeTaskOutcomeContract(contract: TaskOutcomeContract): string {
  const required = contract.criteria.filter((c) => c.required).map((c) => c.id);
  return (
    `${contract.contractId} (profile ${contract.profile}@${contract.profileVersion}) — verifies ` +
    `'${contract.verifiedProperty}' with ${contract.verifier.id}@${contract.verifier.version} ` +
    `(${contract.verifier.kind}); required criteria: ${required.join(', ')}; ` +
    `LLM judge: ${contract.allowLlmJudge ? 'allowed' : 'not allowed'}`
  );
}
