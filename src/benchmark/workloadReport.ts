/**
 * AI coding model audit report (V4 coding pilot).
 *
 * Turns an audited workload evidence ledger into a reproducible report that
 * answers the product questions:
 *
 *   1. Which model actually completed each task?
 *   2. Which model passed the independent acceptance and regression checks?
 *   3. What was the total cost per passing task?
 *   4. How much did retries, model switches and prompt-cache misses cost?
 *   5. Did a cheaper model reduce quality or increase completion time?
 *   6. Is there enough evidence to recommend a different model?
 *
 * Accounting rules:
 *   - A request record is NOT a completed task. Request-level evidence records
 *     are grouped into a candidate-task **trajectory** first; one successful
 *     trajectory is one completed task, no matter how many requests it took.
 *   - Cost is summed across every request in a trajectory.
 *   - The primary comparison is made against an explicitly supplied, locked
 *     incumbent using the SAME matched task ids for quality and cost.
 *   - Only the pre-registered primary challenger can produce a recommendation;
 *     any other comparison is exploratory and never selects a winner.
 *   - Missing cost or cache data is reported as `null` (unavailable), never zero.
 *   - Only authenticated evidence (valid verifier receipts) is counted.
 *   - Only the coding contract is in scope for this product.
 */

import { bootstrapPairedCI } from '../evaluation/bootstrap';
import {
  auditWorkloadLedger,
  validateWorkloadEvidenceRecord,
  type WorkloadEvidenceRecord,
} from '../learning/workloadLedger';
import {
  CODING_WORKLOAD_CONTRACT,
  type TaskOutcomeContract,
} from '../evaluation/workloadContract';
import { canonicalJson, sha256Hex } from '../evaluation/verifierReceipt';
import type { TaskOutcome } from '../evaluation/outcomeEvaluator';

export const WORKLOAD_REPORT_SCHEMA_VERSION = 'workload-report-v1';
export const WORKLOAD_REPORT_BOOTSTRAP_SEED = 1337;
export const WORKLOAD_REPORT_BOOTSTRAP_SAMPLES = 2000;
export const WORKLOAD_REPORT_PREREGISTRATION_SCHEMA_VERSION =
  'workload-report-preregistration-v1';

/** The only contract the coding audit accepts. */
const CODING_CONTRACTS: Map<string, TaskOutcomeContract> = new Map([
  [CODING_WORKLOAD_CONTRACT.contractId, CODING_WORKLOAD_CONTRACT],
]);

// ============================================================
// Pre-registration
// ============================================================

export interface WorkloadReportPreregistration {
  schemaVersion: typeof WORKLOAD_REPORT_PREREGISTRATION_SCHEMA_VERSION;
  incumbentCandidateId: string;
  primaryChallengerCandidateId: string;
  minSharedTasks: number;
  /** The primary challenger's paired 95% interval lower bound must exceed this. */
  minLiftLowerBound: number;
  /** Maximum challenger/incumbent trajectory-cost ratio. */
  maxCostRatio: number;
  registeredAt: string;
  registeredBy?: string;
  hash: string;
}

export type WorkloadReportPreregistrationInput = Omit<
  WorkloadReportPreregistration,
  'hash' | 'schemaVersion' | 'registeredAt'
> & {
  registeredAt?: string;
};

function preregistrationPayload(
  p: Omit<WorkloadReportPreregistration, 'hash' | 'schemaVersion'>
): Record<string, unknown> {
  return {
    incumbentCandidateId: p.incumbentCandidateId,
    primaryChallengerCandidateId: p.primaryChallengerCandidateId,
    minSharedTasks: p.minSharedTasks,
    minLiftLowerBound: p.minLiftLowerBound,
    maxCostRatio: p.maxCostRatio,
    registeredAt: p.registeredAt,
    registeredBy: p.registeredBy ?? null,
  };
}

export function computeWorkloadReportPreregistrationHash(
  p: Omit<WorkloadReportPreregistration, 'hash'>
): string {
  return sha256Hex(canonicalJson(preregistrationPayload(p)));
}

export function createWorkloadReportPreregistration(
  input: WorkloadReportPreregistrationInput
): WorkloadReportPreregistration {
  const base = {
    incumbentCandidateId: input.incumbentCandidateId,
    primaryChallengerCandidateId: input.primaryChallengerCandidateId,
    minSharedTasks: input.minSharedTasks,
    minLiftLowerBound: input.minLiftLowerBound,
    maxCostRatio: input.maxCostRatio,
    registeredAt: input.registeredAt ?? new Date().toISOString(),
    ...(input.registeredBy !== undefined ? { registeredBy: input.registeredBy } : {}),
  };
  return {
    schemaVersion: WORKLOAD_REPORT_PREREGISTRATION_SCHEMA_VERSION,
    ...base,
    hash: computeWorkloadReportPreregistrationHash({
      ...base,
      schemaVersion: WORKLOAD_REPORT_PREREGISTRATION_SCHEMA_VERSION,
    }),
  };
}

export function validateWorkloadReportPreregistration(p: unknown): string[] {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['<not an object>'];
  const r = p as Record<string, unknown>;
  const errors: string[] = [];
  if (r.schemaVersion !== WORKLOAD_REPORT_PREREGISTRATION_SCHEMA_VERSION) {
    errors.push('schemaVersion');
  }
  if (typeof r.incumbentCandidateId !== 'string' || !r.incumbentCandidateId.trim()) {
    errors.push('incumbentCandidateId');
  }
  if (typeof r.primaryChallengerCandidateId !== 'string' || !r.primaryChallengerCandidateId.trim()) {
    errors.push('primaryChallengerCandidateId');
  }
  if (
    typeof r.incumbentCandidateId === 'string' &&
    r.incumbentCandidateId === r.primaryChallengerCandidateId
  ) {
    errors.push('primaryChallengerCandidateId (must differ from the incumbent)');
  }
  for (const key of ['minSharedTasks', 'minLiftLowerBound', 'maxCostRatio'] as const) {
    if (typeof r[key] !== 'number' || !Number.isFinite(r[key] as number)) errors.push(key);
  }
  if (typeof r.minSharedTasks === 'number' && r.minSharedTasks < 1) {
    errors.push('minSharedTasks (must be >= 1)');
  }
  if (typeof r.maxCostRatio === 'number' && (r.maxCostRatio as number) < 0) {
    errors.push('maxCostRatio (must be >= 0)');
  }
  if (typeof r.registeredAt !== 'string' || Number.isNaN(Date.parse(r.registeredAt))) {
    errors.push('registeredAt (must be an ISO timestamp)');
  } else if (Date.parse(r.registeredAt) < Date.parse('2000-01-01T00:00:00.000Z')) {
    errors.push('registeredAt (must be a real registration time)');
  }
  if (typeof r.hash !== 'string' || !/^[0-9a-f]{64}$/.test(r.hash)) {
    errors.push('hash (must be a 64-char lowercase hex SHA-256)');
  } else {
    const { hash: _hash, ...rest } = r as unknown as WorkloadReportPreregistration;
    const expected = computeWorkloadReportPreregistrationHash(rest);
    if (expected !== r.hash) errors.push('hash (does not match the pre-registration payload)');
  }
  return errors;
}

