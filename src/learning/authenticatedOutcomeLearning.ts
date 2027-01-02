/**
 * Durable posterior learning from authenticated outcomes (ADR-011).
 *
 * The Monte Carlo policy must learn from real, authenticated evidence rather
 * than a process-local prior. This bridge converts workload evidence records
 * that carry a valid signed verifier receipt into deterministic `LearningEvent`s
 * and applies them to a `LearningProjection`; the projection's state is
 * exportable/importable for durable snapshots.
 *
 * Rules:
 *   - Only records that pass `validateWorkloadEvidenceRecord` with the receipt
 *     secret can produce learning events.
 *   - `unverified` outcomes produce no event (no learning from missing
 *     evidence).
 *   - Each event has a deterministic `eventId` derived from the record id, so
 *     re-applying the same evidence is a no-op (duplicate), making replay safe.
 *   - Evidence status is `observed`; verifier identity/version come from the
 *     signed receipt, and the reliability weight is 1 because the receipt was
 *     authenticated by the trusted verifier policy.
 *
 * No prompt or completion content is ever stored.
 */

import { createStrategyRunId, createTaskRunId } from './executionIdentity';
import {
  LEARNING_EVENT_SCHEMA_VERSION,
  validateLearningEvent,
  type LearningEvent,
} from './eventLedger';
import {
  validateWorkloadEvidenceRecord,
  type WorkloadEvidenceRecord,
} from './workloadLedger';
import {
  CODING_WORKLOAD_CONTRACT,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
  type TaskOutcomeContract,
} from '../evaluation/workloadContract';
import type { LearningProjection } from './learningProjection';
import type { ApplyResult } from './posteriorUpdater';

export const AUTHENTICATED_OUTCOME_SCHEMA_VERSION = 'authenticated-outcome-learning-v1';

const CONTRACTS: Map<string, TaskOutcomeContract> = new Map([
  [CODING_WORKLOAD_CONTRACT.contractId, CODING_WORKLOAD_CONTRACT],
  [STRUCTURED_TOOL_WORKLOAD_CONTRACT.contractId, STRUCTURED_TOOL_WORKLOAD_CONTRACT],
]);

export interface AuthenticatedOutcomeLearningOptions {
  /** Secret used to authenticate verifier receipts. */
  receiptSecret: string;
  /** Decision policy version recorded on the generated events. */
  decisionPolicyVersion?: string;
  /**
   * Measurement reliability of the verifier for the property it tests,
   * 0..1. This is separate from receipt authenticity: an HMAC proves the
   * receipt came from the trusted runner, it does not prove the test suite
   * measures actual task completion. Defaults to 1 for the deterministic
   * coding contract, and must be lowered for less direct verifiers.
   */
  verifierReliability?: number;
}

export interface RejectedEvidence {
  recordId: string;
  reasons: string[];
}

export interface AuthenticatedLearningExtraction {
  events: LearningEvent[];
  rejected: RejectedEvidence[];
  /** Records that were authentic but had an `unverified` outcome (no event). */
  unverified: number;
}

export interface AuthenticatedLearningApplication extends AuthenticatedLearningExtraction {
  applied: number;
  duplicates: number;
  notLearnable: number;
  invalid: number;
  results: { recordId: string; status: ApplyResult['status']; detail?: string }[];
}

/**
 * Turn authenticated workload evidence records into deterministic LearningEvents.
 */
