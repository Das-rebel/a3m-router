/**
 * V4 Phase 4: memory-driven routing challenger tests.
 *
 * Covers:
 * - no evidence -> no candidate, explicit backoff to the legacy router
 * - selection = lowest expected cost per independently verified successful task
 * - hard eligibility/safety constraints (availability, tools, context, budget,
 *   high-risk contradictions)
 * - no single aggregate utility score hides transport or verification failures
 * - model-version isolation
 * - unknown-cost handling
 * - rebuildable capability projection
 */

import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  type AttemptRecord,
  type Episode,
  type RequestRecord,
} from '../src/learning/episodeStore';
import {
  buildCapabilityProjection,
  selectWithMemoryChallenger,
  betaEstimate,
  MEMORY_CHALLENGER_SCHEMA_VERSION,
  type MemoryChallengerCandidate,
} from '../src/learning/memoryChallenger';
import { deriveTaskSignature, type TaskSignature } from '../src/learning/taskSignature';
import { candidateIdentity, parseCandidateIdentity } from '../src/identity/candidateIdentity';

const NOW_MS = Date.parse('2026-12-21T12:00:00.000Z');
const NOW_ISO = new Date(NOW_MS).toISOString();

const A1 = candidateIdentity('alpha', 'model-a', '1');
const A2 = candidateIdentity('alpha', 'model-a', '2');
const B1 = candidateIdentity('beta', 'model-b', '1');

function sig(prompt: string, over: Partial<TaskSignature> = {}): TaskSignature {
  return { ...deriveTaskSignature({ prompt, streaming: false }), ...over };
}

function candidate(
  id: string,
  costPer1kInputUsd?: number,
  costPer1kOutputUsd?: number,
  over: Partial<MemoryChallengerCandidate> = {}
): MemoryChallengerCandidate {
  const p = parseCandidateIdentity(id)!;
  return {
    candidateId: id,
    provider: p.provider,
    model: p.model,
    modelVersion: p.modelVersion,
    available: true,
    supportsTools: true,
    supportsMultimodal: true,
    supportsStreaming: true,
    costPer1kInputUsd,
    costPer1kOutputUsd,
    ...over,
  };
}

function fp(tag: string, i: number): string {
  const seed = `${tag}-${i}`;
  let h = '';
  for (const ch of seed) h += ch.charCodeAt(0).toString(16).padStart(2, '0');
  return (h + '0'.repeat(64)).slice(0, 64);
}

interface EpisodeSpec {
  cost?: number;
  latencyMs?: number;
  usable?: boolean;
  verified?: number;
  score?: number;
  transportFailures?: number;
}

/**
 * Build `count` distinct (non-duplicate) relevant episodes for one candidate.
 * Each episode gets a unique tool tag so structural keys differ and dedup does
 * not collapse them.
 */
function episodesFor(candidateId: string, count: number, spec: EpisodeSpec = {}): Episode[] {
  const out: Episode[] = [];
  const p = parseCandidateIdentity(candidateId)!;
  const usable = spec.usable !== false;
  const verified = spec.verified ?? count;
  const score = spec.score ?? 1;
  for (let i = 0; i < count; i++) {
    const rid = `${p.provider}-${p.model}-${p.modelVersion}-e${i}`;
    const signature = sig('fix this typescript bug', {
      toolsRequired: [`tag-${candidateId}-${i}`],
      taskFingerprint: fp(candidateId, i),
    });
    const request: RequestRecord = {
      schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
      requestId: rid,
      idempotencyKey: `${rid}:idem`,
      taskSignature: signature,
      candidateSet: [candidateId],
      selectedCandidate: candidateId,
      decisionPolicyVersion: 'legacy-policy-v1',
      routerVersion: '2.18.0',
      timestamp: NOW_ISO,
    };
    const failedTransport = i < (spec.transportFailures ?? 0);
    const verification =
      i < verified
        ? {
            outcome: score > 0 ? ('success' as const) : ('failure' as const),
            verifierId: 'verifier-1',
            verifierVersion: '1',
            verifierKind: 'deterministic' as const,
            verifierScore: score,
            verifierReliability: 1,
            evidenceStatus: 'independently_verified' as const,
            evidenceProvenance: 'ci://verifier-1',
          }
        : undefined;
    const attempt: AttemptRecord = {
      schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
      attemptId: `${rid}:a1`,
      requestId: rid,
      attemptIndex: 1,
      candidateId,
      provider: p.provider,
      model: p.model,
      modelVersion: p.modelVersion,
      fallbackUsed: false,
      transportOutcome: failedTransport ? 'provider_error' : 'success',
      responseUsability: usable ? 'usable' : 'empty',
      latencyMs: spec.latencyMs ?? 100,
      actualCost: spec.cost,
      verification,
      timestamp: NOW_ISO,
      completedAt: NOW_ISO,
    };
    out.push({ request, attempts: [attempt] });
  }
  return out;
}

