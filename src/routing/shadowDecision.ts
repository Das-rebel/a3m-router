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
import { UNKNOWN_MODEL_VERSION, candidateIdentity } from '../identity/candidateIdentity';
import {
  buildShadowRecord,
  InMemoryShadowSink,
  JsonlShadowSink,
  type ShadowRecord,
  type ShadowSink,
} from '../decision/shadowRecorder';

export type DecisionEngineMode = 'legacy' | 'shadow' | 'memory' | 'canary' | 'adaptive';

/**
 * Validated rollout mode. Unknown or malformed values fail SAFE to legacy, so a
 * typo can never enable experimental routing.
 *
 * - `legacy`: production default, heuristic router.
 * - `shadow`: records the Monte-Carlo adaptive recommendation; legacy returned.
 * - `memory`: records the memory-driven challenger recommendation; legacy returned.
 * - `canary` / `adaptive`: reserved (not implemented as selection modes).
 */
export function decisionEngineMode(env: NodeJS.ProcessEnv = process.env): DecisionEngineMode {
  const raw = (env.A3M_DECISION_ENGINE ?? 'legacy').trim().toLowerCase();
  if (raw === 'shadow' || raw === 'memory' || raw === 'canary' || raw === 'adaptive') return raw;
  return 'legacy';
}

export interface ShadowCandidateInput {
  /** Legacy profile key (e.g. `openai/gpt-4o`). */
  id: string;
  provider: string;
  /** Model name; derived from `id` when omitted. */
  model?: string;
  modelVersion?: string;
  costPer1kInputUsd?: number;
  costPer1kOutputUsd?: number;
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

export function shadowCandidateModel(c: ShadowCandidateInput): string {
  if (c.model && c.model.trim()) return c.model.trim();
  const prefix = `${c.provider}/`;
  return c.id.startsWith(prefix) ? c.id.slice(prefix.length) : c.id;
}

/**
 * Canonical candidate id for a shadow candidate. Uses the one canonical
 * identity function; falls back to the legacy id only if the input is
 * genuinely malformed so shadow recording can never throw into routeQuery.
 */
export function shadowCandidateIdentity(c: ShadowCandidateInput): string {
  try {
    return candidateIdentity(c.provider, shadowCandidateModel(c), c.modelVersion?.trim() || UNKNOWN_MODEL_VERSION);
  } catch {
    return c.id;
  }
}

function toCandidate(c: ShadowCandidateInput): Candidate {
  return {
    id: shadowCandidateIdentity(c),
    provider: c.provider,
    model: shadowCandidateModel(c),
    modelVersion: c.modelVersion?.trim() || UNKNOWN_MODEL_VERSION,
    costPer1kInputUsd: c.costPer1kInputUsd ?? 0,
    costPer1kOutputUsd: c.costPer1kOutputUsd ?? 0,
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
