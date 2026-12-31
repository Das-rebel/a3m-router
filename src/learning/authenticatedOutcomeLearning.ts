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

    const success = record.taskOutcome === 'success';
    const receiptId = record.verification?.receiptId ?? record.receipt?.receiptId ?? null;
    const receiptDigest = record.verification?.receiptDigest ?? null;
    const references = [receiptId, receiptDigest].filter(
      (v): v is string => typeof v === 'string' && v.length > 0
    );

    const event: LearningEvent = {
      eventId: `authenticated:${record.recordId}:verification`,
      requestId: `workload:${record.taskId}:${record.trajectoryId ?? 'legacy'}`,
      workflowId: `workload:${record.taskId}`,
      attemptId: record.recordId,
      type: 'verification_completed',
      eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
      taskNiche: { coding: 1 },
      featureSchemaVersion: 'workload-coding-pilot-v1',
      provider: record.provider,
      model: record.model,
      modelVersion: record.modelVersion,
      ...(record.modelVersionSource
        ? { modelVersionSource: record.modelVersionSource }
        : {}),
      taskOutcome: record.taskOutcome,
      verifierId: record.verification.verifierId,
      verifierVersion: record.verification.verifierVersion,
      verifierKind: 'deterministic',
      verifierScore: success ? 1 : 0,
      verifierReliability: 1,
      verifierReliabilityReason: 'signed verifier receipt authenticated',
      evidenceType: 'deterministic',
      evidenceStatus: 'observed',
      evidenceProvenance: 'signed-verifier-receipt',
      ...(references.length > 0 ? { evidenceReferences: references } : {}),
      decisionPolicyVersion: policyVersion,
      timestamp: record.verification?.timestamp ?? record.timestamp,
    };

    const eventErrors = validateLearningEvent(event);
    if (eventErrors.length > 0) {
      rejected.push({
        recordId: record.recordId,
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