// ============================================================
// Power planning
// ============================================================

/**
 * Approximate number of shared tasks needed to detect `targetLift` with the
 * given two-sided alpha and power, using a two-proportion normal approximation.
 *
 * This is a planning aid, NOT a power guarantee for the paired bootstrap: it
 * assumes independent samples and is deliberately conservative/approximate, and
 * the report states that the minimum shared task count is a floor, not a power
 * claim.
 */
export function requiredSharedTasksForPower(input: {
  baselineRate: number;
  targetLift: number;
  alpha?: number;
  power?: number;
}): number | null {
  const { baselineRate, targetLift } = input;
  const alpha = input.alpha ?? 0.05;
  const power = input.power ?? 0.8;
  if (
    !Number.isFinite(baselineRate) ||
    !Number.isFinite(targetLift) ||
    baselineRate <= 0 ||
    baselineRate >= 1 ||
    targetLift <= 0 ||
    baselineRate + targetLift > 1 ||
    alpha <= 0 ||
    alpha >= 1 ||
    power < 0.5 ||
    power >= 1
  ) {
    return null;
  }
  // Normal quantiles approximated with a fixed table for common values and a
  // rational approximation otherwise.
  const z = (p: number) => {
    // Beasley-Springer-Moro style approximation, adequate for planning.
    const a = [2.50662823884, -18.61500062529, 41.39119773534, -25.44106049637];
    const b = [-8.4735109309, 23.08336743743, -21.06224101826, 3.13082909833];
    const c = [0.3374754822726147, 0.9761690190917186, 0.1607979714918209,
      0.0276438810333863, 0.0038405729373609, 0.0003951896511919,
      0.0000321767881768, 0.0000002888167364, 0.0000003960315187];
    const x = p - 0.5;
    let r: number;
    if (Math.abs(x) < 0.42) {
      r = x * x;
      return (x * (((a[3] * r + a[2]) * r + a[1]) * r + a[0])) /
        ((((b[3] * r + b[2]) * r + b[1]) * r + b[0]) * r + 1);
    }
    r = p;
    if (x > 0) r = 1 - p;
    r = Math.log(-Math.log(r));
    let val = c[0];
    for (let i = 1; i < c.length; i++) val += c[i] * Math.pow(r, i);
    return x > 0 ? val : -val;
  };
  const zAlpha = z(1 - alpha / 2);
  const zPower = z(power);
  const p1 = baselineRate;
  const p2 = baselineRate + targetLift;
  const pBar = (p1 + p2) / 2;
  const numerator =
    Math.pow(
      zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) +
        zPower * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2)),
      2
    );
  const denominator = Math.pow(p2 - p1, 2);
  return Math.ceil(numerator / denominator);
}

// ============================================================
// Report types
// ============================================================

export interface WorkloadReportAttempt {
  recordId: string;
  taskId: string;
  trajectoryId: string;
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  modelVersionSource: string | null;
  transport: string;
  responseUsability: string;
  taskOutcome: TaskOutcome;
  costUsd: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheMisses: number | null;
  coldCacheRebuilds: number | null;
  retries: number;
  latencyMs: number;
  agentStartedAt: string | null;
  agentCompletedAt: string | null;
  verifierStartedAt: string | null;
  verifierCompletedAt: string | null;
  fallbackUsed: boolean;
  modelChangedInSession: boolean | null;
  verifierId: string;
  verifierVersion: string;
  verifiedProperty: string;
  receiptId: string | null;
  receiptDigest: string | null;
  policyDigest: string | null;
  criteria: { criterionId: string; passed: boolean | null }[];
}

/**
 * One candidate's attempt to complete one logical task.
 * Outcome is counted ONCE for the whole trajectory.
 */
export interface WorkloadReportTrajectory {
  trajectoryId: string;
  taskId: string;
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  attempts: WorkloadReportAttempt[];
  outcome: TaskOutcome;
  costUsd: number | null;
  agentTimeMs: number | null;
  verifierTimeMs: number | null;
  retries: number;
  fallbackUsed: boolean;
  modelChangedInSession: boolean;
  receiptId: string | null;
  policyDigest: string | null;
}

export interface WorkloadReportTask {
  taskId: string;
  trajectories: WorkloadReportTrajectory[];
  /** Candidates whose trajectory verified the task as solved. */
  completedBy: string[];
  verified: boolean;
}

export interface WorkloadReportCandidate {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  modelVersionSource: string | null;
  /** Distinct tasks this candidate attempted. */
  uniqueTasks: number;
  /** Candidate-task trajectories (one per candidate per task attempt). */
  trajectories: number;
  /** Request-level evidence records across all trajectories. */
  requestAttempts: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  unverified: number;
  verifiedSuccessRate: number | null;
  totalCostUsd: number | null;
  costPerVerifiedSuccessUsd: number | null;
  retries: number;
  fallbackUsedTrials: number;
  modelChangesInSession: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheMisses: number | null;
  coldCacheRebuilds: number | null;
  meanLatencyMs: number | null;
  /** Mean agent-facing completion time (agentCompletedAt - agentStartedAt); null when unknown. */
  meanAgentTimeMs: number | null;
  /** Mean verifier execution time (verifierCompletedAt - verifierStartedAt); null when unknown. */
  meanVerifierTimeMs: number | null;
}

export interface WorkloadMatchedComparison {
  incumbentCandidateId: string;
  challengerCandidateId: string;
  /** Tasks with a verified trajectory for BOTH candidates. */
  sharedTasks: number;
  incumbentSuccessRate: number | null;
  challengerSuccessRate: number | null;
  lift: number | null;
  ciLo: number | null;
  ciHi: number | null;
  /** Mean trajectory cost over the same matched tasks; null when incomplete. */
  incumbentMeanCostUsd: number | null;
  challengerMeanCostUsd: number | null;
  costDifferenceUsd: number | null;
  costRatio: number | null;
  costCiLo: number | null;
  costCiHi: number | null;
  /** True when this is the pre-registered primary comparison. */
  primary: boolean;
  note: string;
}

export interface WorkloadReportCostDrivers {
  retries: number;
  modelSwitches: number;
  fallbacks: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheMisses: number | null;
  coldCacheRebuilds: number | null;
  /** Cost of trajectories that needed retries, only when all their costs are known. */
  costOfTrajectoriesWithRetriesUsd: number | null;
  /** Cost of trajectories after a model switch in the session, only when known. */
  costOfTrajectoriesAfterModelSwitchUsd: number | null;
  note: string;
}