describe('memory challenger: eligibility and backoff', () => {
  const query = sig('fix this typescript bug');

  it('exposes its schema version and never activates selection', () => {
    const d = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0, 0)],
      episodes: [],
      nowMs: NOW_MS,
    });
    expect(d.schemaVersion).toBe(MEMORY_CHALLENGER_SCHEMA_VERSION);
    expect(d.activated).toBe(false);
  });

  it('with no memory evidence selects nothing and backs off to legacy', () => {
    const d = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002), candidate(B1, 0.001, 0.002)],
      episodes: [],
      nowMs: NOW_MS,
    });
    expect(d.selectedCandidate).toBeNull();
    expect(d.selectionReason).toBe('no_eligible_candidate');
    expect(d.backoff).toEqual({ shouldUseLegacy: true, reason: 'no_eligible_candidate' });
    expect(d.eligibleCandidateIds).toEqual([]);
    expect(d.excludedCandidateIds).toEqual([A1, B1]);
    expect(d.explanation.join('\n')).toMatch(/keep using the legacy router/);
    for (const a of d.assessments) {
      expect(a.exclusionReasons).toContain('insufficient_verification_evidence');
    }
  });

  it('enforces availability, tool, context and budget constraints', () => {
    const episodes = episodesFor(A1, 5, { cost: 0.01 });
    const toolQuery = sig('fix this typescript bug', {
      toolsRequired: ['search'],
      complexity: 0.5,
      contextSizeTokens: 4000,
    });

    const unavailable = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002, { available: false })],
      episodes,
      nowMs: NOW_MS,
    });
    expect(unavailable.assessments[0].exclusionReasons).toContain('unavailable');

    const noTools = selectWithMemoryChallenger({
      taskSignature: toolQuery,
      candidates: [candidate(A1, 0.001, 0.002, { supportsTools: false })],
      episodes,
      nowMs: NOW_MS,
    });
    expect(noTools.assessments[0].exclusionReasons).toContain('missing_tool_support');

    const smallContext = selectWithMemoryChallenger({
      taskSignature: toolQuery,
      candidates: [candidate(A1, 0.001, 0.002, { maxContextTokens: 100 })],
      episodes,
      nowMs: NOW_MS,
    });
    expect(smallContext.assessments[0].exclusionReasons).toContain('context_window_exceeded');

    const overBudget = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002)],
      episodes,
      nowMs: NOW_MS,
      constraints: { budgetUsd: 0.005 },
    });
    expect(overBudget.assessments[0].exclusionReasons).toContain('budget_exceeded');
    expect(overBudget.selectedCandidate).toBeNull();
  });

  it('excludes contradictory evidence on high-risk tasks, but not low-risk ones', () => {
    // B1 has 9 passing + 1 failing verification -> contradiction, still decent rates.
    const contradictory = episodesFor(B1, 10, { cost: 0.01, verified: 10 });
    // Make the first episode's verdict a failure with score 0.
    contradictory[0].attempts[0].verification = {
      ...(contradictory[0].attempts[0].verification as any),
      outcome: 'failure',
      verifierScore: 0,
    };
    const a1eps = episodesFor(A1, 5, { cost: 0.02 });

    const highRisk = sig('fix this typescript bug', { riskClass: 'high' });
    const high = selectWithMemoryChallenger({
      taskSignature: highRisk,
      candidates: [candidate(A1, 0.001, 0.002), candidate(B1, 0.001, 0.002)],
      episodes: [...a1eps, ...contradictory],
      nowMs: NOW_MS,
    });
    const b1 = high.assessments.find((a) => a.candidateId === B1)!;
    expect(b1.contradictions).toBe(true);
    expect(b1.exclusionReasons).toContain('unresolved_contradiction');
    expect(high.selectedCandidate).toBe(A1);

    const low = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002), candidate(B1, 0.001, 0.002)],
      episodes: [...a1eps, ...contradictory],
      nowMs: NOW_MS,
    });
    const b1Low = low.assessments.find((a) => a.candidateId === B1)!;
    expect(b1Low.contradictions).toBe(true);
    expect(b1Low.exclusionReasons).not.toContain('unresolved_contradiction');
  });
});

