/**
 * Direct estimation of independently verified task success (ADR-011).
 *
 * The decision policy should estimate the probability of completing a task
 * ("P(verified success)"), not merely score how appropriate a model looks for a
 * prompt. This module estimates that probability directly from task-level
 * outcomes and keeps every other dimension separate:
 *
 *   - `success` / `failure` come ONLY from verified task outcomes (signed
 *     verifier receipts); unverified outcomes are not used.
 *   - Transport reliability, response usability, cost, latency and freshness
 *     are reported separately and are NEVER multiplied into the success
 *     probability (ADR-011 decision 2.3 forbids assuming independence without a
 *     calibration study).
 *
 * Evidence hierarchy (hierarchical shrinkage for sparse niches):
 *
 *   1. exact      candidate + task family
 *   2. candidate  this candidate across all task families
 *   3. broad_prior task family across all candidates
 *   4. unavailable nothing known -> point/bounds are null
 *
 * A `broad_prior` is explicitly labelled and is not customer-specific proof.
 * Exact candidate versions are separate keys (`provider/model@version`), so
 * unknown versions (`@unknown`) never inherit a known version's reputation.
 */

import { validateWorkloadEvidenceRecord, type WorkloadEvidenceRecord } from './workloadLedger';
import {
  CODING_WORKLOAD_CONTRACT,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
  type TaskOutcomeContract,
} from '../evaluation/workloadContract';

export const TASK_SUCCESS_ESTIMATOR_SCHEMA_VERSION = 'task-success-estimator-v1';

const Z_90 = 1.6448536269514722;
const UNKNOWN_MODEL_VERSION = 'unknown';

const CONTRACTS: Map<string, TaskOutcomeContract> = new Map([
  [CODING_WORKLOAD_CONTRACT.contractId, CODING_WORKLOAD_CONTRACT],
  [STRUCTURED_TOOL_WORKLOAD_CONTRACT.contractId, STRUCTURED_TOOL_WORKLOAD_CONTRACT],
]);

export interface TaskSuccessObservation {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  /** Task family / niche the outcome belongs to (e.g. `coding`). */
  taskFamily: string;
  outcome: 'success' | 'failure';
  verifierId: string;
  verifierVersion: string;
  timestamp: string;
  recordId?: string;
}

export type TaskSuccessEvidenceLevel = 'exact' | 'candidate' | 'broad_prior' | 'unavailable';

export interface TaskSuccessEstimate {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  taskFamily: string;
  /** True only when an exact version is known (not `unknown`). */
  modelVersionKnown: boolean;
  point: number | null;
  lowerBound: number | null;
  upperBound: number | null;
  /** Which level of the evidence hierarchy produced this estimate. */
  evidenceLevel: TaskSuccessEvidenceLevel;
  /** True when the estimate relies on a task-family prior over other candidates. */
  usesBroadPrior: boolean;
  /** Exact candidate + family counts. */
  exact: { successes: number; failures: number };
  /** Candidate-level counts across all task families. */
  candidate: { successes: number; failures: number };
  /** Task-family counts across all candidates. */
  family: { successes: number; failures: number };
  /** Beta posterior parameters after shrinkage. */
  alpha: number;
  beta: number;
  latestObservationAt: string | null;
}

export interface TaskSuccessEstimatorOptions {
  /** Candidate ids to estimate (observed candidates are always included). */
  candidates?: string[];
  /** Task family to estimate for each candidate (default `coding`). */
  taskFamily?: string;
  /**
   * Strength (pseudo-counts) of the family prior blended into exact evidence.
   * Default 4.
   */
  priorWeight?: number;
}

export interface TaskSuccessEvidenceExtraction {
  observations: TaskSuccessObservation[];
  rejected: { recordId: string; reasons: string[] }[];
  unverified: number;
}

/**
 * Convert authenticated workload evidence records into success/failure
 * observations. Unverified records and records with invalid receipts are
 * excluded.
 */
