/**
 * V4 Phase 3: evidence and retrieval over durable episodes.
 *
 * Built progressively (each stage only runs when the previous one did not
 * decide):
 * 1. Structured exact-match retrieval (fingerprint, then structural fields).
 * 2. Lexical / full-text retrieval over derived task-signature terms.
 * 3. Fuzzy retrieval (character-trigram Jaccard) over the same terms.
 * 4. Semantic retrieval: NOT implemented — no embedding model is justified
 *    yet; this is reported explicitly rather than silently faked.
 * 5. Temporal and current-state retrieval (max age, stale/superseded status).
 * 6. Diversity-aware episode selection and deduplication (near-duplicates are
 *    never counted as independent evidence).
 * 7. Scoped evidence aggregation per canonical candidate, with separate
 *    dimensions for transport, usability, verified quality, cost and latency.
 *    No single aggregate utility score is produced.
 * 8. Contradiction, staleness and supersession handling.
 *
 * Similarity indicates relevance, NOT proof.
 */

import type { AttemptRecord, Episode, RequestRecord } from './episodeStore';
import type { TaskSignature } from './taskSignature';
import { parseCandidateIdentity } from '../identity/candidateIdentity';
import type { EvidenceStatus, TransportOutcome } from './eventLedger';

export const RETRIEVAL_SCHEMA_VERSION = 'retrieval-v1';

export const DEFAULT_LEXICAL_THRESHOLD = 0.35;
export const DEFAULT_FUZZY_THRESHOLD = 0.55;
export const DEFAULT_NEAR_DUPLICATE_THRESHOLD = 0.92;
export const DEFAULT_RETRIEVAL_LIMIT = 50;

// ============================================================
// TERM EXTRACTION
// ============================================================

function complexityBucket(complexity: number | undefined): 'low' | 'medium' | 'high' {
  const c = typeof complexity === 'number' && Number.isFinite(complexity) ? complexity : 0;
  if (c < 0.34) return 'low';
  if (c < 0.67) return 'medium';
  return 'high';
}

function contextBucket(tokens: number | undefined): 'small' | 'medium' | 'large' | 'xl' {
  const t = typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : 0;
  if (t < 1_000) return 'small';
  if (t < 8_000) return 'medium';
  if (t < 32_000) return 'large';
  return 'xl';
}

/**
 * Deterministic bag of derived terms for a task signature. Never includes any
 * prompt text.
 */
export function signatureTerms(sig: TaskSignature | undefined | null): string[] {
  if (!sig) return [];
  const terms: string[] = [];
  terms.push(`intent:${sig.intent ?? 'unknown'}`);
  terms.push(`lang:${sig.language ?? 'unknown'}`);
  terms.push(`modality:${sig.modality ?? 'text'}`);
  terms.push(`contract:${sig.outputContract ?? 'text'}`);
  terms.push(`mode:${sig.executionMode ?? 'non_stream'}`);
  terms.push(`risk:${sig.riskClass ?? 'low'}`);
  terms.push(`complexity:${complexityBucket(sig.complexity)}`);
  terms.push(`ctx:${contextBucket(sig.contextSizeTokens)}`);
  for (const tool of [...(sig.toolsRequired ?? [])].sort()) {
    if (tool) terms.push(`tool:${tool}`);
  }
  for (const [niche, weight] of Object.entries(sig.taskNiche ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof weight === 'number' && weight > 0) terms.push(`niche:${niche}`);
  }
  return Array.from(new Set(terms));
}

