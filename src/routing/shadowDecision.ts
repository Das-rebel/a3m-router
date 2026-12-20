/**
 * Shadow decision recording for the adaptive engine.
 *
 * Shadow mode evaluates the new policy and records its recommendation while
 * the LEGACY decision remains authoritative. The wrapper in advancedRouter
 * returns the legacy RouteDecision untouched; nothing here can change the
 * selected model.
 *
 * Records contain candidate ids and utility diagnostics only: no prompt text,
 * no credentials.
 */

import { deriveTaskContext } from '../intelligence/taskContext';
import { PosteriorStore } from '../decision/posteriorStore';
import { runMonteCarlo } from '../decision/monteCarloEngine';
import { hashSeed } from '../decision/seededRandom';
import type { Candidate } from '../decision/candidateEligibility';
import {
  buildShadowRecord,
  InMemoryShadowSink,
  JsonlShadowSink,
  type ShadowRecord,
  type ShadowSink,
} from '../decision/shadowRecorder';

export type DecisionEngineMode = 'legacy' | 'shadow' | 'canary' | 'adaptive';

/**
 * Validated rollout mode. Unknown or malformed values fail SAFE to legacy, so a
 * typo can never enable experimental routing.
 */
export function decisionEngineMode(env: NodeJS.ProcessEnv = process.env): DecisionEngineMode {
  const raw = (env.A3M_DECISION_ENGINE ?? 'legacy').trim().toLowerCase();
  if (raw === 'shadow' || raw === 'canary' || raw === 'adaptive') return raw;
  return 'legacy';
}

export interface ShadowCandidateInput {
  id: string;
  provider: string;
  modelVersion: string;
  costPer1kInputUsd: number;
  costPer1kOutputUsd: number;
  latencyMs?: number;
}

export interface ShadowInput {
  requestId: string;
  prompt: string;
  legacyCandidateId: string | null;
  candidates: ShadowCandidateInput[];
  legacyUtility?: number;
  nowMs?: number;
}

/** Process-wide posterior for shadow decisions (not used for selection yet). */
export const shadowPosterior = new PosteriorStore();

let sink: ShadowSink | null = null;

export function setShadowSink(s: ShadowSink | null): void {
  sink = s;
}

export function getShadowSink(): ShadowSink {
  if (!sink) {
    const path = process.env.A3M_SHADOW_LOG;
    sink = path ? new JsonlShadowSink(path) : new InMemoryShadowSink();
  }
  return sink;
}

function toCandidate(c: ShadowCandidateInput): Candidate {
  return {
    id: c.id,
    provider: c.provider,
    model: c.id,
    modelVersion: c.modelVersion,
    costPer1kInputUsd: c.costPer1kInputUsd,
    costPer1kOutputUsd: c.costPer1kOutputUsd,
    available: true,
  };
}

/**
 * Pure recommendation. The seed derives from the prompt hash so a decision is
 * reproducible without exposing the prompt in the record.
 */
export function computeShadowRecord(input: ShadowInput, store: PosteriorStore = shadowPosterior): ShadowRecord {
  const seed = hashSeed(input.prompt);
  const task = deriveTaskContext({ messageText: input.prompt, streaming: false });
  let shadowCandidateId: string | null = null;
  let shadowUtility: number | undefined;
  if (input.candidates.length > 0) {
    const mc = runMonteCarlo(input.candidates.map(toCandidate), task, store, { samples: 32, seed });
    shadowCandidateId = mc.bestCandidateId;
    shadowUtility = mc.candidates.find((c) => c.candidateId === shadowCandidateId)?.expectedUtility;
  }
  return buildShadowRecord({
    requestId: input.requestId,
    legacyCandidateId: input.legacyCandidateId,
    shadowCandidateId,
    mode: 'shadow',
    policyVersion: 'mc-v1',
    samples: 32,
    seed,
    legacyUtility: input.legacyUtility,
    shadowUtility,
    nowMs: input.nowMs,
  });
}

/**
 * Record a shadow decision. NEVER throws into the request path: a failure in
 * experimental policy evaluation must not affect the legacy response.
 */
export function recordShadow(input: ShadowInput): ShadowRecord | null {
  try {
    const record = computeShadowRecord(input);
    getShadowSink().record(record);
    return record;
  } catch {
    return null;
  }
}
