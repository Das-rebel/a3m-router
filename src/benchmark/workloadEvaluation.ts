/**
 * Verified coding-workload evaluation harness (A3M coding pilot).
 *
 * Evaluates routing policies on audited, receipt-backed workload evidence.
 * "Success" means an independent trusted verifier actually ran the declared
 * build, tests, acceptance and regression checks and signed a receipt.
 *
 * Policies compared, on the SAME locked holdout and the SAME candidate pool:
 *   - `legacy_a3m`            the production selector (supplied by the caller)
 *   - `best_fixed_model`      one model for everything, chosen on training data
 *   - `memory_challenger`     memory-driven selection, measured on the tasks it
 *                               decided itself (selected-only efficacy)
 *   - `memory_plus_fallback`  the memory policy including fallbacks to legacy
 *                               (the policy a rollout would install)
 *   - `oracle`                diagnostic upper bound, never a deployable policy
 *
 * Trust boundary:
 *   - The evaluator consumes evidence records, never caller-supplied outcome
 *     labels. Every record is validated and its verifier receipt authenticated
 *     against the verifier secret before it can influence anything.
 *   - A record cannot reach the training episodes unless its receipt verifies.
 *   - Transport, usability and task outcome stay separate; unverified outcomes
 *     are excluded from the verified-success denominator, and a missing cost is
 *     reported as unavailable rather than treated as zero.
 *   - The primary success and cost criteria are PRE-REGISTERED, with a real
 *     registration timestamp and a persisted hash. Missing or invalid
 *     pre-registration yields `insufficient_evidence`.
 */

import { bootstrapPairedCI } from '../evaluation/bootstrap';
import type { TaskSignature } from '../learning/taskSignature';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  type AttemptRecord,
  type Episode,
  type RequestRecord,
} from '../learning/episodeStore';
import { selectWithMemoryChallenger } from '../learning/memoryChallenger';
import { candidateIdentity } from '../identity/candidateIdentity';
import { sha256Hex, canonicalJson } from '../evaluation/verifierReceipt';
import {
  CODING_WORKLOAD_CONTRACT,
  PILOT_PROFILES,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
  type TaskOutcomeContract,
} from '../evaluation/workloadContract';
import {
  validateWorkloadEvidenceRecord,
  type WorkloadEvidenceRecord,
} from '../learning/workloadLedger';
import { splitTournamentHoldout } from './modelTournament';

export const WORKLOAD_EVALUATION_SCHEMA_VERSION = 'workload-evaluation-v1';
export const WORKLOAD_BOOTSTRAP_SEED = 1337;
export const WORKLOAD_BOOTSTRAP_SAMPLES = 2000;

/** Pre-registration timestamps must be real, not the epoch placeholder. */
export const WORKLOAD_PREREGISTRATION_MIN_TIMESTAMP_MS = Date.parse('2000-01-01T00:00:00.000Z');

export const WORKLOAD_EVAL_POLICIES = [
  'legacy_a3m',
  'best_fixed_model',
  'memory_challenger',
  'memory_plus_fallback',
  'oracle',
] as const;
export type WorkloadEvalPolicy = (typeof WORKLOAD_EVAL_POLICIES)[number];

export interface WorkloadTaskSpec {
  taskId: string;
  contractId: string;
  /** Task signature for evidence retrieval. Required for memory policies. */
  taskSignature?: TaskSignature;
  /** The candidate the legacy selector picks for this task, when not supplied as a function. */
  legacyChoice?: string | null;
}

/**
 * Pre-registered acceptance criteria. Written before the holdout is examined,
 * with a real registration timestamp and a persisted hash.
 */
export interface WorkloadPreregistration {
  /** Which comparison is the primary success criterion. */
  primarySuccessMetric: 'lift_over_best_fixed_model' | 'lift_over_legacy_a3m';
  /** Minimum verified-success lift the primary comparison must show. */
  minPrimaryLift: number;
  /** Maximum cost-per-verified-success ratio vs best fixed model. */
  maxCostRatioVsBestFixedModel: number;
  /** Minimum paired-bootstrap 95% interval lower bound for the primary lift. */
  minPrimaryLiftLowerBound: number;
  /** Minimum holdout size. */
  minHoldoutTasks: number;
  /** When the criteria were registered (ISO-8601). */
  registeredAt: string;
  registeredBy?: string;
  /** SHA-256 hash of the pre-registration payload. */
  hash: string;
}

export type WorkloadPreregistrationInput = Omit<WorkloadPreregistration, 'hash' | 'registeredAt'> & {
  registeredAt?: string;
};

const PREREGISTRATION_HASHED_FIELDS = [
  'primarySuccessMetric',
  'minPrimaryLift',
  'minPrimaryLiftLowerBound',
  'maxCostRatioVsBestFixedModel',
  'minHoldoutTasks',
  'registeredAt',
  'registeredBy',
] as const;