export function observationsFromWorkloadEvidence(
  records: WorkloadEvidenceRecord[],
  options: { receiptSecret: string; taskFamily?: string }
): TaskSuccessEvidenceExtraction {
  if (!options.receiptSecret) {
    throw new Error('A receipt secret is required to authenticate workload evidence');
  }
  const observations: TaskSuccessObservation[] = [];
  const rejected: { recordId: string; reasons: string[] }[] = [];
  let unverified = 0;

  for (const record of records) {
    const contract = CONTRACTS.get(String(record?.contractId));
    if (!contract) {
      rejected.push({
        recordId: String(record?.recordId ?? '<unknown>'),
        reasons: [`unknown contract ${String(record?.contractId)}`],
      });
      continue;
    }
    const errors = validateWorkloadEvidenceRecord(record, {
      contract,
      receiptSecret: options.receiptSecret,
    });
    if (errors.length > 0) {
      rejected.push({ recordId: String(record.recordId ?? '<unknown>'), reasons: errors });
      continue;
    }
    if (record.taskOutcome === 'unverified' || record.taskOutcome === 'partial') {
      unverified++;
      continue;
    }
    observations.push({
      candidateId: `${record.provider}/${record.model}@${record.modelVersion}`,
      provider: record.provider,
      model: record.model,
      modelVersion: record.modelVersion,
      taskFamily: options.taskFamily ?? record.profile ?? 'coding',
      outcome: record.taskOutcome === 'success' ? 'success' : 'failure',
      verifierId: record.verification.verifierId,
      verifierVersion: record.verification.verifierVersion,
      timestamp: record.verification.timestamp ?? record.timestamp,
      recordId: record.recordId,
    });
  }

  return { observations, rejected, unverified };
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function betaBounds(alpha: number, beta: number): { point: number; lowerBound: number; upperBound: number } {
  const total = alpha + beta;
  const point = alpha / total;
  const sd = Math.sqrt((alpha * beta) / (total * total * (total + 1)));
  return {
    point,
    lowerBound: clamp01(point - Z_90 * sd),
    upperBound: clamp01(point + Z_90 * sd),
  };
}

function latestTimestamp(observations: TaskSuccessObservation[]): string | null {
  let latest = -Infinity;
  let value: string | null = null;
  for (const o of observations) {
    const ts = Date.parse(o.timestamp);
    if (!Number.isNaN(ts) && ts > latest) {
      latest = ts;
      value = o.timestamp;
    }
  }
  return value;
}

/**
 * Estimate verified task success for each candidate with hierarchical shrinkage.
 *
 * Deterministic for a given observation set.
 */
export function estimateTaskSuccess(
  observations: TaskSuccessObservation[],
  options: TaskSuccessEstimatorOptions = {}
): TaskSuccessEstimate[] {
  const family = options.taskFamily ?? 'coding';
  const priorWeight = options.priorWeight ?? 4;

  const count = (pred: (o: TaskSuccessObservation) => boolean) => {
    let successes = 0;
    let failures = 0;
    for (const o of observations) {
      if (!pred(o)) continue;
      if (o.outcome === 'success') successes++;
      else failures++;
    }
    return { successes, failures };
  };

  const candidateIds = [
    ...new Set([
      ...observations.map((o) => o.candidateId),
      ...(options.candidates ?? []),
    ]),
  ].sort();

  const familyCounts = count((o) => o.taskFamily === family);

  return candidateIds.map((candidateId) => {
    const first = observations.find((o) => o.candidateId === candidateId);
    const [provider, rest] = candidateId.split('/');
    const at = rest ? rest.lastIndexOf('@') : -1;
    const model = rest && at >= 0 ? rest.slice(0, at) : rest ?? 'unknown';
    const modelVersion =
      rest && at >= 0 ? rest.slice(at + 1) : first?.modelVersion ?? UNKNOWN_MODEL_VERSION;
    const modelVersionKnown = modelVersion !== UNKNOWN_MODEL_VERSION;

    const exactCounts = count((o) => o.candidateId === candidateId && o.taskFamily === family);
    const candidateCounts = count((o) => o.candidateId === candidateId);
    const exactSamples = exactCounts.successes + exactCounts.failures;

    const exactObs = observations.filter(
      (o) => o.candidateId === candidateId && o.taskFamily === family
    );
    const candidateObs = observations.filter((o) => o.candidateId === candidateId);
    const familyObs = observations.filter((o) => o.taskFamily === family);

    const base = {
      candidateId,
      provider: first?.provider ?? provider ?? 'unknown',
      model: first?.model ?? model,
      modelVersion,
      taskFamily: family,
      modelVersionKnown,
      exact: exactCounts,
      candidate: candidateCounts,
      family: familyCounts,
    };

    // 1. exact candidate + family evidence: blend a family prior (weight
    //    priorWeight) into the exact counts.
    if (exactSamples > 0) {
      const priorMean =
        familyCounts.successes + familyCounts.failures > 0
          ? (1 + familyCounts.successes) / (2 + familyCounts.successes + familyCounts.failures)
          : 0.5;
      const alpha = 1 + priorWeight * priorMean + exactCounts.successes;
      const betaP = 1 + priorWeight * (1 - priorMean) + exactCounts.failures;
      const b = betaBounds(alpha, betaP);
      return {
        ...base,
        point: b.point,
        lowerBound: b.lowerBound,
        upperBound: b.upperBound,
        evidenceLevel: 'exact' as const,
        usesBroadPrior: false,
        alpha,
        beta: betaP,
        latestObservationAt: latestTimestamp(exactObs),
      };
    }

    // 2. candidate-level evidence across all families
    if (candidateCounts.successes + candidateCounts.failures > 0) {
      const alpha = 1 + candidateCounts.successes;
      const betaP = 1 + candidateCounts.failures;
      const b = betaBounds(alpha, betaP);
      return {
        ...base,
        point: b.point,
        lowerBound: b.lowerBound,
        upperBound: b.upperBound,
        evidenceLevel: 'candidate' as const,
        usesBroadPrior: false,
        alpha,
        beta: betaP,
        latestObservationAt: latestTimestamp(candidateObs),
      };
    }

    // 3. task-family prior over other candidates: labelled broad prior only
    if (familyCounts.successes + familyCounts.failures > 0) {
      const alpha = 1 + familyCounts.successes;
      const betaP = 1 + familyCounts.failures;
      const b = betaBounds(alpha, betaP);
      return {
        ...base,
        point: b.point,
        lowerBound: b.lowerBound,
        upperBound: b.upperBound,
        evidenceLevel: 'broad_prior' as const,
        usesBroadPrior: true,
        alpha,
        beta: betaP,
        latestObservationAt: latestTimestamp(familyObs),
      };
    }

    // 4. nothing known
    return {
      ...base,
      point: null,
      lowerBound: null,
      upperBound: null,
      evidenceLevel: 'unavailable' as const,
      usesBroadPrior: false,
      alpha: 1,
      beta: 1,
      latestObservationAt: null,
    };
  });
}

/**
 * Estimate the probability of verified task success for one candidate, or null
 * when there is no evidence at all.
 */
export function estimateCandidateSuccess(
  observations: TaskSuccessObservation[],
  candidateId: string,
  options: TaskSuccessEstimatorOptions = {}
): TaskSuccessEstimate {
  const all = estimateTaskSuccess(observations, {
    ...options,
    candidates: [...(options.candidates ?? []), candidateId],
  });
  return (
    all.find((e) => e.candidateId === candidateId) ?? {
      candidateId,
      provider: 'unknown',
      model: 'unknown',
      modelVersion: UNKNOWN_MODEL_VERSION,
      taskFamily: options.taskFamily ?? 'coding',
      modelVersionKnown: false,
      point: null,
      lowerBound: null,
      upperBound: null,
      evidenceLevel: 'unavailable',
      usesBroadPrior: false,
      exact: { successes: 0, failures: 0 },
      candidate: { successes: 0, failures: 0 },
      family: { successes: 0, failures: 0 },
      alpha: 1,
      beta: 1,
      latestObservationAt: null,
    }
  );
}

export interface WorkloadSuccessEstimates {
  /**
   * Estimated verified-success probability per candidate. Uses the 90% lower
   * bound from the hierarchical estimator (conservative), or null when the
   * candidate has no evidence at all.
   */
  estimates: Record<string, number | null>;
  /** Full estimates, including evidence level and counts. */
  details: TaskSuccessEstimate[];
  rejected: { recordId: string; reasons: string[] }[];
  unverified: number;
}

/**
 * Derive per-candidate success estimates directly from authenticated workload
 * evidence records: validates each record (signed verifier receipt), drops
 * unverified outcomes, estimates hierarchical task success, and returns a
 * DecisionInput-compatible `successEstimates` map.
 */
export function successEstimatesFromWorkloadEvidence(
  records: WorkloadEvidenceRecord[],
  options: {
    receiptSecret: string;
    candidates?: string[];
    taskFamily?: string;
    priorWeight?: number;
  }
): WorkloadSuccessEstimates {
  const { observations, rejected, unverified } = observationsFromWorkloadEvidence(records, {
    receiptSecret: options.receiptSecret,
    taskFamily: options.taskFamily,
  });
  const details = estimateTaskSuccess(observations, {
    candidates: options.candidates,
    taskFamily: options.taskFamily,
    priorWeight: options.priorWeight,
  });
  const estimates: Record<string, number | null> = {};
  for (const d of details) {
    // A broad prior is not evidence about this candidate; only exact or
    // candidate-level evidence yields a usable probability.
    const usable =
      d.evidenceLevel === 'exact' || d.evidenceLevel === 'candidate' ? d.lowerBound : null;
    estimates[d.candidateId] = usable;
  }
  return { estimates, details, rejected, unverified };
}
