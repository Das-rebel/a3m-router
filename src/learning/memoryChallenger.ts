/**
 * V4 Phase 4: memory-driven routing challenger ("memory policy").
 *
 * A CHALLENGER, not the production selector. The legacy heuristic router stays
 * the default until evaluation gates are met (mandate constraint 3).
 *
 * Request flow implemented here:
 * 1. Hard eligibility and safety constraints (capabilities, context, risk,
 *    budget).
 * 2. Derive the task signature.
 * 3. Retrieve relevant episodes and evidence (Phase 3).
 * 4. Aggregate evidence with provenance and uncertainty.
 * 5. Estimate verified quality, transport reliability, usability, cost and
 *    latency SEPARATELY.
 * 6. Select an eligible candidate optimizing estimated cost per independently
 *    verified successful task.
 * 7. Produce the decision and an explanation (no single aggregate utility
 *    score).
 *
 * Steps 8–10 (execute and record each attempt, verify, append evidence and
 * rebuild projections) are performed by the gateway instrumentation from Phase
 * 2 and the replay/evidence helpers; selection here is pure and deterministic.
 */

import {
  retrieveEpisodes,
  aggregateScopedEvidence,
  type CandidateEvidence,
  type EvidenceAggregation,
  type RetrievalQuery,
  type RetrievalResult,
} from './retrieval';
import { deriveTaskSignature, type TaskSignature } from './taskSignature';
import type { Episode } from './episodeStore';
import { parseCandidateIdentity } from '../identity/candidateIdentity';

export const MEMORY_CHALLENGER_SCHEMA_VERSION = 'memory-challenger-v1';
export const CAPABILITY_PROJECTION_SCHEMA_VERSION = 'capability-projection-v1';
export const DEFAULT_CHALLENGER_POLICY_VERSION = 'memory-policy-v1';

// ============================================================
// INPUT TYPES
// ============================================================

export interface MemoryChallengerCandidate {
  /** Canonical identity: provider/model@modelVersion. */
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  available: boolean;
  maxContextTokens?: number;
  supportsTools?: boolean;
  supportsMultimodal?: boolean;
  supportsStreaming?: boolean;
  costPer1kInputUsd?: number;
  costPer1kOutputUsd?: number;
  latencyMsHint?: number;
}

export type ChallengerObjective = 'cost_per_verified_success' | 'verified_success';

export interface ChallengerConstraints {
  /** Minimum lower-bound independently verified quality (0..1). */
  minVerifiedQuality?: number;
  /**
   * Selection objective.
   *
   * - `cost_per_verified_success` (default): pick the eligible candidate with
   *   the lowest expected cost per verified success, breaking ties on
   *   verified quality. Optimises spend, and can accept a lower success rate.
   * - `verified_success`: pick the eligible candidate with the highest
   *   verified-quality lower bound, breaking ties on transport reliability,
   *   then usability, then lower cost. Optimises task success, which is what
   *   the benchmark gates measure.
   */
  objective?: ChallengerObjective;
  /** Minimum lower-bound transport reliability (0..1). */
  minTransportReliability?: number;
  /** Minimum lower-bound response usability rate (0..1). */
  minUsabilityRate?: number;
  /** Minimum scored verification verdicts before a candidate is selectable. */
  minVerifiedVerdicts?: number;
  /** Hard latency ceiling on observed p95 latency, ms. */
  maxP95LatencyMs?: number;
  /** Per-request budget ceiling, USD (against expected cost). */
  budgetUsd?: number;
  /** Override estimated input tokens (defaults to the signature context size). */
  estimatedInputTokens?: number;
  /** Estimated output tokens (default: clamped input/4). */
  estimatedOutputTokens?: number;
  /** Max episode age for current evidence (ms). */
  maxAgeMs?: number;
  /** On high-risk tasks, exclude candidates with conflicting verification verdicts. */
  excludeContradictoryOnHighRisk?: boolean;
  /** Hard requirement that the cost of a candidate is known. */
  requireKnownCost?: boolean;
  /** Retrieval stage thresholds (Phase 3). Setting both > 1 restricts to exact/structured matches. */
  lexicalThreshold?: number;
  fuzzyThreshold?: number;
  nearDuplicateThreshold?: number;
}