function preregistrationPayload(p: Omit<WorkloadPreregistration, 'hash'>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of PREREGISTRATION_HASHED_FIELDS) {
    const v = (p as Record<string, unknown>)[key];
    payload[key] = v === undefined ? null : v;
  }
  return payload;
}

/** SHA-256 hash of the pre-registration payload (canonical JSON). */
export function computeWorkloadPreregistrationHash(
  p: Omit<WorkloadPreregistration, 'hash'> | WorkloadPreregistration
): string {
  const { hash: _hash, ...rest } = p as WorkloadPreregistration;
  return sha256Hex(canonicalJson(preregistrationPayload(rest)));
}

/**
 * Create a pre-registration with a real registration timestamp and its hash.
 * Persist the returned object before running the evaluation.
 */
export function createWorkloadPreregistration(
  input: WorkloadPreregistrationInput
): WorkloadPreregistration {
  const registeredAt = input.registeredAt ?? new Date().toISOString();
  const base = {
    primarySuccessMetric: input.primarySuccessMetric,
    minPrimaryLift: input.minPrimaryLift,
    minPrimaryLiftLowerBound: input.minPrimaryLiftLowerBound,
    maxCostRatioVsBestFixedModel: input.maxCostRatioVsBestFixedModel,
    minHoldoutTasks: input.minHoldoutTasks,
    registeredAt,
    ...(input.registeredBy !== undefined ? { registeredBy: input.registeredBy } : {}),
  };
  return { ...base, hash: computeWorkloadPreregistrationHash(base) };
}

/**
 * Validate a pre-registration: must have a real timestamp, valid numbers and a
 * matching persisted hash. Returns a list of problems; empty means valid.
 */
export function validateWorkloadPreregistration(p: unknown): string[] {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['<not an object>'];
  const r = p as Record<string, unknown>;
  const errors: string[] = [];

  if (
    r.primarySuccessMetric !== 'lift_over_best_fixed_model' &&
    r.primarySuccessMetric !== 'lift_over_legacy_a3m'
  ) {
    errors.push('primarySuccessMetric');
  }
  for (const key of [
    'minPrimaryLift',
    'minPrimaryLiftLowerBound',
    'maxCostRatioVsBestFixedModel',
    'minHoldoutTasks',
  ] as const) {
    const v = r[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) errors.push(key);
  }
  if (typeof r.minHoldoutTasks === 'number' && r.minHoldoutTasks < 1) {
    errors.push('minHoldoutTasks (must be >= 1)');
  }

  if (typeof r.registeredAt !== 'string' || Number.isNaN(Date.parse(r.registeredAt))) {
    errors.push('registeredAt (must be an ISO timestamp)');
  } else if (Date.parse(r.registeredAt) < WORKLOAD_PREREGISTRATION_MIN_TIMESTAMP_MS) {
    errors.push('registeredAt (must be a real registration time, not the epoch placeholder)');
  }

  if (typeof r.hash !== 'string' || !/^[0-9a-f]{64}$/.test(r.hash)) {
    errors.push('hash (must be a 64-char lowercase hex SHA-256)');
  } else {
    try {
      const expected = computeWorkloadPreregistrationHash(
        r as unknown as WorkloadPreregistration
      );
      if (expected !== r.hash) {
        errors.push('hash (does not match the pre-registration payload)');
      }
    } catch {
      errors.push('hash (could not be computed)');
    }
  }
  return errors;
}

export interface WorkloadLiftComparison {
  tasks: number;
  policyRate: number | null;
  baselineRate: number | null;
  lift: number | null;
  ciLo: number | null;
  ciHi: number | null;
}

export interface WorkloadCacheTelemetry {
  /** Records among the policy's observed trials that reported cache telemetry. */
  recordsWithTelemetry: number;
  /** Records among the policy's observed trials that did not. */
  recordsWithoutTelemetry: number;
  /** Null when any observed record is missing the value — never silently zero. */
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheMisses: number | null;
  coldCacheRebuilds: number | null;
}

export interface WorkloadPolicyMetrics {
  policy: WorkloadEvalPolicy;
  available: boolean;
  tasks: number;
  trials: number;
  observedTrials: number;
  unobservedTrials: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  verifiedSuccessRate: number | null;
  totalCostUsd: number;
  costPerVerifiedSuccessUsd: number | null;
  /** Trials with a verified outcome whose cost is missing (treated as unavailable, not zero). */
  missingCostTrials: number;
  /** True when every observed trial has a cost value. */
  costMeasurementComplete: boolean;
  cacheTelemetry: WorkloadCacheTelemetry;
  /** Attempts that changed model within the same session. */
  modelChangesInSession: number;
  /** Attempts that were a fallback to another model. */
  fallbackUsedTrials: number;
  meanTimeToSuccessMs: number | null;
  /** Distinct holdout tasks decided by this policy itself. */
  uniqueSelectedTasks: number;
  selectionCoverage: number | null;
  /** Trials where this policy did not decide and fell back. */
  fallbackTrials: number;
  fallbackRate: number | null;
  /** How many holdout tasks each candidate was chosen for (by this policy). */
  selectionCounts: Record<string, number>;
  liftVsBestFixedModel: WorkloadLiftComparison | null;
  liftVsLegacyA3m: WorkloadLiftComparison | null;
}

