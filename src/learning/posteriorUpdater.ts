/**
 * Apply one learning event to posterior / ecological state.
 *
 * Attribution rules:
 * - an ATTEMPT affects transport, latency and cost only;
 * - only a VERIFICATION (independent evaluator) affects task quality;
 * - "unverified" is not a failure and updates nothing;
 * - duplicates are ignored by eventId.
 */

import { isQualityBearingEvidenceType, type LearningEvent } from './eventLedger';
import { PosteriorStore, posteriorKey } from '../decision/posteriorStore';
import { candidateIdentity } from '../identity/candidateIdentity';
import { dominantNiche } from '../decision/monteCarloEngine';
import type { EcologicalMemory } from '../ecology/ecologicalMemory';

export interface LearningTargets {
  store: PosteriorStore;
  ecology?: EcologicalMemory;
}

export type ApplyStatus = 'applied' | 'duplicate' | 'not_learnable' | 'invalid';

export interface ApplyResult {
  status: ApplyStatus;
  detail?: string;
}

export function candidateKey(e: LearningEvent): string | null {
  if (!e.provider || !e.model || !e.modelVersion) return null;
  return posteriorKey(candidateIdentity(e.provider, e.model, e.modelVersion), dominantNiche(e.taskNiche ?? {}));
}

/**
 * Evidence statuses that must NOT move a posterior.
 *
 * They are retained in the ledger (contradictions and history are never
 * erased), but a stale, superseded or contested claim must not silently count
 * as current evidence. Unknown/unverified evidence is already not learnable.
 */
export const WITHHELD_EVIDENCE_STATUSES = ['contested', 'stale', 'superseded'] as const;

export function isWithheldEvidence(e: LearningEvent): boolean {
  return (
    e.evidenceStatus != null &&
    (WITHHELD_EVIDENCE_STATUSES as readonly string[]).includes(e.evidenceStatus)
  );
}

/**
 * Reliability weight for a verification: the explicit verifier reliability
 * when supplied (clamped to [0,1]), otherwise 1 (fully weighted) for backward
 * compatibility with historical events that predate the field.
 */
export function verificationWeight(e: LearningEvent): number {
  if (e.verifierReliability == null) return 1;
  if (!Number.isFinite(e.verifierReliability)) return 0;
  return Math.min(1, Math.max(0, e.verifierReliability));
}

/**
 * @param seen event ids already applied (mutated on success)
 * @param nowMs injected clock for deterministic replay
 */
export function applyLearningEvent(
  e: LearningEvent,
  targets: LearningTargets,
  seen: Set<string>,
  nowMs: number = Date.parse(e.timestamp) || 0
): ApplyResult {
  if (!e || typeof e.eventId !== 'string' || !e.eventId) return { status: 'invalid' };
  if (seen.has(e.eventId)) return { status: 'duplicate' };
  if (isWithheldEvidence(e)) return { status: 'not_learnable', detail: `evidence_${e.evidenceStatus}` };
  const key = candidateKey(e);

  switch (e.type) {
    case 'attempt_finished': {
      if (!key || !e.transportOutcome) return { status: 'not_learnable' };
      // Unknown transport is missing evidence, not failure: never count it as a loss.
      if (e.transportOutcome === 'unknown') {
        return { status: 'not_learnable', detail: 'unknown_transport_outcome' };
      }
      const t = e.transportOutcome;
      const success = t === 'success';
      targets.store.updateTransport(key, success, { nowMs, evidenceSource: 'transport' });
      if (e.latencyMs != null && Number.isFinite(e.latencyMs)) targets.store.updateLatency(key, e.latencyMs, nowMs);
      if (e.actualCost != null && Number.isFinite(e.actualCost)) targets.store.updateCost(key, e.actualCost, nowMs);
      seen.add(e.eventId);
      return { status: 'applied' };
    }
    case 'verification_completed': {
      if (!key) return { status: 'not_learnable' };
      if (e.taskOutcome === 'unverified' || e.taskOutcome == null) return { status: 'not_learnable' };
      // Typed evidence: response-contract validity (schema), transport and
      // usability evidence must never move the task-quality posterior.
      if (e.evidenceType !== undefined && !isQualityBearingEvidenceType(e.evidenceType)) {
        return {
          status: 'not_learnable',
          detail: `evidence_type_${e.evidenceType}_is_not_task_quality`,
        };
      }
      if (e.verifierScore == null || !Number.isFinite(e.verifierScore)) return { status: 'not_learnable' };
      const score = Math.min(1, Math.max(0, e.verifierScore));
      const weight = verificationWeight(e);
      if (!(weight > 0)) return { status: 'not_learnable', detail: 'zero_verifier_reliability' };
      const verifierSource = e.verifierId
        ? e.verifierVersion
          ? `${e.verifierId}@${e.verifierVersion}`
          : e.verifierId
        : 'verifier';
      targets.store.updateQualityScore(key, score, {
        nowMs,
        weight,
        evidenceSource: verifierSource,
      });
      if (targets.ecology) {
        const niche = dominantNiche(e.taskNiche ?? {});
        targets.ecology.recordVerified(
          { niche, provider: e.provider!, model: e.model!, modelVersion: e.modelVersion! },
          // stimulus: difficulty proxy from the niche mixture; documented default
          Math.max(1e-6, e.posteriorUncertainty ?? 0.5),
          score,
          nowMs
        );
      }
      seen.add(e.eventId);
      return { status: 'applied' };
    }
    default:
      return { status: 'not_learnable' };
  }
}