export const DEFAULT_CHALLENGER_CONSTRAINTS = {
  minVerifiedQuality: 0.5,
  minTransportReliability: 0.6,
  minUsabilityRate: 0.6,
  minVerifiedVerdicts: 1,
  excludeContradictoryOnHighRisk: true,
  requireKnownCost: false,
} as const;

/**
 * Environment variables that override the memory challenger constraints.
 *
 * The quality bar (`minVerifiedQuality`) is the operator-facing knob: a
 * candidate is only selectable when the lower bound of its independently
 * verified quality reaches the bar.
 */
export const CHALLENGER_CONSTRAINT_ENV_VARS = {
  minVerifiedQuality: 'A3M_MEMORY_MIN_VERIFIED_QUALITY',
  minTransportReliability: 'A3M_MEMORY_MIN_TRANSPORT_RELIABILITY',
  minUsabilityRate: 'A3M_MEMORY_MIN_USABILITY_RATE',
  minVerifiedVerdicts: 'A3M_MEMORY_MIN_VERIFIED_VERDICTS',
  maxP95LatencyMs: 'A3M_MEMORY_MAX_P95_LATENCY_MS',
  budgetUsd: 'A3M_MEMORY_BUDGET_USD',
  maxAgeMs: 'A3M_MEMORY_MAX_AGE_MS',
  objective: 'A3M_MEMORY_OBJECTIVE',
} as const;

export interface ChallengerConstraintOverrides {
  /** Validated constraint overrides. Absent keys keep the built-in default. */
  constraints: ChallengerConstraints;
  /** Environment variables that were present but invalid (ignored, not clamped). */
  invalid: string[];
}

/**
 * Parse challenger constraint overrides from environment variables.
 *
 * Pure and deterministic: invalid values are ignored (never clamped) and
 * reported so operators can see the misconfiguration instead of silently
 * inheriting a different policy than they asked for.
 */
export function parseChallengerConstraintOverrides(
  env: Record<string, string | undefined>
): ChallengerConstraintOverrides {
  const constraints: ChallengerConstraints = {};
  const invalid: string[] = [];

  const unit = (name: string): number | undefined => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return undefined;
    const value = Number(raw.trim());
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      invalid.push(`${name}="${raw}" is not a number in [0, 1]`);
      return undefined;
    }
    return value;
  };

  const nonNegative = (name: string): number | undefined => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return undefined;
    const value = Number(raw.trim());
    if (!Number.isFinite(value) || value < 0) {
      invalid.push(`${name}="${raw}" is not a non-negative number`);
      return undefined;
    }
    return value;
  };

  const integer = (name: string): number | undefined => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return undefined;
    const value = Number(raw.trim());
    if (!Number.isInteger(value) || value < 0) {
      invalid.push(`${name}="${raw}" is not a non-negative integer`);
      return undefined;
    }
    return value;
  };

  const minVerifiedQuality = unit(CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality);
  if (minVerifiedQuality !== undefined) constraints.minVerifiedQuality = minVerifiedQuality;

  const minTransportReliability = unit(CHALLENGER_CONSTRAINT_ENV_VARS.minTransportReliability);
  if (minTransportReliability !== undefined) constraints.minTransportReliability = minTransportReliability;

  const minUsabilityRate = unit(CHALLENGER_CONSTRAINT_ENV_VARS.minUsabilityRate);
  if (minUsabilityRate !== undefined) constraints.minUsabilityRate = minUsabilityRate;

  const minVerifiedVerdicts = integer(CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedVerdicts);
  if (minVerifiedVerdicts !== undefined) constraints.minVerifiedVerdicts = minVerifiedVerdicts;

  const maxP95LatencyMs = nonNegative(CHALLENGER_CONSTRAINT_ENV_VARS.maxP95LatencyMs);
  if (maxP95LatencyMs !== undefined) constraints.maxP95LatencyMs = maxP95LatencyMs;

  const budgetUsd = nonNegative(CHALLENGER_CONSTRAINT_ENV_VARS.budgetUsd);
  if (budgetUsd !== undefined) constraints.budgetUsd = budgetUsd;

  const maxAgeMs = nonNegative(CHALLENGER_CONSTRAINT_ENV_VARS.maxAgeMs);
  if (maxAgeMs !== undefined) constraints.maxAgeMs = maxAgeMs;

  const objectiveRaw = env[CHALLENGER_CONSTRAINT_ENV_VARS.objective];
  if (objectiveRaw !== undefined && objectiveRaw.trim() !== '') {
    const objective = objectiveRaw.trim();
    if (objective === 'cost_per_verified_success' || objective === 'verified_success') {
      constraints.objective = objective;
    } else {
      invalid.push(
        `${CHALLENGER_CONSTRAINT_ENV_VARS.objective}="${objectiveRaw}" is not one of cost_per_verified_success, verified_success`
      );
    }
  }

  return { constraints, invalid };
}