export interface WorkloadGateCriterion {
  name: string;
  available: boolean;
  actual: number | string | null;
  threshold: number | string | null;
  passed: boolean;
  blocking: boolean;
  note?: string;
}

export interface WorkloadGateResult {
  verdict: 'pass' | 'fail' | 'insufficient_evidence';
  passed: boolean;
  canaryAllowed: boolean;
  activationAllowed: false;
  criteria: WorkloadGateCriterion[];
}

export interface WorkloadEvaluationResult {
  schemaVersion: typeof WORKLOAD_EVALUATION_SCHEMA_VERSION;
  splitSeed: number;
  holdoutFraction: number;
  /** Null when no valid pre-registration was supplied. */
  preregistration: WorkloadPreregistration | null;
  holdoutIds: string[];
  trainingIds: string[];
  candidates: string[];
  /** Evidence records rejected by validation or receipt authentication. */
  rejectedRecords: string[];
  /** Duplicate (task, candidate) records that were ignored. */
  duplicateRecords: number;
  byPolicy: Record<WorkloadEvalPolicy, WorkloadPolicyMetrics>;
  gates: WorkloadGateResult;
}

export interface WorkloadEvaluationInput {
  tasks: WorkloadTaskSpec[];
  /**
   * Audited evidence records (from WorkloadEvidenceLedger or the LiteLLM
   * integration). Caller-supplied success labels are not accepted.
   */
  evidence: WorkloadEvidenceRecord[] | { list(): WorkloadEvidenceRecord[] };
  /** Secret used to authenticate verifier receipts. Without it, verified outcomes are rejected. */
  receiptSecret?: string;
  candidates?: string[];
  holdoutFraction?: number;
  splitSeed?: number;
  preregistration?: WorkloadPreregistration;
  /** Legacy selector: returns a candidate id, or null when it has no choice. */
  legacySelector?: (task: WorkloadTaskSpec) => string | null;
  nowMs?: number;
}

const candidateIdOf = (r: { provider: string; model: string; modelVersion: string }) =>
  candidateIdentity(r.provider, r.model, r.modelVersion);

function outcomeToSuccess(o: string | null | undefined): 1 | 0 | null {
  if (o === 'success') return 1;
  if (o === 'failure' || o === 'partial') return 0;
  // unverified / null / unknown -> excluded from the verified denominator
  return null;
}

const WORKLOAD_CONTRACTS: Map<string, TaskOutcomeContract> = new Map([
  [CODING_WORKLOAD_CONTRACT.contractId, CODING_WORKLOAD_CONTRACT],
  [STRUCTURED_TOOL_WORKLOAD_CONTRACT.contractId, STRUCTURED_TOOL_WORKLOAD_CONTRACT],
]);

interface EvidenceTrial {
  success: 1 | 0 | null;
  cost: number | null;
  record: WorkloadEvidenceRecord;
}

function buildTrainingEpisodes(
  tasks: WorkloadTaskSpec[],
  recordsByTask: Map<string, WorkloadEvidenceRecord[]>,
  nowIso: string
): Episode[] {
  const episodes: Episode[] = [];
  for (const task of tasks) {
    if (!task.taskSignature) continue;
    const recs = recordsByTask.get(task.taskId) ?? [];
    if (recs.length === 0) continue;
    const requestId = `workload:${task.taskId}`;
    const attempts: AttemptRecord[] = recs.map((rec, i) => {
      const candidateId = candidateIdOf(rec);
      const success = outcomeToSuccess(rec.taskOutcome);
      const contract = WORKLOAD_CONTRACTS.get(rec.contractId);
      const verifierKind = (contract?.verifier.kind ?? 'deterministic') as
        | 'deterministic'
        | 'schema'
        | 'exact'
        | 'tool'
        | 'validator'
        | 'human'
        | 'model';
      return {
        schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
        attemptId: `${requestId}:a${i + 1}`,
        requestId,
        attemptIndex: i + 1,
        retryCount: rec.retries ?? 0,
        candidateId,
        provider: rec.provider,
        model: rec.model,
        modelVersion: rec.modelVersion,
        ...(rec.modelVersionSource ? { modelVersionSource: rec.modelVersionSource } : {}),
        fallbackUsed: rec.fallbackUsed === true,
        transportOutcome: success === null ? 'unknown' : rec.transport,
        responseUsability: rec.responseUsability,
        // Only receipt-authenticated records reach here, so a verification is
        // attached only when its outcome came from a trusted verifier.
        verification:
          success === null
            ? undefined
            : {
                outcome: success === 1 ? 'success' : 'failure',
                verifierId: rec.verification.verifierId,
                verifierVersion: rec.verification.verifierVersion,
                verifierKind,
                verifierScore: success === 1 ? 1 : 0,
                verifierReliability: 1,
              },
        actualCost: rec.cost?.actualCostUsd ?? undefined,
        timestamp: rec.timestamp,
        completedAt: rec.timestamp,
      };
    });
    if (attempts.length === 0) continue;
    const request: RequestRecord = {
      schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
      requestId,
      idempotencyKey: `${requestId}:workload`,
      taskSignature: task.taskSignature,
      candidateSet: attempts.map((a) => a.candidateId),
      selectedCandidate: null,
      propensity: 1,
      decisionPolicyVersion: 'workload-all-candidates-v1',
      routerVersion: 'workload-evaluation',
      decisionProvenance: { policy: 'all_candidate_evaluation', candidates: attempts.length },
      executionContext: { source: 'workload_evaluation', candidates: attempts.length },
      retentionClass: 'default',
      expiresAt: null,
      timestamp: nowIso,
    };
    episodes.push({ request, attempts });
  }
  return episodes;
}