export interface WorkloadReportCheaperModelComparison {
  cheapestCandidateId: string;
  highestQualityCandidateId: string;
  cheaperCostPerVerifiedSuccessUsd: number | null;
  highestQualityCostPerVerifiedSuccessUsd: number | null;
  cheaperSuccessRate: number | null;
  highestQualitySuccessRate: number | null;
  cheaperMeanAgentTimeMs: number | null;
  highestQualityMeanAgentTimeMs: number | null;
  /** Null when either success rate is unavailable. */
  reducedQuality: boolean | null;
  /** Null when either mean agent completion time is unavailable. */
  increasedCompletionTime: boolean | null;
  note: string;
}

export interface WorkloadReportRecommendation {
  action: 'insufficient_evidence' | 'no_change' | 'consider_alternative';
  incumbentCandidateId: string | null;
  primaryChallengerCandidateId: string | null;
  recommendedCandidateId: string | null;
  reason: string;
  sharedVerifiedTasks?: number;
  lift?: number | null;
  ciLo?: number | null;
  ciHi?: number | null;
  costRatio?: number | null;
}

export interface WorkloadReport {
  schemaVersion: typeof WORKLOAD_REPORT_SCHEMA_VERSION;
  generatedAt: string;
  file: string | null;
  audit: { ok: boolean; checked: number; issues: string[] };
  excludedRecords: { recordId: string; reasons: string[] }[];
  excludedTrajectories: { trajectoryId: string; reasons: string[] }[];
  /** Records skipped because their recordId was already seen (never counted twice). */
  duplicateRecords: number;
  tasks: WorkloadReportTask[];
  trajectories: WorkloadReportTrajectory[];
  byCandidate: WorkloadReportCandidate[];
  matchedComparison: WorkloadMatchedComparison | null;
  exploratoryComparisons: WorkloadMatchedComparison[];
  costDrivers: WorkloadReportCostDrivers;
  cheaperModelComparison: WorkloadReportCheaperModelComparison | null;
  recommendation: WorkloadReportRecommendation;
  powerPlanning: {
    preregisteredLift: number | null;
    requiredSharedTasksForPower: number | null;
    note: string;
  };
  limitations: string[];
}

// ============================================================
// Build
// ============================================================

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const candidateIdOf = (r: { provider: string; model: string; modelVersion: string }) =>
  `${r.provider}/${r.model}@${r.modelVersion}`;