export interface MemoryChallengerInput {
  requestId?: string;
  prompt?: string;
  taskSignature?: TaskSignature;
  candidates: MemoryChallengerCandidate[];
  episodes: Episode[];
  constraints?: ChallengerConstraints;
  nowMs?: number;
  policyVersion?: string;
}

// ============================================================
// ESTIMATES
// ============================================================

export interface DimensionEstimate {
  /** Beta(1,1)-prior posterior mean, or null when there is no evidence. */
  point: number | null;
  /** Approximate 90% lower bound. */
  lowerBound: number | null;
  /** Approximate 90% upper bound. */
  upperBound: number | null;
  samples: number;
  source: 'observed' | 'unavailable';
}

const Z_90 = 1.6448536269514722;

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}

/**
 * Beta(1,1)-prior posterior mean and approximate normal 90% interval for a
 * weighted rate/score.
 *
 * `successWeight` and `failureWeight` are weighted counts (e.g. verifier
 * reliability weights). `samples` is reported separately so a weighted score
 * does not pretend to have more independent observations than exist.
 */
export function betaEstimate(
  successWeight: number,
  failureWeight: number,
  samples?: number
): DimensionEstimate {
  const sw = Number.isFinite(successWeight) ? Math.max(0, successWeight) : 0;
  const fw = Number.isFinite(failureWeight) ? Math.max(0, failureWeight) : 0;
  const n = samples != null ? samples : sw + fw;
  if (sw + fw <= 0 && n <= 0) {
    return { point: null, lowerBound: null, upperBound: null, samples: 0, source: 'unavailable' };
  }
  const alpha = 1 + sw;
  const beta = 1 + fw;
  const mean = alpha / (alpha + beta);
  const sd = Math.sqrt((alpha * beta) / ((alpha + beta) * (alpha + beta) * (alpha + beta + 1)));
  return {
    point: mean,
    lowerBound: clamp01(mean - Z_90 * sd),
    upperBound: clamp01(mean + Z_90 * sd),
    samples: n,
    source: n > 0 ? 'observed' : 'unavailable',
  };
}

export interface CandidateAssessment {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  /** Whether this candidate satisfies every hard constraint. */
  eligible: boolean;
  exclusionReasons: string[];
  verifiedQuality: DimensionEstimate;
  transportReliability: DimensionEstimate;
  usability: DimensionEstimate;
  latencyMs: { p50Ms: number | null; p95Ms: number | null; meanMs: number | null; samples: number };
  expectedCostUsd: number | null;
  costSource: 'observed' | 'catalog_estimate' | 'unknown';
  /**
   * Expected cost per independently verified successful task.
   * = expectedCostUsd / (transportPoint * usabilityPoint * qualityPoint)
   * Null when cost is unknown or the success probability is 0.
   */
  costPerVerifiedSuccessUsd: number | null;
  expectedVerifiedSuccessProbability: number | null;
  contradictions: boolean;
  provenance: { requestIds: string[]; verifierIds: string[] };
  explanation: string[];
}

export interface MemoryChallengerDecision {
  schemaVersion: typeof MEMORY_CHALLENGER_SCHEMA_VERSION;
  policyVersion: string;
  selectedCandidate: string | null;
  selectionReason: string;
  eligibleCandidateIds: string[];
  excludedCandidateIds: string[];
  /** Ranked fallback order among eligible candidates. */
  fallbackOrder: string[];
  assessments: CandidateAssessment[];
  retrieval: RetrievalResult;
  evidence: EvidenceAggregation;
  /** Safe backoff: when true the caller must keep using the legacy router. */
  backoff: { shouldUseLegacy: boolean; reason: string };
  explanation: string[];
  /** The challenger never activates selection by itself. */
  activated: false;
}