interface PolicyTaskChoice {
  candidateId: string | null;
  /** True when the policy did not decide and fell back. */
  fallback: boolean;
}

function metricsFor(
  policy: WorkloadEvalPolicy,
  holdoutIds: string[],
  choiceFor: (taskId: string) => PolicyTaskChoice,
  outcomeOf: (taskId: string, candidateId: string) => EvidenceTrial | null,
  bestFixedId: string | null,
  legacyIdFor: (taskId: string) => string | null
): WorkloadPolicyMetrics {
  let observed = 0;
  let successes = 0;
  let failures = 0;
  let totalCost = 0;
  let missingCostTrials = 0;
  let uniqueSelected = 0;
  let fallbackTrials = 0;
  let fallbackUsedTrials = 0;
  let modelChangesInSession = 0;
  const selectionCounts: Record<string, number> = {};
  const successTimes: number[] = [];

  // cache telemetry aggregation: stays available only if every observed record supplies it
  let cacheRecordsWithTelemetry = 0;
  let cacheRecordsWithoutTelemetry = 0;
  let cacheReadSum = 0;
  let cacheWriteSum = 0;
  let cacheMissSum = 0;
  let coldRebuildSum = 0;
  let cacheReadComplete = true;
  let cacheWriteComplete = true;
  let cacheMissComplete = true;
  let coldRebuildComplete = true;

  const chosen = new Map<string, string | null>();
  for (const taskId of holdoutIds) {
    const c = choiceFor(taskId);
    chosen.set(taskId, c.candidateId);
    if (c.fallback) fallbackTrials++;
    if (c.candidateId) {
      selectionCounts[c.candidateId] = (selectionCounts[c.candidateId] ?? 0) + 1;
    }
    if (c.candidateId && !c.fallback) uniqueSelected++;
  }

  for (const taskId of holdoutIds) {
    const cid = chosen.get(taskId);
    if (!cid) continue;
    const trial = outcomeOf(taskId, cid);
    if (!trial) continue;
    const rec = trial.record;

    if (rec.fallbackUsed === true) fallbackUsedTrials++;
    if (rec.modelChangedInSession === true) modelChangesInSession++;

    const hasCacheTelemetry =
      rec.cost?.cacheReadTokens != null || rec.cost?.cacheWriteTokens != null;
    if (hasCacheTelemetry) cacheRecordsWithTelemetry++;
    else cacheRecordsWithoutTelemetry++;

    if (typeof rec.cost?.cacheReadTokens === 'number') cacheReadSum += rec.cost.cacheReadTokens;
    else cacheReadComplete = false;
    if (typeof rec.cost?.cacheWriteTokens === 'number') cacheWriteSum += rec.cost.cacheWriteTokens;
    else cacheWriteComplete = false;
    if (typeof rec.cost?.cacheMisses === 'number') cacheMissSum += rec.cost.cacheMisses;
    else cacheMissComplete = false;
    if (typeof rec.cost?.coldCacheRebuilds === 'number') coldRebuildSum += rec.cost.coldCacheRebuilds;
    else coldRebuildComplete = false;

    if (trial.success === null) continue;
    observed++;
    if (trial.success === 1) {
      successes++;
      if (typeof rec.timeToSuccessMs === 'number') successTimes.push(rec.timeToSuccessMs);
    } else {
      failures++;
    }
    if (trial.cost === null) missingCostTrials++;
    else totalCost += trial.cost;
  }

  const verifiedSuccessRate = successes + failures > 0 ? successes / (successes + failures) : null;
  const costMeasurementComplete = missingCostTrials === 0 && observed > 0;
  const costPerVerifiedSuccessUsd =
    successes > 0 && costMeasurementComplete ? totalCost / successes : null;

  const cacheTelemetry: WorkloadCacheTelemetry = {
    recordsWithTelemetry: cacheRecordsWithTelemetry,
    recordsWithoutTelemetry: cacheRecordsWithoutTelemetry,
    cacheReadTokens:
      observed > 0 && cacheReadComplete ? cacheReadSum : null,
    cacheWriteTokens:
      observed > 0 && cacheWriteComplete ? cacheWriteSum : null,
    cacheMisses:
      observed > 0 && cacheMissComplete ? cacheMissSum : null,
    coldCacheRebuilds:
      observed > 0 && coldRebuildComplete ? coldRebuildSum : null,
  };

  const compare = (baselineId: (taskId: string) => string | null): WorkloadLiftComparison | null => {
    const policyRates: number[] = [];
    const baselineRates: number[] = [];
    for (const taskId of holdoutIds) {
      const cid = chosen.get(taskId);
      if (!cid) continue;
      const p = outcomeOf(taskId, cid);
      if (!p || p.success === null) continue;
      const bId = baselineId(taskId);
      if (!bId) continue;
      const b = outcomeOf(taskId, bId);
      if (!b || b.success === null) continue;
      policyRates.push(p.success);
      baselineRates.push(b.success);
    }
    if (policyRates.length === 0) return null;
    const policyRate = policyRates.reduce((a, b) => a + b, 0) / policyRates.length;
    const baselineRate = baselineRates.reduce((a, b) => a + b, 0) / baselineRates.length;
    const ci = bootstrapPairedCI(policyRates, baselineRates, {
      samples: WORKLOAD_BOOTSTRAP_SAMPLES,
      seed: WORKLOAD_BOOTSTRAP_SEED,
      confidence: 0.95,
    });
    return {
      tasks: policyRates.length,
      policyRate,
      baselineRate,
      lift: policyRate - baselineRate,
      ciLo: Number.isFinite(ci.lo) ? ci.lo : null,
      ciHi: Number.isFinite(ci.hi) ? ci.hi : null,
    };
  };

  return {
    policy,
    available: observed > 0,
    tasks: holdoutIds.length,
    trials: holdoutIds.length,
    observedTrials: observed,
    unobservedTrials: holdoutIds.length - observed,
    verifiedSuccesses: successes,
    verifiedFailures: failures,
    verifiedSuccessRate,
    totalCostUsd: totalCost,
    costPerVerifiedSuccessUsd,
    missingCostTrials,
    costMeasurementComplete,
    cacheTelemetry,
    modelChangesInSession,
    fallbackUsedTrials,
    meanTimeToSuccessMs:
      successTimes.length > 0
        ? successTimes.reduce((a, b) => a + b, 0) / successTimes.length
        : null,
    uniqueSelectedTasks: uniqueSelected,
    selectionCoverage: holdoutIds.length > 0 ? uniqueSelected / holdoutIds.length : null,
    fallbackTrials,
    fallbackRate: holdoutIds.length > 0 ? fallbackTrials / holdoutIds.length : null,
    selectionCounts,
    liftVsBestFixedModel: bestFixedId ? compare(() => bestFixedId) : null,
    liftVsLegacyA3m: compare(legacyIdFor),
  };
}