/** Structural key: categorical task fields used for exact structured matching. */
export function structuralKey(sig: TaskSignature | undefined | null): string {
  if (!sig) return '';
  return JSON.stringify({
    intent: sig.intent ?? 'unknown',
    language: sig.language ?? 'unknown',
    modality: sig.modality ?? 'text',
    outputContract: sig.outputContract ?? 'text',
    executionMode: sig.executionMode ?? 'non_stream',
    riskClass: sig.riskClass ?? 'low',
    toolsRequired: [...(sig.toolsRequired ?? [])].sort(),
  });
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Lexical similarity: Jaccard overlap of derived signature terms. */
export function lexicalSimilarity(a: string[], b: string[]): number {
  return jaccard(new Set(a), new Set(b));
}

function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  const padded = ` ${s.toLowerCase()} `;
  for (let i = 0; i < padded.length - 2; i++) out.add(padded.slice(i, i + 3));
  return out;
}

/** Fuzzy similarity: character trigram Jaccard over the sorted term bags. */
export function fuzzySimilarity(a: string[], b: string[]): number {
  const ta = trigrams([...a].sort().join(' '));
  const tb = trigrams([...b].sort().join(' '));
  return jaccard(ta, tb);
}

// ============================================================
// RETRIEVAL
// ============================================================

export type MatchKind = 'exact_fingerprint' | 'structured_exact' | 'lexical' | 'fuzzy';

export interface RetrievalQuery {
  taskSignature: TaskSignature;
  /** Clock for age/staleness checks (injectable for deterministic tests). */
  nowMs?: number;
  /**
   * Maximum age of a request to count as current evidence. Older episodes are
   * returned in `stale` and excluded from `selected` and current evidence.
   * Omit to disable the age cut.
   */
  maxAgeMs?: number;
  limit?: number;
  lexicalThreshold?: number;
  fuzzyThreshold?: number;
  nearDuplicateThreshold?: number;
}

export interface EpisodeMatch {
  request: RequestRecord;
  attempts: AttemptRecord[];
  matchKind: MatchKind;
  similarity: number;
  terms: string[];
  ageMs: number;
  stale: boolean;
  /** Set when this episode is a near-duplicate of an earlier selected episode. */
  duplicateOf?: string;
}

export interface RetrievalResult {
  schemaVersion: typeof RETRIEVAL_SCHEMA_VERSION;
  queryTerms: string[];
  /** All relevant episodes, sorted by similarity desc then recency. */
  matches: EpisodeMatch[];
  /** Current, diversity-aware selection (at most one per duplicate group). */
  selected: EpisodeMatch[];
  /** Episodes excluded from current evidence because they are too old. */
  stale: EpisodeMatch[];
  /** Near-duplicate episodes not counted as independent evidence. */
  duplicates: Array<{ requestId: string; duplicateOf: string; similarity: number }>;
  /** Explicit statement of what is NOT implemented. */
  semanticRetrieval: 'not_implemented';
}