// ============================================================
// CAPABILITY PROJECTION (derived, rebuildable)
// ============================================================

export interface CapabilityEstimate {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  verifiedQuality: DimensionEstimate;
  transportReliability: DimensionEstimate;
  usability: DimensionEstimate;
  latencyMs: { meanMs: number | null; p50Ms: number | null; p95Ms: number | null; samples: number };
  meanCostUsd: number | null;
  contradictions: boolean;
  episodes: number;
  provenance: { requestIds: string[]; verifierIds: string[] };
}

export interface CapabilityProjection {
  schemaVersion: typeof CAPABILITY_PROJECTION_SCHEMA_VERSION;
  generatedAt: string;
  policyVersion: string;
  source: 'derived_from_episodes';
  candidates: CapabilityEstimate[];
  byCandidate: Record<string, CapabilityEstimate>;
}

function assessFromEvidence(
  ev: CandidateEvidence
): Pick<
  CapabilityEstimate,
  'verifiedQuality' | 'transportReliability' | 'usability' | 'latencyMs' | 'meanCostUsd' | 'contradictions' | 'episodes' | 'provenance'
> {
  const quality = betaEstimate(
    ev.verification.weightedScoreSum,
    Math.max(0, ev.verification.weightSum - ev.verification.weightedScoreSum),
    ev.verification.scoredVerdicts
  );
  const transport = betaEstimate(ev.transport.success, ev.transport.failure, ev.transport.attempts - ev.transport.unknown);
  const usableSuccesses = ev.usability.usable + ev.usability.toolCall;
  const rated = usableSuccesses + ev.usability.empty + ev.usability.malformed;
  const usability = betaEstimate(usableSuccesses, ev.usability.empty + ev.usability.malformed, rated);
  return {
    verifiedQuality: quality,
    transportReliability: transport,
    usability,
    latencyMs: {
      meanMs: ev.transport.latency.meanMs,
      p50Ms: ev.transport.latency.p50Ms,
      p95Ms: ev.transport.latency.p95Ms,
      samples: ev.transport.latency.samples,
    },
    meanCostUsd: ev.cost.meanUsd,
    contradictions: ev.contradictions.conflictingVerdicts,
    episodes: ev.episodes,
    provenance: {
      requestIds: [...ev.provenance.requestIds],
      verifierIds: [...ev.provenance.verifierIds],
    },
  };
}

/**
 * Build the derived capability projection from durable episodes. It is a pure
 * projection: discard it at any time and rebuild it from the episodes.
 */
export function buildCapabilityProjection(
  episodes: Episode[],
  opts: { nowMs?: number; maxAgeMs?: number; policyVersion?: string } = {}
): CapabilityProjection {
  const evidence = aggregateScopedEvidence(episodes, {
    nowMs: opts.nowMs,
    maxAgeMs: opts.maxAgeMs,
  });
  const candidates: CapabilityEstimate[] = evidence.candidates.map((ev) => ({
    candidateId: ev.candidateId,
    provider: ev.provider,
    model: ev.model,
    modelVersion: ev.modelVersion,
    ...assessFromEvidence(ev),
  }));
  const byCandidate: Record<string, CapabilityEstimate> = {};
  for (const c of candidates) byCandidate[c.candidateId] = c;
  return {
    schemaVersion: CAPABILITY_PROJECTION_SCHEMA_VERSION,
    generatedAt: new Date(opts.nowMs ?? Date.now()).toISOString(),
    policyVersion: opts.policyVersion ?? DEFAULT_CHALLENGER_POLICY_VERSION,
    source: 'derived_from_episodes',
    candidates,
    byCandidate,
  };
}

// ============================================================
// SELECTION
// ============================================================