function evidenceArray(
  evidence: WorkloadEvaluationInput['evidence']
): WorkloadEvidenceRecord[] {
  if (Array.isArray(evidence)) return evidence;
  if (evidence && typeof (evidence as { list?: unknown }).list === 'function') {
    return (evidence as { list(): WorkloadEvidenceRecord[] }).list();
  }
  return [];
}

/**
 * Evaluate routing policies on a verified coding-workload evidence set.
 *
 * Pure and deterministic for a given input (seeded split, seeded bootstrap).
 */
export async function evaluateWorkload(
  input: WorkloadEvaluationInput
): Promise<WorkloadEvaluationResult> {
  const holdoutFraction = input.holdoutFraction ?? 0.4;
  const splitSeed = input.splitSeed ?? 13;
  const nowMs = input.nowMs ?? Date.parse('2026-01-01T00:00:00.000Z');
  const nowIso = new Date(nowMs).toISOString();

  const tasksById = new Map(input.tasks.map((t) => [t.taskId, t]));

  // ---- validate + authenticate every evidence record ----
  const rejectedRecords: string[] = [];
  let duplicateRecords = 0;
  const seenKeys = new Set<string>();
  const trialIndex = new Map<string, EvidenceTrial>();
  const recordsByTask = new Map<string, WorkloadEvidenceRecord[]>();

  for (const record of evidenceArray(input.evidence)) {
    const contract = WORKLOAD_CONTRACTS.get(String(record?.contractId));
    if (!contract) {
      rejectedRecords.push(`${record?.recordId ?? '<unknown>'}: unknown contract ${record?.contractId}`);
      continue;
    }
    if (!PILOT_PROFILES.includes(contract.profile)) {
      rejectedRecords.push(
        `${record.recordId}: profile '${contract.profile}' is not part of the coding pilot`
      );
      continue;
    }
    if (!tasksById.has(record.taskId)) {
      rejectedRecords.push(`${record.recordId}: task '${record.taskId}' is not in the task set`);
      continue;
    }
    const errors = validateWorkloadEvidenceRecord(record, {
      contract,
      receiptSecret: input.receiptSecret,
    });
    if (errors.length > 0) {
      rejectedRecords.push(`${record.recordId}: ${errors.join('; ')}`);
      continue;
    }
    const key = `${record.taskId}|${candidateIdOf(record)}`;
    if (seenKeys.has(key)) {
      // The same task/candidate cannot be counted twice.
      duplicateRecords++;
      continue;
    }
    seenKeys.add(key);
    trialIndex.set(key, {
      success: outcomeToSuccess(record.taskOutcome),
      cost: typeof record.cost?.actualCostUsd === 'number' ? record.cost.actualCostUsd : null,
      record,
    });
    const arr = recordsByTask.get(record.taskId) ?? [];
    arr.push(record);
    recordsByTask.set(record.taskId, arr);
  }

  const outcomeOf = (taskId: string, candidateId: string): EvidenceTrial | null =>
    trialIndex.get(`${taskId}|${candidateId}`) ?? null;

  // ---- candidate pool ----
  const taskIdsWithEvidence = new Set(
    input.tasks
      .map((t) => t.taskId)
      .filter((id) => (recordsByTask.get(id) ?? []).length > 0)
  );
  let candidateIds: string[];
  if (input.candidates && input.candidates.length > 0) {
    candidateIds = [...new Set(input.candidates)].sort();
  } else {
    const byCand = new Map<string, number>();
    for (const record of evidenceArray(input.evidence)) {
      const key = `${record.taskId}|${candidateIdOf(record)}`;
      if (!trialIndex.has(key)) continue; // rejected/duplicate record
      const id = candidateIdOf(record);
      byCand.set(id, (byCand.get(id) ?? 0) + 1);
    }
    const required = taskIdsWithEvidence.size;
    candidateIds = [...byCand.entries()]
      .filter(([, n]) => n === required)
      .map(([id]) => id)
      .sort();
  }

  // ---- lock the holdout ----
  const split = splitTournamentHoldout(input.tasks, holdoutFraction, splitSeed);
  const trainingIds = split.training.map((t) => t.taskId).sort();
  const holdoutIds = split.holdoutIds;

  // ---- best fixed model, chosen on training tasks only ----
  let bestFixedId: string | null = null;
  let bestFixedRate = -1;
  for (const cid of candidateIds) {
    let s = 0;
    let n = 0;
    for (const taskId of trainingIds) {
      const t = outcomeOf(taskId, cid);
      if (!t || t.success === null) continue;
      n++;
      s += t.success;
    }
    const rate = n > 0 ? s / n : -1;
    if (rate > bestFixedRate) {
      bestFixedRate = rate;
      bestFixedId = cid;
    }
  }
  if (bestFixedRate < 0) bestFixedId = null;

  // ---- legacy selector ----
  const legacyChoiceFor = (taskId: string): string | null => {
    const task = tasksById.get(taskId);
    if (!task) return null;
    if (input.legacySelector) return input.legacySelector(task);
    return task.legacyChoice ?? null;
  };
  const legacyAvailable = holdoutIds.some((id) => legacyChoiceFor(id) !== null);

  // ---- memory challenger: training episodes come only from authenticated records ----
  const episodes = buildTrainingEpisodes(split.training, recordsByTask, nowIso);
  const memoryChoiceCache = new Map<string, string | null>();
  const memoryChoiceFor = (taskId: string): string | null => {
    if (memoryChoiceCache.has(taskId)) return memoryChoiceCache.get(taskId)!;
    const task = tasksById.get(taskId);
    let chosen: string | null = null;
    if (task?.taskSignature && episodes.length > 0 && candidateIds.length > 0) {
      const decision = selectWithMemoryChallenger({
        requestId: `workload-eval:${taskId}`,
        taskSignature: task.taskSignature,
        candidates: candidateIds.map((id) => {
          const at = id.lastIndexOf('@');
          const pm = id.slice(0, at).split('/');
          return {
            candidateId: id,
            provider: pm[0],
            model: pm.slice(1).join('/'),
            modelVersion: id.slice(at + 1),
            available: true,
            supportsTools: true,
            supportsMultimodal: true,
            supportsStreaming: true,
          };
        }),
        episodes,
        nowMs,
        constraints: { objective: 'verified_success' },
      });
      chosen = decision.backoff.shouldUseLegacy ? null : decision.selectedCandidate;
    }
    memoryChoiceCache.set(taskId, chosen);
    return chosen;
  };

  const choose = (policy: WorkloadEvalPolicy, taskId: string): PolicyTaskChoice => {
    switch (policy) {
      case 'legacy_a3m':
        return { candidateId: legacyChoiceFor(taskId), fallback: false };
      case 'best_fixed_model':
        return { candidateId: bestFixedId, fallback: false };
      case 'memory_challenger':
        return { candidateId: memoryChoiceFor(taskId), fallback: false };
      case 'memory_plus_fallback': {
        const mem = memoryChoiceFor(taskId);
        if (mem) return { candidateId: mem, fallback: false };
        const legacy = legacyChoiceFor(taskId);
        return { candidateId: legacy, fallback: legacy !== null };
      }
      case 'oracle':
      default: {
        let best: string | null = null;
        let bestSuccess = -1;
        for (const cid of candidateIds) {
          const t = outcomeOf(taskId, cid);
          if (!t || t.success === null) continue;
          if (t.success > bestSuccess) {
            bestSuccess = t.success;
            best = cid;
          }
        }
        return { candidateId: best, fallback: false };
      }
    }
  };

  const byPolicy = {} as Record<WorkloadEvalPolicy, WorkloadPolicyMetrics>;
  for (const policy of WORKLOAD_EVAL_POLICIES) {
    byPolicy[policy] = metricsFor(
      policy,
      holdoutIds,
      (taskId) => choose(policy, taskId),
      outcomeOf,
      bestFixedId,
      legacyChoiceFor
    );
  }
  byPolicy.legacy_a3m.available = legacyAvailable && byPolicy.legacy_a3m.observedTrials > 0;

  // ---- pre-registration ----
  const preregistration = input.preregistration ?? null;
  const preregistrationErrors =
    preregistration === null
      ? ['missing pre-registration']
      : validateWorkloadPreregistration(preregistration);

  // ---- gates ----
  const gates = evaluateWorkloadGates({
    holdoutIds,
    byPolicy,
    legacyAvailable,
    preregistration,
    preregistrationErrors,
  });

  return {
    schemaVersion: WORKLOAD_EVALUATION_SCHEMA_VERSION,
    splitSeed,
    holdoutFraction,
    preregistration,
    holdoutIds,
    trainingIds,
    candidates: candidateIds,
    rejectedRecords,
    duplicateRecords,
    byPolicy,
    gates,
  };
}