function attemptFromRecord(r: WorkloadEvidenceRecord): WorkloadReportAttempt {
  const c = r.cost ?? {};
  return {
    recordId: r.recordId,
    taskId: r.taskId,
    trajectoryId: r.trajectoryId ?? `${r.taskId}|${candidateIdOf(r)}`,
    candidateId: candidateIdOf(r),
    provider: r.provider,
    model: r.model,
    modelVersion: r.modelVersion,
    modelVersionSource: r.modelVersionSource ?? null,
    transport: r.transport,
    responseUsability: r.responseUsability,
    taskOutcome: r.taskOutcome,
    costUsd: numOrNull(c.actualCostUsd),
    promptTokens: numOrNull(c.promptTokens),
    completionTokens: numOrNull(c.completionTokens),
    cacheReadTokens: numOrNull(c.cacheReadTokens),
    cacheWriteTokens: numOrNull(c.cacheWriteTokens),
    cacheMisses: numOrNull(c.cacheMisses),
    coldCacheRebuilds: numOrNull(c.coldCacheRebuilds),
    retries: r.retries ?? 0,
    latencyMs: r.latencyMs ?? 0,
    agentStartedAt: r.agentStartedAt ?? null,
    agentCompletedAt: r.agentCompletedAt ?? null,
    verifierStartedAt: r.verifierStartedAt ?? null,
    verifierCompletedAt: r.verifierCompletedAt ?? null,
    fallbackUsed: r.fallbackUsed === true,
    modelChangedInSession: r.modelChangedInSession ?? null,
    verifierId: r.verification?.verifierId ?? '',
    verifierVersion: r.verification?.verifierVersion ?? '',
    verifiedProperty: r.verification?.verifiedProperty ?? '',
    receiptId: r.verification?.receiptId ?? r.receipt?.receiptId ?? null,
    receiptDigest: r.verification?.receiptDigest ?? null,
    policyDigest: r.receipt?.policyDigest ?? null,
    criteria: (r.verification?.criteria ?? []).map((c) => ({
      criterionId: c.criterionId,
      passed: c.passed,
    })),
  };
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function sumComplete<T>(
  items: T[],
  pick: (item: T) => number | null | undefined
): number | null {
  if (items.length === 0) return null;
  let total = 0;
  for (const item of items) {
    const v = pick(item);
    if (v == null) return null;
    total += v;
  }
  return total;
}

export interface BuildWorkloadReportInput {
  evidence: WorkloadEvidenceRecord[];
  /** Secret used to authenticate verifier receipts. */
  receiptSecret?: string;
  file?: string | null;
  generatedAt?: string;
  /** Pre-registration of the incumbent and the primary challenger. */
  preregistration?: WorkloadReportPreregistration | null;
}

/**
 * Build the audit report from workload evidence records.
 *
 * Records that fail validation or receipt authentication are excluded and
 * listed; they are never counted.
 */
export function buildWorkloadReport(input: BuildWorkloadReportInput): WorkloadReport {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const preregistration = input.preregistration ?? null;
  const preregErrors = preregistration
    ? validateWorkloadReportPreregistration(preregistration)
    : ['no pre-registration supplied'];

  // ---- 1. Validate + authenticate records (coding contract only) ----
  const excludedRecords: { recordId: string; reasons: string[] }[] = [];
  const valid: WorkloadEvidenceRecord[] = [];
  const seenRecordIds = new Set<string>();
  let duplicateRecords = 0;

  for (const record of input.evidence) {
    const rid = String(record?.recordId ?? '');
    if (rid && seenRecordIds.has(rid)) {
      duplicateRecords++;
      continue;
    }
    if (rid) seenRecordIds.add(rid);
    const contract = CODING_CONTRACTS.get(String(record?.contractId));
    if (!contract) {
      excludedRecords.push({
        recordId: String(record?.recordId ?? '<unknown>'),
        reasons: [
          `contract '${String(record?.contractId)}' is not the coding workload contract (the audit is coding only)`,
        ],
      });
      continue;
    }
    const errors = validateWorkloadEvidenceRecord(record, {
      contract,
      receiptSecret: input.receiptSecret,
    });
    if (errors.length > 0) {
      excludedRecords.push({
        recordId: String(record?.recordId ?? '<unknown>'),
        reasons: errors,
      });
    } else {
      valid.push(record);
    }
  }

  const audit = auditWorkloadLedger(valid, CODING_CONTRACTS, { receiptSecret: input.receiptSecret });

  // ---- 2. Group request records into candidate-task trajectories ----
  const byTrajectory = new Map<string, WorkloadEvidenceRecord[]>();
  for (const r of valid) {
    const key = r.trajectoryId ?? `${r.taskId}|${candidateIdOf(r)}`;
    const arr = byTrajectory.get(key) ?? [];
    arr.push(r);
    byTrajectory.set(key, arr);
  }

  const excludedTrajectories: { trajectoryId: string; reasons: string[] }[] = [];
  const trajectories: WorkloadReportTrajectory[] = [];

  for (const [trajectoryId, recs] of byTrajectory) {
    const attempts = recs.map(attemptFromRecord);
    const candidateIds = new Set(attempts.map((a) => a.candidateId));
    const taskIds = new Set(attempts.map((a) => a.taskId));
    if (candidateIds.size > 1 || taskIds.size > 1) {
      excludedTrajectories.push({
        trajectoryId,
        reasons: ['records in this trajectory mix different tasks or candidates'],
      });
      continue;
    }
    // Contradictory verification outcomes inside one trajectory are rejected.
    const verifiedAttempts = attempts.filter((a) => a.taskOutcome !== 'unverified');
    const outcomes = new Set(verifiedAttempts.map((a) => a.taskOutcome));
    if (outcomes.size > 1) {
      excludedTrajectories.push({
        trajectoryId,
        reasons: [`contradictory verified outcomes in one trajectory: ${[...outcomes].join(', ')}`],
      });
      continue;
    }
    const receiptIds = new Set(verifiedAttempts.map((a) => a.receiptId).filter(Boolean));
    if (receiptIds.size > 1) {
      excludedTrajectories.push({
        trajectoryId,
        reasons: ['multiple different receipts in one trajectory'],
      });
      continue;
    }
    // The receipt must bind exactly the request-level records of this
    // trajectory: a receipt for another trajectory cannot be reused here.
    if (verifiedAttempts.length > 0) {
      const receipt = recs.find((r) => r.receipt)?.receipt;
      if (receipt) {
        const expected = [...new Set(recs.map((r) => r.recordId))].sort();
        const actual = [...receipt.attemptIds].sort();
        if (JSON.stringify(expected) !== JSON.stringify(actual)) {
          excludedTrajectories.push({
            trajectoryId,
            reasons: ['the verifier receipt does not bind exactly the attempts in this trajectory'],
          });
          continue;
        }
      }
    }
    const outcome: TaskOutcome =
      outcomes.size === 1 ? ([...outcomes][0] as TaskOutcome) : 'unverified';

    const cost = sumComplete(attempts, (a) => a.costUsd);

    // Agent-facing completion time comes only from agent timestamps.
    const agentStarts = attempts
      .map((a) => a.agentStartedAt)
      .filter((v): v is string => !!v)
      .map((v) => Date.parse(v))
      .filter((v) => !Number.isNaN(v));
    const agentEnds = attempts
      .map((a) => a.agentCompletedAt)
      .filter((v): v is string => !!v)
      .map((v) => Date.parse(v))
      .filter((v) => !Number.isNaN(v));
    const agentTimeMs =
      agentStarts.length > 0 && agentEnds.length > 0
        ? Math.max(...agentEnds) - Math.min(...agentStarts)
        : null;

    const verifierStarts = attempts
      .map((a) => a.verifierStartedAt)
      .filter((v): v is string => !!v)
      .map((v) => Date.parse(v))
      .filter((v) => !Number.isNaN(v));
    const verifierEnds = attempts
      .map((a) => a.verifierCompletedAt)
      .filter((v): v is string => !!v)
      .map((v) => Date.parse(v))
      .filter((v) => !Number.isNaN(v));
    const verifierTimeMs =
      verifierStarts.length > 0 && verifierEnds.length > 0
        ? Math.max(...verifierEnds) - Math.min(...verifierStarts)
        : null;

    trajectories.push({
      trajectoryId,
      taskId: attempts[0].taskId,
      candidateId: attempts[0].candidateId,
      provider: attempts[0].provider,
      model: attempts[0].model,
      modelVersion: attempts[0].modelVersion,
      attempts,
      outcome,
      costUsd: cost,
      agentTimeMs: agentTimeMs != null && agentTimeMs >= 0 ? agentTimeMs : null,
      verifierTimeMs: verifierTimeMs != null && verifierTimeMs >= 0 ? verifierTimeMs : null,
      retries: attempts.reduce((a, b) => a + b.retries, 0),
      fallbackUsed: attempts.some((a) => a.fallbackUsed),
      modelChangedInSession: attempts.some((a) => a.modelChangedInSession === true),
      receiptId: verifiedAttempts[0]?.receiptId ?? null,
      policyDigest: verifiedAttempts[0]?.policyDigest ?? null,
    });
  }
  trajectories.sort((a, b) =>
    a.taskId !== b.taskId
      ? a.taskId.localeCompare(b.taskId)
      : a.candidateId !== b.candidateId
        ? a.candidateId.localeCompare(b.candidateId)
        : a.trajectoryId.localeCompare(b.trajectoryId)
  );

  // ---- 3. Per-task grouping: one success per candidate per task at most ----
  const taskIds = [...new Set(trajectories.map((t) => t.taskId))].sort();
  const tasks: WorkloadReportTask[] = taskIds.map((taskId) => {
    const trajs = trajectories.filter((t) => t.taskId === taskId);
    return {
      taskId,
      trajectories: trajs,
      completedBy: [
        ...new Set(trajs.filter((t) => t.outcome === 'success').map((t) => t.candidateId)),
      ].sort(),
      verified: trajs.some((t) => t.outcome !== 'unverified'),
    };
  });

  // ---- 4. Per-candidate metrics, counted per trajectory ----
  const candidateIds = [...new Set(trajectories.map((t) => t.candidateId))].sort();
  const byCandidate: WorkloadReportCandidate[] = candidateIds.map((cid) => {
    const trajs = trajectories.filter((t) => t.candidateId === cid);
    const attempts = trajs.flatMap((t) => t.attempts);
    const successes = trajs.filter((t) => t.outcome === 'success');
    const failures = trajs.filter((t) => t.outcome === 'failure' || t.outcome === 'partial');
    const unverified = trajs.filter((t) => t.outcome === 'unverified');
    const denom = successes.length + failures.length;
    const totalCost = sumComplete(trajs, (t) => t.costUsd);
    const agentTimes = trajs
      .map((t) => t.agentTimeMs)
      .filter((v): v is number => v !== null);
    const verifierTimes = trajs
      .map((t) => t.verifierTimeMs)
      .filter((v): v is number => v !== null);
    const first = attempts[0];
    return {
      candidateId: cid,
      provider: first.provider,
      model: first.model,
      modelVersion: first.modelVersion,
      modelVersionSource: first.modelVersionSource,
      uniqueTasks: new Set(trajs.map((t) => t.taskId)).size,
      trajectories: trajs.length,
      requestAttempts: attempts.length,
      verifiedSuccesses: successes.length,
      verifiedFailures: failures.length,
      unverified: unverified.length,
      verifiedSuccessRate: denom > 0 ? successes.length / denom : null,
      totalCostUsd: totalCost,
      costPerVerifiedSuccessUsd:
        successes.length > 0 && totalCost != null ? totalCost / successes.length : null,
      retries: trajs.reduce((a, b) => a + b.retries, 0),
      fallbackUsedTrials: trajs.filter((t) => t.fallbackUsed).length,
      modelChangesInSession: trajs.filter((t) => t.modelChangedInSession).length,
      cacheReadTokens: sumComplete(attempts, (a) => a.cacheReadTokens),
      cacheWriteTokens: sumComplete(attempts, (a) => a.cacheWriteTokens),
      cacheMisses: sumComplete(attempts, (a) => a.cacheMisses),
      coldCacheRebuilds: sumComplete(attempts, (a) => a.coldCacheRebuilds),
      meanLatencyMs: mean(attempts.map((a) => a.latencyMs)),
      meanAgentTimeMs: mean(agentTimes),
      meanVerifierTimeMs: mean(verifierTimes),
    };
  });

  // ---- 5. Matched-task comparison helper ----
  const trajectoryByTaskCandidate = new Map<string, WorkloadReportTrajectory>();
  for (const t of trajectories) {
    const key = `${t.taskId}|${t.candidateId}`;
    const existing = trajectoryByTaskCandidate.get(key);
    if (!existing) {
      trajectoryByTaskCandidate.set(key, t);
    } else if (existing.outcome !== t.outcome) {
      // Ambiguous: same candidate/task with contradictory trajectories.
      // Keep neither for comparison purposes.
      trajectoryByTaskCandidate.set(key, {
        ...existing,
        outcome: 'unverified',
        receiptId: null,
      });
    }
  }

  const compareMatched = (
    incumbentId: string,
    challengerId: string,
    primary: boolean
  ): WorkloadMatchedComparison => {
    const incRates: number[] = [];
    const chRates: number[] = [];
    const incCosts: number[] = [];
    const chCosts: number[] = [];
    let costComplete = true;

    for (const taskId of taskIds) {
      const a = trajectoryByTaskCandidate.get(`${taskId}|${incumbentId}`);
      const b = trajectoryByTaskCandidate.get(`${taskId}|${challengerId}`);
      if (!a || !b) continue;
      if (a.outcome === 'unverified' || b.outcome === 'unverified') continue;
      incRates.push(a.outcome === 'success' ? 1 : 0);
      chRates.push(b.outcome === 'success' ? 1 : 0);
      if (a.costUsd == null || b.costUsd == null) {
        costComplete = false;
      } else {
        incCosts.push(a.costUsd);
        chCosts.push(b.costUsd);
      }
    }

    const n = incRates.length;
    const incRate = n > 0 ? incRates.reduce((x, y) => x + y, 0) / n : null;
    const chRate = n > 0 ? chRates.reduce((x, y) => x + y, 0) / n : null;
    const ci =
      n > 0
        ? bootstrapPairedCI(chRates, incRates, {
            samples: WORKLOAD_REPORT_BOOTSTRAP_SAMPLES,
            seed: WORKLOAD_REPORT_BOOTSTRAP_SEED,
            confidence: 0.95,
          })
        : null;

    const costCompleteAndPresent = costComplete && incCosts.length === n && n > 0;
    const incMeanCost = costCompleteAndPresent ? mean(incCosts) : null;
    const chMeanCost = costCompleteAndPresent ? mean(chCosts) : null;
    const costRatio =
      costCompleteAndPresent && incMeanCost != null && chMeanCost != null && incMeanCost > 0
        ? chMeanCost / incMeanCost
        : null;
    let costCiLo: number | null = null;
    let costCiHi: number | null = null;
    if (costCompleteAndPresent && n > 0) {
      const ciCost = bootstrapPairedCI(chCosts, incCosts, {
        samples: WORKLOAD_REPORT_BOOTSTRAP_SAMPLES,
        seed: WORKLOAD_REPORT_BOOTSTRAP_SEED,
        confidence: 0.95,
      });
      costCiLo = Number.isFinite(ciCost.lo) ? ciCost.lo : null;
      costCiHi = Number.isFinite(ciCost.hi) ? ciCost.hi : null;
    }

    return {
      incumbentCandidateId: incumbentId,
      challengerCandidateId: challengerId,
      sharedTasks: n,
      incumbentSuccessRate: incRate,
      challengerSuccessRate: chRate,
      lift: incRate != null && chRate != null ? chRate - incRate : null,
      ciLo: ci != null && Number.isFinite(ci.lo) ? ci.lo : null,
      ciHi: ci != null && Number.isFinite(ci.hi) ? ci.hi : null,
      incumbentMeanCostUsd: incMeanCost,
      challengerMeanCostUsd: chMeanCost,
      costDifferenceUsd:
        chMeanCost != null && incMeanCost != null ? chMeanCost - incMeanCost : null,
      costRatio,
      costCiLo,
      costCiHi,
      primary,
      note: primary
        ? 'pre-registered primary comparison; incumbent and challenger are matched on the same task ids'
        : 'exploratory comparison only: not used to select a winner and no multiple-comparison correction is applied',
    };
  };

  let matchedComparison: WorkloadMatchedComparison | null = null;
  const exploratoryComparisons: WorkloadMatchedComparison[] = [];

  const preregValid = preregistration !== null && preregErrors.length === 0;
  if (preregistration && preregValid) {
    matchedComparison = compareMatched(
      preregistration.incumbentCandidateId,
      preregistration.primaryChallengerCandidateId,
      true
    );
    for (const cid of candidateIds) {
      if (
        cid === preregistration.incumbentCandidateId ||
        cid === preregistration.primaryChallengerCandidateId
      ) {
        continue;
      }
      exploratoryComparisons.push(
        compareMatched(preregistration.incumbentCandidateId, cid, false)
      );
    }
  }

  // ---- 6. Cost drivers, per trajectory (so requests are not double-counted) ----
  const retried = trajectories.filter((t) => t.retries > 0);
  const switched = trajectories.filter((t) => t.modelChangedInSession);
  const allAttempts = trajectories.flatMap((t) => t.attempts);
  const costDrivers: WorkloadReportCostDrivers = {
    retries: trajectories.reduce((a, b) => a + b.retries, 0),
    modelSwitches: switched.length,
    fallbacks: trajectories.filter((t) => t.fallbackUsed).length,
    cacheReadTokens: sumComplete(allAttempts, (a) => a.cacheReadTokens),
    cacheWriteTokens: sumComplete(allAttempts, (a) => a.cacheWriteTokens),
    cacheMisses: sumComplete(allAttempts, (a) => a.cacheMisses),
    coldCacheRebuilds: sumComplete(allAttempts, (a) => a.coldCacheRebuilds),
    costOfTrajectoriesWithRetriesUsd: sumComplete(retried, (t) => t.costUsd),
    costOfTrajectoriesAfterModelSwitchUsd: sumComplete(switched, (t) => t.costUsd),
    note:
      'Costs are summed across every request in a trajectory from the actual provider cost recorded on each attempt. ' +
      'A missing cost is reported as unavailable (null), never as zero. Cache savings are not estimated: providers report cache token counts, not a separate cache price. ' +
      'Cache misses and cold-cache rebuilds stay unavailable until instrumentation reports them.',
  };

  // ---- 7. Cheaper model vs highest verified success ----
  let cheaperModelComparison: WorkloadReportCheaperModelComparison | null = null;
  const withCost = byCandidate.filter((c) => c.costPerVerifiedSuccessUsd != null);
  const withRate = byCandidate.filter((c) => c.verifiedSuccessRate != null);
  if (withCost.length >= 2 && withRate.length >= 1) {
    const cheapest = [...withCost].sort(
      (a, b) =>
        (a.costPerVerifiedSuccessUsd ?? Infinity) - (b.costPerVerifiedSuccessUsd ?? Infinity) ||
        a.candidateId.localeCompare(b.candidateId)
    )[0];
    const highest = [...withRate].sort(
      (a, b) =>
        (b.verifiedSuccessRate ?? -1) - (a.verifiedSuccessRate ?? -1) ||
        a.candidateId.localeCompare(b.candidateId)
    )[0];
    if (cheapest.candidateId !== highest.candidateId) {
      const reducedQuality =
        cheapest.verifiedSuccessRate != null && highest.verifiedSuccessRate != null
          ? cheapest.verifiedSuccessRate < highest.verifiedSuccessRate
          : null;
      const increasedCompletionTime =
        cheapest.meanAgentTimeMs != null && highest.meanAgentTimeMs != null
          ? cheapest.meanAgentTimeMs > highest.meanAgentTimeMs
          : null;
      cheaperModelComparison = {
        cheapestCandidateId: cheapest.candidateId,
        highestQualityCandidateId: highest.candidateId,
        cheaperCostPerVerifiedSuccessUsd: cheapest.costPerVerifiedSuccessUsd,
        highestQualityCostPerVerifiedSuccessUsd: highest.costPerVerifiedSuccessUsd,
        cheaperSuccessRate: cheapest.verifiedSuccessRate,
        highestQualitySuccessRate: highest.verifiedSuccessRate,
        cheaperMeanAgentTimeMs: cheapest.meanAgentTimeMs,
        highestQualityMeanAgentTimeMs: highest.meanAgentTimeMs,
        reducedQuality,
        increasedCompletionTime,
        note:
          'Agent completion time comes only from agentStartedAt/agentCompletedAt; it is unavailable when those timestamps are absent (verifier command duration is never substituted).',
      };
    }
  }

  // ---- 8. Recommendation: pre-registered incumbent vs primary challenger only ----
  let recommendation: WorkloadReportRecommendation;
  if (!preregistration) {
    recommendation = {
      action: 'insufficient_evidence',
      incumbentCandidateId: null,
      primaryChallengerCandidateId: null,
      recommendedCandidateId: null,
      reason: 'no pre-registration supplied (incumbent and primary challenger are required)',
    };
  } else if (!preregValid) {
    recommendation = {
      action: 'insufficient_evidence',
      incumbentCandidateId: preregistration.incumbentCandidateId ?? null,
      primaryChallengerCandidateId: preregistration.primaryChallengerCandidateId ?? null,
      recommendedCandidateId: null,
      reason: `invalid pre-registration: ${preregErrors.join('; ')}`,
    };
  } else if (!matchedComparison || matchedComparison.sharedTasks < preregistration.minSharedTasks) {
    const shared = matchedComparison?.sharedTasks ?? 0;
    recommendation = {
      action: 'insufficient_evidence',
      incumbentCandidateId: preregistration.incumbentCandidateId,
      primaryChallengerCandidateId: preregistration.primaryChallengerCandidateId,
      recommendedCandidateId: null,
      reason: `shared verified tasks (${shared}) is below the pre-registered minimum (${preregistration.minSharedTasks})`,
      sharedVerifiedTasks: shared,
    };
  } else if (
    matchedComparison.ciLo == null ||
    matchedComparison.lift == null
  ) {
    recommendation = {
      action: 'insufficient_evidence',
      incumbentCandidateId: preregistration.incumbentCandidateId,
      primaryChallengerCandidateId: preregistration.primaryChallengerCandidateId,
      recommendedCandidateId: null,
      reason: 'the paired confidence interval for the primary comparison is unavailable',
      sharedVerifiedTasks: matchedComparison.sharedTasks,
    };
  } else if (matchedComparison.costRatio == null) {
    recommendation = {
      action: 'insufficient_evidence',
      incumbentCandidateId: preregistration.incumbentCandidateId,
      primaryChallengerCandidateId: preregistration.primaryChallengerCandidateId,
      recommendedCandidateId: null,
      reason: 'cost comparison is unavailable (missing cost on at least one side)',
      sharedVerifiedTasks: matchedComparison.sharedTasks,
      lift: matchedComparison.lift,
      ciLo: matchedComparison.ciLo,
      ciHi: matchedComparison.ciHi,
    };
  } else if (
    matchedComparison.ciLo > preregistration.minLiftLowerBound &&
    matchedComparison.ciHi != null &&
    matchedComparison.costRatio <= preregistration.maxCostRatio
  ) {
    recommendation = {
      action: 'consider_alternative',
      incumbentCandidateId: preregistration.incumbentCandidateId,
      primaryChallengerCandidateId: preregistration.primaryChallengerCandidateId,
      recommendedCandidateId: preregistration.primaryChallengerCandidateId,
      reason:
        `${preregistration.primaryChallengerCandidateId} has a paired verified-success lift of ` +
        `${matchedComparison.lift.toFixed(4)} over ${preregistration.incumbentCandidateId} ` +
        `(95% CI [${matchedComparison.ciLo.toFixed(4)}, ${matchedComparison.ciHi.toFixed(4)}]) ` +
        `at a trajectory cost ratio of ${matchedComparison.costRatio.toFixed(2)}x over the same ${matchedComparison.sharedTasks} task(s)`,
      sharedVerifiedTasks: matchedComparison.sharedTasks,
      lift: matchedComparison.lift,
      ciLo: matchedComparison.ciLo,
      ciHi: matchedComparison.ciHi,
      costRatio: matchedComparison.costRatio,
    };
  } else {
    recommendation = {
      action: 'no_change',
      incumbentCandidateId: preregistration.incumbentCandidateId,
      primaryChallengerCandidateId: preregistration.primaryChallengerCandidateId,
      recommendedCandidateId: null,
      reason:
        `the primary challenger's paired 95% lower bound (${matchedComparison.ciLo.toFixed(4)}) does not exceed ` +
        `${preregistration.minLiftLowerBound}, or its cost ratio (${matchedComparison.costRatio.toFixed(2)}x) exceeds ` +
        `${preregistration.maxCostRatio}`,
      sharedVerifiedTasks: matchedComparison.sharedTasks,
      lift: matchedComparison.lift,
      ciLo: matchedComparison.ciLo,
      ciHi: matchedComparison.ciHi,
      costRatio: matchedComparison.costRatio,
    };
  }

  // ---- 9. Power planning note ----
  const baselineRateForPower = matchedComparison?.incumbentSuccessRate ?? null;
  const liftForPower = preregistration
    ? Math.max(
        preregistration.minLiftLowerBound > 0 ? preregistration.minLiftLowerBound : 0.05,
        0.0001
      )
    : null;
  const requiredN =
    baselineRateForPower != null && liftForPower != null
      ? requiredSharedTasksForPower({ baselineRate: baselineRateForPower, targetLift: liftForPower })
      : null;
  const powerPlanning = {
    preregisteredLift: liftForPower,
    requiredSharedTasksForPower: requiredN,
    note:
      'requiredSharedTasksForPower is a normal-approximation planning aid for independent two-proportion samples, not a power guarantee for the paired bootstrap. ' +
      'A minimum shared task count is a floor, not a claim of sufficient statistical power.',
  };

  // ---- 10. Limitations, stated in the report itself ----
  const limitations: string[] = [];
  if (excludedRecords.length > 0) {
    limitations.push(
      `${excludedRecords.length} evidence record(s) were excluded because they failed validation or receipt authentication`
    );
  }
  if (duplicateRecords > 0) {
    limitations.push(
      `${duplicateRecords} duplicate evidence record(s) were ignored so repeated records cannot inflate task counts or costs`
    );
  }
  if (excludedTrajectories.length > 0) {
    limitations.push(
      `${excludedTrajectories.length} candidate-task trajectory(ies) were excluded because of mixed identities, contradictory outcomes or multiple receipts`
    );
  }
  if (!audit.ok) limitations.push(`ledger audit reported ${audit.issues.length} issue(s)`);
  if (valid.length === 0) limitations.push('no evidence records were supplied');
  if (!preregistration) {
    limitations.push('no pre-registration supplied; no recommendation can be made');
  } else if (!preregValid) {
    limitations.push(`pre-registration is invalid: ${preregErrors.join('; ')}`);
  }
  if (byCandidate.some((c) => c.totalCostUsd == null)) {
    limitations.push(
      'some trajectories have no recorded cost; total cost and cost per passing task are reported as null for those candidates'
    );
  }
  if (allAttempts.some((a) => a.cacheReadTokens == null && a.cacheWriteTokens == null)) {
    limitations.push(
      'cache telemetry is missing for some attempts; cache token totals are reported as null, not zero'
    );
  }
  if (tasks.some((t) => !t.verified)) {
    limitations.push(
      `${tasks.filter((t) => !t.verified).length} task(s) have only unverified trajectories; they are excluded from success rates`
    );
  }
  if (byCandidate.every((c) => c.meanAgentTimeMs == null)) {
    limitations.push(
      'agent completion time is unavailable (no agentStartedAt/agentCompletedAt timestamps); verifier command duration is never substituted'
    );
  }
  limitations.push(
    'request records are grouped into candidate-task trajectories: one successful trajectory is one completed task, not one per request'
  );
  limitations.push(powerPlanning.note);
  limitations.push(
    'only independently verified outcomes count as success; a successful HTTP response is never task success'
  );

  return {
    schemaVersion: WORKLOAD_REPORT_SCHEMA_VERSION,
    generatedAt,
    file: input.file ?? null,
    audit: { ok: audit.ok, checked: audit.checked, issues: audit.issues },
    excludedRecords,
    excludedTrajectories,
    duplicateRecords,
    tasks,
    trajectories,
    byCandidate,
    matchedComparison,
    exploratoryComparisons,
    costDrivers,
    cheaperModelComparison,
    recommendation,
    powerPlanning,
    limitations,
  };
}

// ============================================================
// Markdown formatter
// ============================================================

function fmt(n: number | null | undefined, digits = 4): string {
  return n == null ? 'unavailable' : n.toFixed(digits);
}

/** Human-readable markdown version of the report. */
export function formatWorkloadReportMarkdown(report: WorkloadReport): string {
  const lines: string[] = [];
  lines.push('# AI Coding Model Audit');
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  if (report.file) lines.push(`Evidence file: \`${report.file}\``);
  lines.push('');
  lines.push(
    `Audit: **${report.audit.ok ? 'ok' : 'FAILED'}** (${report.audit.checked} record(s) checked)`
  );
  for (const issue of report.audit.issues) lines.push(`- ${issue}`);
  if (report.excludedRecords.length > 0) {
    lines.push(`Excluded records: ${report.excludedRecords.length}`);
    for (const e of report.excludedRecords) {
      lines.push(`- \`${e.recordId}\`: ${e.reasons.join('; ')}`);
    }
  }
  if (report.duplicateRecords > 0) {
    lines.push(`Duplicate records ignored: ${report.duplicateRecords}`);
  }
  if (report.excludedTrajectories.length > 0) {
    lines.push(`Excluded trajectories: ${report.excludedTrajectories.length}`);
    for (const e of report.excludedTrajectories) {
      lines.push(`- \`${e.trajectoryId}\`: ${e.reasons.join('; ')}`);
    }
  }
  lines.push('');

  lines.push('## Which model completed each task?');
  lines.push('');
  lines.push('| Task | Trajectories | Completed by | Verified |');
  lines.push('|---|---:|---|---|');
  for (const t of report.tasks) {
    lines.push(
      `| ${t.taskId} | ${t.trajectories.length} | ${t.completedBy.length > 0 ? t.completedBy.join(', ') : 'none'} | ${t.verified ? 'yes' : 'no (unverified only)'} |`
    );
  }
  lines.push('');

  lines.push('## Per-model results (one trajectory = one attempt at a task)');
  lines.push('');
  lines.push(
    '| Candidate | Unique tasks | Trajectories | Requests | Verified success | Verified failure | Unverified | Verified success rate | Cost per passing task (USD) | Mean agent time (ms) | Mean verifier time (ms) |'
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const c of report.byCandidate) {
    lines.push(
      `| ${c.candidateId} | ${c.uniqueTasks} | ${c.trajectories} | ${c.requestAttempts} | ${c.verifiedSuccesses} | ${c.verifiedFailures} | ${c.unverified} | ${fmt(c.verifiedSuccessRate)} | ${fmt(c.costPerVerifiedSuccessUsd)} | ${fmt(c.meanAgentTimeMs, 0)} | ${fmt(c.meanVerifierTimeMs, 0)} |`
    );
  }
  lines.push('');

  lines.push('## Acceptance and regression checks (per trajectory)');
  lines.push('');
  lines.push('| Task | Candidate | Trajectory | Outcome | build_succeeds | tests_pass | independent_acceptance | no_regression | Verifier | Receipt |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const t of report.tasks) {
    for (const traj of t.trajectories) {
      const a = traj.attempts[0];
      const byId = (id: string) => {
        const c = a.criteria.find((x) => x.criterionId === id);
        return c == null
          ? 'n/a'
          : c.passed === true
            ? 'pass'
            : c.passed === false
              ? 'fail'
              : 'not evaluated';
      };
      lines.push(
        `| ${t.taskId} | ${traj.candidateId} | ${traj.trajectoryId} | ${traj.outcome} | ${byId('build_succeeds')} | ${byId('tests_pass')} | ${byId('independent_acceptance')} | ${byId('no_regression')} | ${a.verifierId}@${a.verifierVersion} | ${traj.receiptId ?? 'none'} |`
      );
    }
  }
  lines.push('');

  lines.push('## Cost drivers');
  lines.push('');
  const cd = report.costDrivers;
  lines.push(`- Retries: ${cd.retries}`);
  lines.push(`- Model switches within a session: ${cd.modelSwitches}`);
  lines.push(`- Fallbacks: ${cd.fallbacks}`);
  lines.push(`- Cache read tokens: ${fmt(cd.cacheReadTokens, 0)}`);
  lines.push(`- Cache write tokens: ${fmt(cd.cacheWriteTokens, 0)}`);
  lines.push(`- Cache misses: ${fmt(cd.cacheMisses, 0)}`);
  lines.push(`- Cold-cache rebuilds: ${fmt(cd.coldCacheRebuilds, 0)}`);
  lines.push(
    `- Cost of trajectories with retries (USD): ${fmt(cd.costOfTrajectoriesWithRetriesUsd)}`
  );
  lines.push(
    `- Cost of trajectories after a model switch (USD): ${fmt(cd.costOfTrajectoriesAfterModelSwitchUsd)}`
  );
  lines.push(`- Note: ${cd.note}`);
  lines.push('');

  if (report.matchedComparison) {
    const mc = report.matchedComparison;
    lines.push('## Primary matched comparison');
    lines.push('');
    lines.push(
      `- Incumbent: ${mc.incumbentCandidateId} | primary challenger: ${mc.challengerCandidateId}`
    );
    lines.push(`- Shared verified tasks: ${mc.sharedTasks}`);
    lines.push(
      `- Verified success: incumbent ${fmt(mc.incumbentSuccessRate)}, challenger ${fmt(mc.challengerSuccessRate)}`
    );
    lines.push(
      `- Lift: ${fmt(mc.lift)} (95% CI [${fmt(mc.ciLo)}, ${fmt(mc.ciHi)}])`
    );
    lines.push(
      `- Mean trajectory cost: incumbent ${fmt(mc.incumbentMeanCostUsd)} USD, challenger ${fmt(mc.challengerMeanCostUsd)} USD, ratio ${fmt(mc.costRatio)}`
    );
    lines.push(`- Note: ${mc.note}`);
    lines.push('');
  }

  if (report.exploratoryComparisons.length > 0) {
    lines.push('## Exploratory comparisons (not used to choose a recommendation)');
    lines.push('');
    lines.push('| Challenger | Shared tasks | Lift | 95% CI | Cost ratio |');
    lines.push('|---|---:|---:|---|---:|');
    for (const e of report.exploratoryComparisons) {
      lines.push(
        `| ${e.challengerCandidateId} | ${e.sharedTasks} | ${fmt(e.lift)} | [${fmt(e.ciLo)}, ${fmt(e.ciHi)}] | ${fmt(e.costRatio)} |`
      );
    }
    lines.push('');
  }

  if (report.cheaperModelComparison) {
    const cc = report.cheaperModelComparison;
    lines.push('## Cheaper model vs highest verified success');
    lines.push('');
    lines.push(
      `- Cheapest candidate: ${cc.cheapestCandidateId} (success rate ${fmt(cc.cheaperSuccessRate)}, cost/passing task ${fmt(cc.cheaperCostPerVerifiedSuccessUsd)}, mean agent time ${fmt(cc.cheaperMeanAgentTimeMs, 0)} ms)`
    );
    lines.push(
      `- Highest success candidate: ${cc.highestQualityCandidateId} (success rate ${fmt(cc.highestQualitySuccessRate)}, cost/passing task ${fmt(cc.highestQualityCostPerVerifiedSuccessUsd)}, mean agent time ${fmt(cc.highestQualityMeanAgentTimeMs, 0)} ms)`
    );
    lines.push(
      `- Reduced quality: ${cc.reducedQuality == null ? 'unavailable' : cc.reducedQuality ? 'yes' : 'no'}`
    );
    lines.push(
      `- Increased completion time: ${cc.increasedCompletionTime == null ? 'unavailable' : cc.increasedCompletionTime ? 'yes' : 'no'}`
    );
    lines.push(`- Note: ${cc.note}`);
    lines.push('');
  }

  lines.push('## Recommendation');
  lines.push('');
  lines.push(`- Action: **${report.recommendation.action}**`);
  lines.push(`- Incumbent: ${report.recommendation.incumbentCandidateId ?? 'none'}`);
  lines.push(
    `- Primary challenger: ${report.recommendation.primaryChallengerCandidateId ?? 'none'}`
  );
  lines.push(`- Recommended candidate: ${report.recommendation.recommendedCandidateId ?? 'none'}`);
  lines.push(`- Reason: ${report.recommendation.reason}`);
  lines.push('');

  lines.push('## Power planning');
  lines.push('');
  lines.push(
    `- Estimated shared tasks for 80% power at ${report.powerPlanning.preregisteredLift ?? 'n/a'} lift: ${report.powerPlanning.requiredSharedTasksForPower ?? 'unavailable'}`
  );
  lines.push(`- Note: ${report.powerPlanning.note}`);
  lines.push('');

  lines.push('## Limitations');
  lines.push('');
  for (const l of report.limitations) lines.push(`- ${l}`);
  lines.push('');
  return lines.join('\n');
}