function resolveConstraints(
  c: ChallengerConstraints | undefined,
  signature: TaskSignature
): Required<Pick<ChallengerConstraints, 'minVerifiedQuality' | 'minTransportReliability' | 'minUsabilityRate' | 'minVerifiedVerdicts' | 'excludeContradictoryOnHighRisk' | 'requireKnownCost'>> &
  ChallengerConstraints & { estimatedInputTokens: number; estimatedOutputTokens: number } {
  const inputTokens = c?.estimatedInputTokens ?? signature.contextSizeTokens ?? 0;
  const outputTokens =
    c?.estimatedOutputTokens ?? Math.max(64, Math.min(2048, Math.round(inputTokens / 4) || 256));
  return {
    ...c,
    minVerifiedQuality: c?.minVerifiedQuality ?? DEFAULT_CHALLENGER_CONSTRAINTS.minVerifiedQuality,
    minTransportReliability:
      c?.minTransportReliability ?? DEFAULT_CHALLENGER_CONSTRAINTS.minTransportReliability,
    minUsabilityRate: c?.minUsabilityRate ?? DEFAULT_CHALLENGER_CONSTRAINTS.minUsabilityRate,
    minVerifiedVerdicts: c?.minVerifiedVerdicts ?? DEFAULT_CHALLENGER_CONSTRAINTS.minVerifiedVerdicts,
    excludeContradictoryOnHighRisk:
      c?.excludeContradictoryOnHighRisk ?? DEFAULT_CHALLENGER_CONSTRAINTS.excludeContradictoryOnHighRisk,
    requireKnownCost: c?.requireKnownCost ?? DEFAULT_CHALLENGER_CONSTRAINTS.requireKnownCost,
    estimatedInputTokens: inputTokens,
    estimatedOutputTokens: outputTokens,
  };
}

function expectedCost(
  ev: CandidateEvidence | undefined,
  cand: MemoryChallengerCandidate,
  inputTokens: number,
  outputTokens: number
): { cost: number | null; source: 'observed' | 'catalog_estimate' | 'unknown' } {
  if (ev && ev.cost.samples > 0 && ev.cost.meanUsd != null) {
    return { cost: ev.cost.meanUsd, source: 'observed' };
  }
  if (
    typeof cand.costPer1kInputUsd === 'number' &&
    typeof cand.costPer1kOutputUsd === 'number' &&
    Number.isFinite(cand.costPer1kInputUsd) &&
    Number.isFinite(cand.costPer1kOutputUsd)
  ) {
    return {
      cost: (inputTokens / 1000) * cand.costPer1kInputUsd + (outputTokens / 1000) * cand.costPer1kOutputUsd,
      source: 'catalog_estimate',
    };
  }
  return { cost: null, source: 'unknown' };
}

/**
 * Select the cheapest eligible candidate per independently verified successful
 * task, subject to hard quality / reliability / usability / latency / budget
 * constraints. Deterministic: ties break on lower-bound quality, transport
 * reliability and candidate id.
 */