export interface WorkloadGateInput {
  holdoutIds: string[];
  byPolicy: Record<WorkloadEvalPolicy, WorkloadPolicyMetrics>;
  legacyAvailable: boolean;
  preregistration: WorkloadPreregistration | null;
  preregistrationErrors?: string[];
}

export function evaluateWorkloadGates(input: WorkloadGateInput): WorkloadGateResult {
  const { holdoutIds, byPolicy, preregistration, legacyAvailable } = input;
  const criteria: WorkloadGateCriterion[] = [];
  const add = (c: Omit<WorkloadGateCriterion, 'blocking'> & { blocking?: boolean }) =>
    criteria.push({ blocking: true, ...c });

  const preregErrors = input.preregistrationErrors ?? [];
  const preregValid = preregistration !== null && preregErrors.length === 0;

  add({
    name: 'preregistration',
    available: preregistration !== null,
    actual: preregValid ? preregistration!.hash : null,
    threshold: null,
    passed: preregValid,
    note: preregValid
      ? `registered at ${preregistration!.registeredAt} by ${preregistration!.registeredBy ?? 'unspecified'}`
      : preregistration === null
        ? 'no pre-registration supplied; primary success and cost criteria are undefined'
        : preregErrors.join('; '),
  });

  const memory = byPolicy.memory_challenger;
  const full = byPolicy.memory_plus_fallback;

  add({
    name: 'holdout_size',
    available: true,
    actual: holdoutIds.length,
    threshold: preregistration?.minHoldoutTasks ?? null,
    passed: preregistration !== null && holdoutIds.length >= preregistration.minHoldoutTasks,
  });

  add({
    name: 'memory_selection_coverage',
    available: memory.selectionCoverage != null,
    actual: memory.selectionCoverage,
    threshold: 0.5,
    passed: memory.selectionCoverage != null && memory.selectionCoverage >= 0.5,
    note: 'the memory policy must decide at least half of the holdout itself',
  });

  add({
    name: 'memory_verified_success_rate',
    available: memory.verifiedSuccessRate != null,
    actual: memory.verifiedSuccessRate,
    threshold: null,
    passed: memory.verifiedSuccessRate != null,
    note: 'measured on the tasks the memory policy decided itself',
  });

  const primary =
    preregistration?.primarySuccessMetric === 'lift_over_legacy_a3m'
      ? full.liftVsLegacyA3m
      : full.liftVsBestFixedModel;
  const primaryAvailable =
    preregistration !== null &&
    primary != null &&
    primary.lift != null &&
    primary.ciLo != null &&
    primary.ciHi != null;
  add({
    name: `primary_success:${preregistration?.primarySuccessMetric ?? 'unregistered'}`,
    available: primaryAvailable,
    actual: primary?.lift ?? null,
    threshold: preregistration?.minPrimaryLift ?? null,
    passed:
      primaryAvailable &&
      (primary!.lift ?? -Infinity) >= preregistration!.minPrimaryLift &&
      (primary!.ciLo ?? -Infinity) > preregistration!.minPrimaryLiftLowerBound,
    note: primaryAvailable
      ? `95% CI [${primary!.ciLo!.toFixed(4)}, ${primary!.ciHi!.toFixed(4)}]; lower bound must exceed ${preregistration!.minPrimaryLiftLowerBound}`
      : 'the primary comparison is unavailable',
  });

  // Cost: both sides must have complete cost measurement. A missing cost is
  // reported as unavailable, never treated as zero.
  const costAvailable =
    full.costMeasurementComplete &&
    byPolicy.best_fixed_model.costMeasurementComplete &&
    full.costPerVerifiedSuccessUsd != null &&
    byPolicy.best_fixed_model.costPerVerifiedSuccessUsd != null &&
    byPolicy.best_fixed_model.costPerVerifiedSuccessUsd > 0;
  const costRatio = costAvailable
    ? full.costPerVerifiedSuccessUsd! / byPolicy.best_fixed_model.costPerVerifiedSuccessUsd!
    : null;
  add({
    name: 'cost_per_verified_success_ratio_vs_best_fixed_model',
    available: costAvailable,
    actual: costRatio,
    threshold: preregistration?.maxCostRatioVsBestFixedModel ?? null,
    passed:
      preregistration !== null &&
      costRatio != null &&
      costRatio <= preregistration.maxCostRatioVsBestFixedModel,
    note:
      (costAvailable
        ? 'unverified outcomes are excluded from the verified-success denominator'
        : `cost unavailable: memory missing cost on ${full.missingCostTrials} trial(s), best fixed model missing cost on ${byPolicy.best_fixed_model.missingCostTrials} trial(s)`) +
      `; cache telemetry: memory ${full.cacheTelemetry.recordsWithoutTelemetry === 0 ? 'available' : 'unavailable'}`,
  });

  const legacyLift = full.liftVsLegacyA3m;
  add({
    name: 'lift_vs_legacy_a3m',
    available: legacyLift != null && legacyLift.lift != null,
    actual: legacyLift?.lift ?? null,
    threshold: preregistration?.minPrimaryLift ?? null,
    passed:
      preregistration !== null &&
      legacyLift != null &&
      legacyLift.lift != null &&
      (legacyLift.ciLo ?? -Infinity) > preregistration.minPrimaryLiftLowerBound,
    note: !legacyAvailable
      ? 'the legacy selector was not supplied, so the production comparator was not evaluated'
      : legacyLift
        ? `full-workload comparison; 95% CI [${legacyLift.ciLo?.toFixed(4)}, ${legacyLift.ciHi?.toFixed(4)}]`
        : undefined,
  });

  const insufficient =
    !preregValid ||
    holdoutIds.length < (preregistration?.minHoldoutTasks ?? Number.POSITIVE_INFINITY) ||
    memory.selectionCoverage == null ||
    memory.selectionCoverage < 0.5 ||
    !primaryAvailable ||
    !costAvailable;

  const passed = !insufficient && criteria.every((c) => !c.blocking || !c.available || c.passed);
  const legacyCriterion = criteria.find((c) => c.name === 'lift_vs_legacy_a3m');
  const legacyEvaluatedAndPassed =
    !!legacyCriterion && legacyCriterion.available && legacyCriterion.passed;

  return {
    verdict: insufficient ? 'insufficient_evidence' : passed ? 'pass' : 'fail',
    passed,
    canaryAllowed: passed && legacyEvaluatedAndPassed,
    activationAllowed: false,
    criteria,
  };
}

/**
 * Estimate the cost of running a workload evaluation before spending anything.
 * Returns null when the per-task cost is unknown.
 */
export function estimateWorkloadCost(
  taskCount: number,
  candidatesPerTask: number,
  averageCostPerCallUsd: number | null
): number | null {
  if (averageCostPerCallUsd == null || !Number.isFinite(averageCostPerCallUsd)) return null;
  if (taskCount <= 0 || candidatesPerTask <= 0) return 0;
  return taskCount * candidatesPerTask * averageCostPerCallUsd;
}