describe('memory challenger: selection objective and dimensions', () => {
  const query = sig('fix this typescript bug');

  it('selects the lowest expected cost per independently verified successful task', () => {
    const episodes = [
      ...episodesFor(A1, 5, { cost: 0.01, verified: 3 }),
      ...episodesFor(B1, 5, { cost: 0.05, verified: 3 }),
    ];
    const d = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002), candidate(B1, 0.001, 0.002)],
      episodes,
      nowMs: NOW_MS,
    });

    expect(d.selectedCandidate).toBe(A1);
    expect(d.selectionReason).toBe('lowest_cost_per_verified_success');
    expect(d.eligibleCandidateIds).toEqual([A1, B1]);
    expect(d.fallbackOrder).toEqual([A1, B1]);

    const a1 = d.assessments.find((a) => a.candidateId === A1)!;
    const b1 = d.assessments.find((a) => a.candidateId === B1)!;
    const expectedProb = (6 / 7) * (6 / 7) * (4 / 5);
    expect(a1.expectedVerifiedSuccessProbability).toBeCloseTo(expectedProb, 9);
    expect(a1.costPerVerifiedSuccessUsd).toBeCloseTo(0.01 / expectedProb, 9);
    expect(a1.expectedCostUsd).toBe(0.01);
    expect(a1.costSource).toBe('observed');
    expect(b1.costPerVerifiedSuccessUsd).toBeGreaterThan(a1.costPerVerifiedSuccessUsd!);

    // Dimensions are separate; no single aggregate utility score.
    expect(a1.verifiedQuality.point).toBeCloseTo(0.8, 9);
    expect(a1.verifiedQuality.lowerBound).toBeCloseTo(0.8 - 1.6448536269514722 * Math.sqrt(4 / (25 * 6)), 9);
    expect(a1.transportReliability.point).toBeCloseTo(6 / 7, 9);
    expect(a1.usability.point).toBeCloseTo(6 / 7, 9);
    expect(a1.latencyMs).toEqual({ p50Ms: 100, p95Ms: 100, meanMs: 100, samples: 5 });
    expect('utility' in (a1 as unknown as Record<string, unknown>)).toBe(false);

    expect(a1.provenance.verifierIds).toEqual(['verifier-1']);
    expect(a1.provenance.requestIds.length).toBe(5);
    expect(d.explanation[0]).toMatch(/selected alpha\/model-a@1/);
    expect(d.explanation.join('\n')).toMatch(/semantic retrieval: not_implemented/);
    expect(d.explanation.join('\n')).toMatch(/production activation: false/);
  });

  it('a cheap candidate with bad verification cannot win on transport success alone', () => {
    const badQuality = episodesFor(A1, 5, { cost: 0.001, verified: 3, score: 0 });
    const good = episodesFor(B1, 5, { cost: 0.05, verified: 3, score: 1 });
    const d = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002), candidate(B1, 0.001, 0.002)],
      episodes: [...badQuality, ...good],
      nowMs: NOW_MS,
    });
    const a1 = d.assessments.find((a) => a.candidateId === A1)!;
    expect(a1.transportReliability.point).toBeCloseTo(6 / 7, 9);
    expect(a1.exclusionReasons).toContain('below_min_verified_quality');
    expect(d.selectedCandidate).toBe(B1);
  });

  it('a candidate with good verification but unreliable transport cannot win', () => {
    const flaky = episodesFor(A1, 5, { cost: 0.001, verified: 3, score: 1, transportFailures: 4 });
    const reliable = episodesFor(B1, 5, { cost: 0.05, verified: 3, score: 1 });
    const d = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002), candidate(B1, 0.001, 0.002)],
      episodes: [...flaky, ...reliable],
      nowMs: NOW_MS,
    });
    const a1 = d.assessments.find((a) => a.candidateId === A1)!;
    expect(a1.exclusionReasons).toContain('below_min_transport_reliability');
    expect(a1.verifiedQuality.lowerBound).toBeGreaterThan(0.5);
    expect(d.selectedCandidate).toBe(B1);
  });

  it('a candidate with good quality/transport but unusable responses cannot win', () => {
    const empty = episodesFor(A1, 5, { cost: 0.001, verified: 3, score: 1, usable: false });
    const good = episodesFor(B1, 5, { cost: 0.05, verified: 3, score: 1 });
    const d = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002), candidate(B1, 0.001, 0.002)],
      episodes: [...empty, ...good],
      nowMs: NOW_MS,
    });
    const a1 = d.assessments.find((a) => a.candidateId === A1)!;
    expect(a1.exclusionReasons).toContain('below_min_usability');
    expect(d.selectedCandidate).toBe(B1);
  });

  it('isolates candidates by model version (A@1 evidence never helps A@2)', () => {
    const episodes = episodesFor(A1, 5, { cost: 0.01 });
    const d = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1, 0.001, 0.002), candidate(A2, 0.001, 0.002)],
      episodes,
      nowMs: NOW_MS,
    });
    const a2 = d.assessments.find((a) => a.candidateId === A2)!;
    expect(a2.exclusionReasons).toContain('insufficient_verification_evidence');
    expect(a2.verifiedQuality.samples).toBe(0);
    expect(a2.provenance.requestIds).toEqual([]);
    expect(d.selectedCandidate).toBe(A1);
  });

  it('handles unknown cost honestly: reports unknown and honours requireKnownCost', () => {
    // No actualCost in episodes and no catalog cost.
    const noCostEpisodes = episodesFor(A1, 5, { cost: undefined, verified: 3, score: 1 });
    const unknown = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1)],
      episodes: noCostEpisodes,
      nowMs: NOW_MS,
    });
    const a1 = unknown.assessments[0];
    expect(a1.expectedCostUsd).toBeNull();
    expect(a1.costSource).toBe('unknown');
    expect(a1.costPerVerifiedSuccessUsd).toBeNull();
    expect(a1.eligible).toBe(true);
    expect(unknown.selectedCandidate).toBe(A1);

    const strict = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1)],
      episodes: noCostEpisodes,
      constraints: { requireKnownCost: true },
      nowMs: NOW_MS,
    });
    expect(strict.assessments[0].exclusionReasons).toContain('unknown_cost');
    expect(strict.selectedCandidate).toBeNull();

    // A known-cost candidate is preferred over an equally eligible unknown-cost one.
    const known = episodesFor(B1, 5, { cost: 0.05, verified: 3, score: 1 });
    const mixed = selectWithMemoryChallenger({
      taskSignature: query,
      candidates: [candidate(A1), candidate(B1, 0.001, 0.002)],
      episodes: [...noCostEpisodes, ...known],
      nowMs: NOW_MS,
    });
    expect(mixed.selectedCandidate).toBe(B1);
  });
});