export function selectWithMemoryChallenger(input: MemoryChallengerInput): MemoryChallengerDecision {
  const nowMs = input.nowMs ?? Date.now();
  const signature =
    input.taskSignature ??
    deriveTaskSignature({ prompt: input.prompt ?? '', streaming: false });
  const c = resolveConstraints(input.constraints, signature);
  const policyVersion = input.policyVersion ?? DEFAULT_CHALLENGER_POLICY_VERSION;

  const retrievalQuery: RetrievalQuery = {
    taskSignature: signature,
    nowMs,
    maxAgeMs: c.maxAgeMs,
    lexicalThreshold: c.lexicalThreshold,
    fuzzyThreshold: c.fuzzyThreshold,
    nearDuplicateThreshold: c.nearDuplicateThreshold,
  };
  const retrieval = retrieveEpisodes(input.episodes, retrievalQuery);
  const scopedEpisodes = retrieval.selected.map((m) => ({
    request: m.request,
    attempts: m.attempts,
  }));
  const evidence = aggregateScopedEvidence(scopedEpisodes, { nowMs });

  const requiresTools = (signature.toolsRequired ?? []).length > 0;
  const requiresMultimodal = signature.modality !== 'text';
  const assessments: CandidateAssessment[] = [];

  for (const cand of input.candidates) {
    const reasons: string[] = [];
    const explanation: string[] = [];

    const parsed = parseCandidateIdentity(cand.candidateId);
    if (!parsed) reasons.push('invalid_candidate_identity');
    else {
      if (parsed.provider !== cand.provider) reasons.push('provider_mismatch');
      if (parsed.model !== cand.model) reasons.push('model_mismatch');
      if (parsed.modelVersion !== cand.modelVersion) reasons.push('modelVersion_mismatch');
    }

    if (cand.available !== true) reasons.push('unavailable');
    if (requiresTools && cand.supportsTools !== true) reasons.push('missing_tool_support');
    if (requiresMultimodal && cand.supportsMultimodal !== true) reasons.push('missing_multimodal_support');
    if (
      cand.maxContextTokens != null &&
      signature.contextSizeTokens > cand.maxContextTokens
    ) {
      reasons.push('context_window_exceeded');
    }

    const ev = evidence.byCandidate[cand.candidateId];
    const estimates = ev
      ? assessFromEvidence(ev)
      : {
          verifiedQuality: betaEstimate(0, 0, 0),
          transportReliability: betaEstimate(0, 0, 0),
          usability: betaEstimate(0, 0, 0),
          latencyMs: { meanMs: null, p50Ms: null, p95Ms: null, samples: 0 },
          meanCostUsd: null,
          contradictions: false,
          episodes: 0,
          provenance: { requestIds: [], verifierIds: [] },
        };

    if (!ev || estimates.verifiedQuality.samples < c.minVerifiedVerdicts) {
      reasons.push('insufficient_verification_evidence');
    }
    if (signature.riskClass === 'high' && estimates.contradictions && c.excludeContradictoryOnHighRisk) {
      reasons.push('unresolved_contradiction');
    }
    if (
      estimates.verifiedQuality.lowerBound == null ||
      estimates.verifiedQuality.lowerBound < c.minVerifiedQuality
    ) {
      reasons.push('below_min_verified_quality');
    }
    if (
      estimates.transportReliability.lowerBound == null ||
      estimates.transportReliability.lowerBound < c.minTransportReliability
    ) {
      reasons.push('below_min_transport_reliability');
    }
    if (estimates.usability.lowerBound == null || estimates.usability.lowerBound < c.minUsabilityRate) {
      reasons.push('below_min_usability');
    }
    if (
      c.maxP95LatencyMs != null &&
      estimates.latencyMs.p95Ms != null &&
      estimates.latencyMs.p95Ms > c.maxP95LatencyMs
    ) {
      reasons.push('latency_exceeded');
    }

    const cost = expectedCost(ev, cand, c.estimatedInputTokens, c.estimatedOutputTokens);
    if (c.budgetUsd != null && cost.cost != null && cost.cost > c.budgetUsd) {
      reasons.push('budget_exceeded');
    }
    if (c.requireKnownCost && cost.cost == null) {
      reasons.push('unknown_cost');
    }

    const transportPoint = estimates.transportReliability.point;
    const usabilityPoint = estimates.usability.point;
    const qualityPoint = estimates.verifiedQuality.point;
    const pSuccess =
      transportPoint != null && usabilityPoint != null && qualityPoint != null
        ? transportPoint * usabilityPoint * qualityPoint
        : null;
    const costPerVerifiedSuccessUsd =
      cost.cost != null && pSuccess != null && pSuccess > 0 ? cost.cost / pSuccess : null;

    const eligible = reasons.length === 0;

    if (eligible) {
      explanation.push(
        `eligible ${cand.candidateId}: quality(LB)=${fmt(estimates.verifiedQuality.lowerBound)} ` +
          `transport(LB)=${fmt(estimates.transportReliability.lowerBound)} ` +
          `usability(LB)=${fmt(estimates.usability.lowerBound)} ` +
          `cost/verifiedSuccess=${fmt(costPerVerifiedSuccessUsd)} (cost=${fmt(cost.cost)} USD, ${cost.source})`
      );
    } else {
      explanation.push(`excluded ${cand.candidateId}: ${reasons.join(', ')}`);
    }

    assessments.push({
      candidateId: cand.candidateId,
      provider: cand.provider,
      model: cand.model,
      modelVersion: cand.modelVersion,
      eligible,
      exclusionReasons: reasons,
      verifiedQuality: estimates.verifiedQuality,
      transportReliability: estimates.transportReliability,
      usability: estimates.usability,
      latencyMs: estimates.latencyMs,
      expectedCostUsd: cost.cost,
      costSource: cost.source,
      costPerVerifiedSuccessUsd,
      expectedVerifiedSuccessProbability: pSuccess,
      contradictions: estimates.contradictions,
      provenance: estimates.provenance,
      explanation,
    });
  }

  const objective: ChallengerObjective = c.objective ?? 'cost_per_verified_success';
  const eligible = assessments.filter((a) => a.eligible);
  eligible.sort((a, b) => {
    if (objective === 'verified_success') {
      // Maximise task success: verified quality first, then transport, then
      // usability, then the cheaper candidate.
      const qa = a.verifiedQuality.lowerBound ?? -1;
      const qb = b.verifiedQuality.lowerBound ?? -1;
      if (qa !== qb) return qb - qa;
      const ta = a.transportReliability.lowerBound ?? -1;
      const tb = b.transportReliability.lowerBound ?? -1;
      if (ta !== tb) return tb - ta;
      const ua = a.usability.lowerBound ?? -1;
      const ub = b.usability.lowerBound ?? -1;
      if (ua !== ub) return ub - ua;
      const ca = a.costPerVerifiedSuccessUsd;
      const cb = b.costPerVerifiedSuccessUsd;
      if (ca != null && cb != null && ca !== cb) return ca - cb;
      if (ca != null && cb == null) return -1;
      if (ca == null && cb != null) return 1;
      return a.candidateId.localeCompare(b.candidateId);
    }
    const ca = a.costPerVerifiedSuccessUsd;
    const cb = b.costPerVerifiedSuccessUsd;
    if (ca != null && cb != null && ca !== cb) return ca - cb;
    if (ca != null && cb == null) return -1;
    if (ca == null && cb != null) return 1;
    const qa = a.verifiedQuality.lowerBound ?? -1;
    const qb = b.verifiedQuality.lowerBound ?? -1;
    if (qa !== qb) return qb - qa;
    const ta = a.transportReliability.lowerBound ?? -1;
    const tb = b.transportReliability.lowerBound ?? -1;
    if (ta !== tb) return tb - ta;
    return a.candidateId.localeCompare(b.candidateId);
  });

  const selected = eligible[0] ?? null;
  const fallbackOrder = eligible.map((a) => a.candidateId);
  const selectionReason = selected
    ? eligible.length === 1
      ? 'only_eligible_candidate'
      : objective === 'verified_success'
        ? 'highest_verified_success'
        : 'lowest_cost_per_verified_success'
    : 'no_eligible_candidate';

  const explanation: string[] = [];
  if (selected) {
    explanation.push(
      `selected ${selected.candidateId} (${selectionReason}): cost/verifiedSuccess=${fmt(selected.costPerVerifiedSuccessUsd)} USD; ` +
        `verifiedQuality=${fmt(selected.verifiedQuality.point)} (LB ${fmt(selected.verifiedQuality.lowerBound)}), ` +
        `transport=${fmt(selected.transportReliability.point)} (LB ${fmt(selected.transportReliability.lowerBound)}), ` +
        `usability=${fmt(selected.usability.point)} (LB ${fmt(selected.usability.lowerBound)})`
    );
    explanation.push(
      `fallback order: ${fallbackOrder.join(' -> ')}`
    );
  } else {
    explanation.push(
      'no eligible candidate: memory evidence did not satisfy the hard constraints; keep using the legacy router'
    );
    for (const a of assessments) {
      explanation.push(`  ${a.candidateId}: ${a.exclusionReasons.join(', ')}`);
    }
  }
  explanation.push('semantic retrieval: not_implemented (Phase 3 explicit)');
  explanation.push('production activation: false (legacy router remains authoritative)');

  return {
    schemaVersion: MEMORY_CHALLENGER_SCHEMA_VERSION,
    policyVersion,
    selectedCandidate: selected?.candidateId ?? null,
    selectionReason,
    eligibleCandidateIds: eligible.map((a) => a.candidateId),
    excludedCandidateIds: assessments.filter((a) => !a.eligible).map((a) => a.candidateId),
    fallbackOrder,
    assessments,
    retrieval,
    evidence,
    backoff: {
      shouldUseLegacy: selected == null,
      reason: selected == null ? 'no_eligible_candidate' : 'not_activated',
    },
    explanation,
    activated: false,
  };
}

function fmt(n: number | null | undefined): string {
  return n == null ? 'n/a' : Number(n).toFixed(4);
}