function episodeTimestampMs(ep: Episode): number {
  const t = Date.parse(ep.request.timestamp);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Retrieve episodes relevant to a task signature.
 *
 * The pipeline is deterministic for a given input and `nowMs`.
 */
export function retrieveEpisodes(episodes: Episode[], query: RetrievalQuery): RetrievalResult {
  const nowMs = query.nowMs ?? Date.now();
  const limit = query.limit ?? DEFAULT_RETRIEVAL_LIMIT;
  const lexicalThreshold = query.lexicalThreshold ?? DEFAULT_LEXICAL_THRESHOLD;
  const fuzzyThreshold = query.fuzzyThreshold ?? DEFAULT_FUZZY_THRESHOLD;
  const nearDuplicateThreshold = query.nearDuplicateThreshold ?? DEFAULT_NEAR_DUPLICATE_THRESHOLD;

  const queryTerms = signatureTerms(query.taskSignature);
  const queryFingerprint = query.taskSignature?.taskFingerprint;
  const queryStructural = structuralKey(query.taskSignature);

  const matches: EpisodeMatch[] = [];
  const stale: EpisodeMatch[] = [];

  for (const ep of episodes) {
    const sig = ep.request.taskSignature;
    const ts = episodeTimestampMs(ep);
    const ageMs = Math.max(0, nowMs - ts);
    const isStaleByAge = query.maxAgeMs != null && query.maxAgeMs >= 0 && ageMs > query.maxAgeMs;

    const terms = signatureTerms(sig);
    let matchKind: MatchKind | null = null;
    let similarity = 0;

    if (queryFingerprint && sig?.taskFingerprint && sig.taskFingerprint === queryFingerprint) {
      matchKind = 'exact_fingerprint';
      similarity = 1;
    } else if (queryStructural && structuralKey(sig) === queryStructural) {
      matchKind = 'structured_exact';
      similarity = 0.85;
    } else {
      const lex = lexicalSimilarity(queryTerms, terms);
      if (lex >= lexicalThreshold) {
        matchKind = 'lexical';
        similarity = lex;
      } else {
        const fz = fuzzySimilarity(queryTerms, terms);
        if (fz >= fuzzyThreshold) {
          matchKind = 'fuzzy';
          similarity = fz;
        }
      }
    }

    if (!matchKind) continue;

    const match: EpisodeMatch = {
      request: ep.request,
      attempts: ep.attempts,
      matchKind,
      similarity,
      terms,
      ageMs,
      stale: isStaleByAge,
    };
    matches.push(match);
    if (isStaleByAge) stale.push(match);
  }

  matches.sort(
    (a, b) =>
      b.similarity - a.similarity ||
      b.request.timestamp.localeCompare(a.request.timestamp) ||
      a.request.requestId.localeCompare(b.request.requestId)
  );

  // Diversity-aware selection: near-duplicate episodes (same fingerprint, or
  // same structural key with similarity above the duplicate threshold) are
  // collapsed to one representative so they cannot masquerade as independent
  // evidence.
  const selected: EpisodeMatch[] = [];
  const duplicates: Array<{ requestId: string; duplicateOf: string; similarity: number }> = [];
  const current = matches.filter((m) => !m.stale);
  for (const m of current) {
    const rep = selected.find((s) => {
      const sFp = s.request.taskSignature?.taskFingerprint;
      const mFp = m.request.taskSignature?.taskFingerprint;
      const sameFingerprint = Boolean(sFp && mFp && sFp === mFp);
      // The fingerprint is the request identity. When both requests carry one,
      // distinct requests are distinct observations even when they share a
      // coarse structural key (intent/language/mode/risk/tools): collapsing
      // them would shrink the evidence window so far that a candidate's
      // quality could no longer be estimated, and the selection would fall
      // back to the cost tie-break.
      // The structural + lexical heuristic is only a fallback for legacy
      // episodes that carry no fingerprint at all.
      const fingerprintsComparable = Boolean(sFp && mFp);
      const sameStructure =
        structuralKey(s.request.taskSignature) === structuralKey(m.request.taskSignature);
      const structurallyNearDuplicate =
        !fingerprintsComparable &&
        sameStructure &&
        lexicalSimilarity(s.terms, m.terms) >= nearDuplicateThreshold;
      return sameFingerprint || structurallyNearDuplicate;
    });
    if (rep) {
      m.duplicateOf = rep.request.requestId;
      duplicates.push({
        requestId: m.request.requestId,
        duplicateOf: rep.request.requestId,
        similarity: m.similarity,
      });
      continue;
    }
    if (selected.length >= limit) continue;
    selected.push(m);
  }

  return {
    schemaVersion: RETRIEVAL_SCHEMA_VERSION,
    queryTerms,
    matches,
    selected,
    stale,
    duplicates,
    semanticRetrieval: 'not_implemented',
  };
}

// ============================================================
// SCOPED EVIDENCE AGGREGATION
// ============================================================

export interface LatencyStats {
  samples: number;
  meanMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface CandidateEvidence {
  /** Canonical identity (provider/model@modelVersion) — version isolated. */
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  episodes: number;
  requestIds: string[];

  /** Transport reliability dimension (attempt outcomes). */
  transport: {
    attempts: number;
    success: number;
    failure: number;
    timeout: number;
    rateLimited: number;
    cancelled: number;
    unknown: number;
    successRate: number | null;
    latency: LatencyStats;
  };

  /** Response usability dimension (separate from transport success). */
  usability: {
    usable: number;
    empty: number;
    malformed: number;
    toolCall: number;
    unrated: number;
    usableRate: number | null;
  };

  /** Independently verified quality dimension. */
  verification: {
    verdicts: number;
    scoredVerdicts: number;
    success: number;
    partial: number;
    failure: number;
    unverified: number;
    meanScore: number | null;
    weightedMeanScore: number | null;
    /** Sum of verifier reliability weights over scored verdicts. */
    weightSum: number;
    /** Sum of score * weight over scored verdicts. */
    weightedScoreSum: number;
    verifierIds: string[];
  };

  /** Cost dimension (only where pricing is known). */
  cost: {
    samples: number;
    totalUsd: number;
    meanUsd: number | null;
  };

  /** Evidence withheld from current estimates but kept in the record. */
  withheld: {
    stale: number;
    superseded: number;
    contested: number;
  };

  /** Contradiction dimension: conflicting verification verdicts exist. */
  contradictions: {
    conflictingVerdicts: boolean;
    successVerdicts: number;
    failureVerdicts: number;
  };

  provenance: {
    requestIds: string[];
    verifierIds: string[];
    evidenceStatuses: EvidenceStatus[];
  };
}

export interface EvidenceAggregation {
  schemaVersion: 'evidence-v1';
  episodesConsidered: number;
  excludedStaleEpisodes: number;
  candidates: CandidateEvidence[];
  byCandidate: Record<string, CandidateEvidence>;
  /** Explicit statement of what is NOT implemented. */
  semanticRetrieval: 'not_implemented';
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function latencyStats(samples: number[]): LatencyStats {
  if (samples.length === 0) return { samples: 0, meanMs: null, p50Ms: null, p95Ms: null };
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    samples: sorted.length,
    meanMs: mean,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
  };
}

function emptyCandidateEvidence(candidateId: string): CandidateEvidence {
  const parsed = parseCandidateIdentity(candidateId);
  return {
    candidateId,
    provider: parsed?.provider ?? 'unknown',
    model: parsed?.model ?? candidateId,
    modelVersion: parsed?.modelVersion ?? 'unknown',
    episodes: 0,
    requestIds: [],
    transport: {
      attempts: 0,
      success: 0,
      failure: 0,
      timeout: 0,
      rateLimited: 0,
      cancelled: 0,
      unknown: 0,
      successRate: null,
      latency: latencyStats([]),
    },
    usability: { usable: 0, empty: 0, malformed: 0, toolCall: 0, unrated: 0, usableRate: null },
    verification: {
      verdicts: 0,
      scoredVerdicts: 0,
      success: 0,
      partial: 0,
      failure: 0,
      unverified: 0,
      meanScore: null,
      weightedMeanScore: null,
      weightSum: 0,
      weightedScoreSum: 0,
      verifierIds: [],
    },
    cost: { samples: 0, totalUsd: 0, meanUsd: null },
    withheld: { stale: 0, superseded: 0, contested: 0 },
    contradictions: { conflictingVerdicts: false, successVerdicts: 0, failureVerdicts: 0 },
    provenance: { requestIds: [], verifierIds: [], evidenceStatuses: [] },
  };
}

/**
 * Aggregate scoped evidence per canonical candidate across the given episodes
 * (exclude stale episodes with `retrieveEpisodes` first, or pass
 * `excludeStaleFrom`).
 *
 * Dimensions are reported separately and never collapsed into one utility
 * score, so a transport success can never conceal a verification failure.
 */
export function aggregateScopedEvidence(
  episodes: Episode[],
  opts: { nowMs?: number; maxAgeMs?: number } = {}
): EvidenceAggregation {
  const nowMs = opts.nowMs ?? Date.now();
  const byCandidate: Record<string, CandidateEvidence> = {};
  const scoreSums: Record<string, { sumScore: number; sumWeighted: number; sumWeight: number; n: number }> = {};
  const latencies: Record<string, number[]> = {};
  const costs: Record<string, number[]> = {};
  const verifiers: Record<string, Set<string>> = {};
  const statuses: Record<string, Set<EvidenceStatus>> = {};
  let excludedStale = 0;

  const ensure = (candidateId: string): CandidateEvidence => {
    if (!byCandidate[candidateId]) {
      byCandidate[candidateId] = emptyCandidateEvidence(candidateId);
      scoreSums[candidateId] = { sumScore: 0, sumWeighted: 0, sumWeight: 0, n: 0 };
      latencies[candidateId] = [];
      costs[candidateId] = [];
      verifiers[candidateId] = new Set();
      statuses[candidateId] = new Set();
    }
    return byCandidate[candidateId];
  };

  for (const ep of episodes) {
    const ts = Date.parse(ep.request.timestamp);
    if (
      opts.maxAgeMs != null &&
      opts.maxAgeMs >= 0 &&
      !Number.isNaN(ts) &&
      nowMs - ts > opts.maxAgeMs
    ) {
      excludedStale++;
      continue;
    }

    const perCandidateEpisodes = new Set<string>();
    for (const att of ep.attempts) {
      const ev = ensure(att.candidateId);
      if (!perCandidateEpisodes.has(att.candidateId)) {
        perCandidateEpisodes.add(att.candidateId);
        ev.episodes++;
        ev.requestIds.push(ep.request.requestId);
        ev.provenance.requestIds.push(ep.request.requestId);
      }

      ev.transport.attempts++;
      switch (att.transportOutcome as TransportOutcome) {
        case 'success':
          ev.transport.success++;
          break;
        case 'timeout':
          ev.transport.timeout++;
          ev.transport.failure++;
          break;
        case 'rate_limited':
          ev.transport.rateLimited++;
          ev.transport.failure++;
          break;
        case 'cancelled':
          ev.transport.cancelled++;
          ev.transport.failure++;
          break;
        case 'unknown':
          ev.transport.unknown++;
          break;
        case 'provider_error':
        default:
          ev.transport.failure++;
          break;
      }
      if (typeof att.latencyMs === 'number' && Number.isFinite(att.latencyMs) && att.latencyMs >= 0) {
        latencies[att.candidateId].push(att.latencyMs);
      }
      if (typeof att.actualCost === 'number' && Number.isFinite(att.actualCost) && att.actualCost >= 0) {
        costs[att.candidateId].push(att.actualCost);
        ev.cost.samples++;
        ev.cost.totalUsd += att.actualCost;
      }

      if (att.responseUsability === 'usable') ev.usability.usable++;
      else if (att.responseUsability === 'empty') ev.usability.empty++;
      else if (att.responseUsability === 'malformed') ev.usability.malformed++;
      else if (att.responseUsability === 'tool_call') ev.usability.toolCall++;
      else ev.usability.unrated++;

      const ver = att.verification;
      if (ver) {
        if (ver.evidenceStatus) {
          statuses[att.candidateId].add(ver.evidenceStatus);
          if (ver.evidenceStatus === 'stale') {
            ev.withheld.stale++;
            continue;
          }
          if (ver.evidenceStatus === 'superseded') {
            ev.withheld.superseded++;
            continue;
          }
          if (ver.evidenceStatus === 'contested') {
            ev.withheld.contested++;
            continue;
          }
        }
        ev.verification.verdicts++;
        if (ver.outcome === 'success') ev.verification.success++;
        else if (ver.outcome === 'partial') ev.verification.partial++;
        else if (ver.outcome === 'failure') ev.verification.failure++;
        else ev.verification.unverified++;

        if (typeof ver.verifierId === 'string' && ver.verifierId) {
          ev.verification.verifierIds.push(ver.verifierId);
          ev.provenance.verifierIds.push(ver.verifierId);
          verifiers[att.candidateId].add(ver.verifierId);
        }
        if (
          ver.outcome !== 'unverified' &&
          typeof ver.verifierScore === 'number' &&
          Number.isFinite(ver.verifierScore)
        ) {
          const score = Math.min(1, Math.max(0, ver.verifierScore));
          const weight =
            typeof ver.verifierReliability === 'number' && Number.isFinite(ver.verifierReliability)
              ? Math.min(1, Math.max(0, ver.verifierReliability))
              : 1;
          scoreSums[att.candidateId].sumScore += score;
          scoreSums[att.candidateId].sumWeighted += score * weight;
          scoreSums[att.candidateId].sumWeight += weight;
          scoreSums[att.candidateId].n++;
          ev.verification.scoredVerdicts++;
          ev.verification.weightSum += weight;
          ev.verification.weightedScoreSum += score * weight;
          ev.contradictions.successVerdicts += ver.outcome === 'success' ? 1 : 0;
          ev.contradictions.failureVerdicts += ver.outcome === 'failure' ? 1 : 0;
        }
      }
    }
  }

  const candidates = Object.values(byCandidate).sort((a, b) =>
    a.candidateId.localeCompare(b.candidateId)
  );
  for (const ev of candidates) {
    const id = ev.candidateId;
    ev.requestIds.sort();
    ev.provenance.requestIds.sort();
    ev.provenance.verifierIds.sort();
    const knownTransport = ev.transport.attempts - ev.transport.unknown;
    ev.transport.successRate = knownTransport > 0 ? ev.transport.success / knownTransport : null;
    ev.transport.latency = latencyStats(latencies[id] ?? []);
    const rated = ev.usability.usable + ev.usability.empty + ev.usability.malformed + ev.usability.toolCall;
    ev.usability.usableRate = rated > 0 ? ev.usability.usable / rated : null;
    const ss = scoreSums[id];
    ev.verification.meanScore = ss.n > 0 ? ss.sumScore / ss.n : null;
    ev.verification.weightedMeanScore = ss.sumWeight > 0 ? ss.sumWeighted / ss.sumWeight : null;
    ev.verification.verifierIds = [...verifiers[id]].sort();
    ev.cost.meanUsd = costs[id].length > 0 ? ev.cost.totalUsd / costs[id].length : null;
    ev.provenance.verifierIds = [...verifiers[id]].sort();
    ev.provenance.evidenceStatuses = [...statuses[id]].sort() as EvidenceStatus[];
    ev.contradictions.conflictingVerdicts =
      ev.contradictions.successVerdicts > 0 && ev.contradictions.failureVerdicts > 0;
  }

  return {
    schemaVersion: 'evidence-v1',
    episodesConsidered: episodes.length - excludedStale,
    excludedStaleEpisodes: excludedStale,
    candidates,
    byCandidate,
    semanticRetrieval: 'not_implemented',
  };
}

export interface TaskEvidenceResult {
  retrieval: RetrievalResult;
  evidence: EvidenceAggregation;
}

/**
 * End-to-end Phase 3 helper: retrieve current, diversity-deduplicated episodes
 * for a task signature, then aggregate scoped evidence from them.
 */
export function evidenceForTask(episodes: Episode[], query: RetrievalQuery): TaskEvidenceResult {
  const retrieval = retrieveEpisodes(episodes, query);
  const scoped = retrieval.selected.map((m) => ({
    request: m.request,
    attempts: m.attempts,
  }));
  const evidence = aggregateScopedEvidence(scoped, {
    nowMs: query.nowMs,
    // already filtered by retrieveEpisodes
  });
  return { retrieval, evidence };
}
