/**
 * Apply one learning event to posterior / ecological state.
 *
 * Attribution rules:
 * - an ATTEMPT affects transport, latency and cost only;
 * - only a VERIFICATION (independent evaluator) affects task quality;
 * - "unverified" is not a failure and updates nothing;
 * - duplicates are ignored by eventId.
 */

import type { LearningEvent } from './eventLedger';
import { PosteriorStore, candidateIdentity, posteriorKey } from '../decision/posteriorStore';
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
  const key = candidateKey(e);

  switch (e.type) {
    case 'attempt_finished': {
      if (!key || !e.transportOutcome) return { status: 'not_learnable' };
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
      if (e.verifierScore == null || !Number.isFinite(e.verifierScore)) return { status: 'not_learnable' };
      const score = Math.min(1, Math.max(0, e.verifierScore));
      targets.store.updateQualityScore(key, score, {
        nowMs,
        evidenceSource: e.verifierId ?? 'verifier',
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