describe('capability projection (derived, rebuildable)', () => {
  it('is deterministic, version-isolated and traceable to episodes', () => {
    const episodes = [
      ...episodesFor(A1, 5, { cost: 0.01 }),
      ...episodesFor(A2, 3, { cost: 0.02, verified: 3 }),
    ];
    const p1 = buildCapabilityProjection(episodes, { nowMs: NOW_MS });
    const p2 = buildCapabilityProjection([...episodes].reverse(), { nowMs: NOW_MS });
    expect(JSON.stringify(p1)).toBe(JSON.stringify(p2));
    expect(p1.source).toBe('derived_from_episodes');
    expect(p1.byCandidate[A1].verifiedQuality.samples).toBe(5);
    expect(p1.byCandidate[A2].verifiedQuality.samples).toBe(3);
    expect(p1.byCandidate[A1].provenance.requestIds.length).toBe(5);
    expect(p1.byCandidate[A1].provenance.verifierIds).toEqual(['verifier-1']);
    expect(p1.byCandidate[A1].latencyMs.samples).toBe(5);
  });

  it('betaEstimate returns an unavailable estimate for no evidence', () => {
    const e = betaEstimate(0, 0, 0);
    expect(e).toEqual({ point: null, lowerBound: null, upperBound: null, samples: 0, source: 'unavailable' });
  });
});