export function learningEventsFromWorkloadEvidence(
  records: WorkloadEvidenceRecord[],
  options: AuthenticatedOutcomeLearningOptions
): AuthenticatedLearningExtraction {
  if (!options.receiptSecret) {
    throw new Error('A receipt secret is required to authenticate workload evidence');
  }
  const events: LearningEvent[] = [];
  const rejected: RejectedEvidence[] = [];
  let unverified = 0;
  const policyVersion =
    options.decisionPolicyVersion ?? 'workload-coding-pilot-v1';

  // 1. Validate every record first (receipt authenticity + contract).
  const validRecords: WorkloadEvidenceRecord[] = [];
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
      rejected.push({
        recordId: String(record.recordId ?? '<unknown>'),
        reasons: errors,
      });
      continue;
    }
    if (record.taskOutcome === 'unverified') {
      unverified++;
      continue;
    }
    validRecords.push(record);
  }

  // 2. Group request-level records into candidate-task trajectories.
  //
  //    One candidate-task trajectory = ONE task-quality observation, no matter
  //    how many provider requests/retries it contains. Counting each request
  //    would turn four retries of one task into four independent successes and
  //    inflate the effective sample size. (The four attempts remain in the
  //    workload evidence ledger for transport, latency, cost and debugging.)
  const byTrajectory = new Map<string, WorkloadEvidenceRecord[]>();
  for (const record of validRecords) {
    const key = `${record.taskId}\u0000${record.trajectoryId ?? 'legacy'}`;
    const arr = byTrajectory.get(key) ?? [];
    arr.push(record);
    byTrajectory.set(key, arr);
  }

  // 3. Emit one deterministic verification event per trajectory.
  const trajectoryKeys = [...byTrajectory.keys()].sort();
  for (const key of trajectoryKeys) {
    const group = byTrajectory.get(key)!;
    const candidateIds = new Set(
      group.map((r) => `${r.provider}/${r.model}@${r.modelVersion}`)
    );
    if (candidateIds.size > 1) {
      for (const r of group) {
        rejected.push({
          recordId: r.recordId,
          reasons: ['trajectory mixes different candidates'],
        });
      }
      continue;
    }
    const outcomes = new Set(group.map((r) => r.taskOutcome));
    if (outcomes.size > 1) {
      for (const r of group) {
        rejected.push({
          recordId: r.recordId,
          reasons: ['contradictory task outcomes within one trajectory'],
        });
      }
      continue;
    }

    const first = group[0];
    const success = first.taskOutcome === 'success';
    const trajectoryId = first.trajectoryId ?? 'legacy';
    const receiptId = first.verification?.receiptId ?? first.receipt?.receiptId ?? null;
    const receiptDigest = first.verification?.receiptDigest ?? null;
    const references = [
      receiptId,
      receiptDigest,
      ...group.map((r) => r.recordId).sort(),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0);

    // The latest verification timestamp among the trajectory's records.
    let timestamp = first.verification?.timestamp ?? first.timestamp;
    for (const r of group) {
      const t = r.verification?.timestamp ?? r.timestamp;
      if (Date.parse(t) > Date.parse(timestamp)) timestamp = t;
    }

    const event: LearningEvent = {
      eventId: `authenticated:trajectory:${first.taskId}:${trajectoryId}:verification`,
      requestId: `workload:${first.taskId}:${trajectoryId}`,
      workflowId: `workload:${first.taskId}`,
      // Hierarchical execution identity (ADR-013).
      taskRunId: createTaskRunId(first.taskId),
      strategyRunId: createStrategyRunId(
        createTaskRunId(first.taskId),
        policyVersion,
        `${first.provider}/${first.model}@${first.modelVersion}`
      ),
      attemptId: `trajectory:${first.taskId}:${trajectoryId}`,
      type: 'verification_completed',
      eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
      taskNiche: { coding: 1 },
      featureSchemaVersion: 'workload-coding-pilot-v1',
      provider: first.provider,
      model: first.model,
      modelVersion: first.modelVersion,
      ...(first.modelVersionSource
        ? { modelVersionSource: first.modelVersionSource }
        : {}),
      taskOutcome: first.taskOutcome,
      verifierId: first.verification.verifierId,
      verifierVersion: first.verification.verifierVersion,
      verifierKind: 'deterministic',
      verifierScore: success ? 1 : 0,
      verifierReliability:
        typeof options.verifierReliability === 'number' &&
        Number.isFinite(options.verifierReliability)
          ? Math.min(1, Math.max(0, options.verifierReliability))
          : 1,
      verifierReliabilityReason: 'signed verifier receipt authenticated',
      evidenceType: 'deterministic',
      evidenceStatus: 'observed',
      evidenceProvenance: 'signed-verifier-receipt',
      ...(references.length > 0 ? { evidenceReferences: references } : {}),
      decisionPolicyVersion: policyVersion,
      timestamp,
    };

    const eventErrors = validateLearningEvent(event);
    if (eventErrors.length > 0) {
      rejected.push({
        recordId: first.recordId,
        reasons: eventErrors.map((e) => `event.${e}`),
      });
      continue;
    }
    events.push(event);
  }

  return { events, rejected, unverified };
}

/**
 * Apply authenticated workload evidence to a learning projection.
 *
 * Deterministic and idempotent: applying the same records twice yields
 * `duplicates` on the second pass and no further posterior updates.
 */
export function applyAuthenticatedOutcomeLearning(
  projection: LearningProjection,
  records: WorkloadEvidenceRecord[],
  options: AuthenticatedOutcomeLearningOptions
): AuthenticatedLearningApplication {
  const extraction = learningEventsFromWorkloadEvidence(records, options);
  let applied = 0;
  let duplicates = 0;
  let notLearnable = 0;
  let invalid = 0;
  const results: { recordId: string; status: ApplyResult['status']; detail?: string }[] = [];

  for (const event of extraction.events) {
    const result = projection.apply(event);
    if (result.status === 'applied') applied++;
    else if (result.status === 'duplicate') duplicates++;
    else if (result.status === 'not_learnable') notLearnable++;
    else invalid++;
    results.push({
      recordId: event.attemptId ?? event.eventId,
      status: result.status,
      ...(result.detail ? { detail: result.detail } : {}),
    });
  }

  return {
    ...extraction,
    applied,
    duplicates,
    notLearnable,
    invalid,
    results,
  };
}

/**
 * Serializable snapshot of a learning projection's posterior state.
 * Restore with `restoreLearningProjectionState`.
 */
export function exportLearningProjectionState(
  projection: LearningProjection
): ReturnType<LearningProjection['exportState']> {
  return projection.exportState();
}

/**
 * Restore a snapshot into a projection (rejecting an unknown schema version).
 * Returns the number of restored posterior entries.
 */
export function restoreLearningProjectionState(
  projection: LearningProjection,
  state: ReturnType<LearningProjection['exportState']>
): number {
  return projection.store.importState(state);
}
