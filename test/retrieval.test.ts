/**
 * V4 Phase 3: evidence and retrieval tests.
 *
 * Covers every progressive stage:
 * 1. structured exact match (fingerprint then structural fields)
 * 2. lexical retrieval
 * 3. fuzzy retrieval
 * 4. semantic: explicitly not implemented
 * 5. temporal/current-state retrieval
 * 6. diversity-aware selection / near-duplicate dedup
 * 7. scoped evidence aggregation (separate dimensions, version-isolated)
 * 8. contradiction / staleness / supersession handling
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
  aggregateScopedEvidence,
  evidenceForTask,
  fuzzySimilarity,
  lexicalSimilarity,
  retrieveEpisodes,
  signatureTerms,
  structuralKey,
  RETRIEVAL_SCHEMA_VERSION,
} from '../src/learning/retrieval';
import {
  deriveTaskSignature,
  detectTaskIntent,
  detectTaskLanguage,
  type TaskSignature,
} from '../src/learning/taskSignature';
import { candidateIdentity, parseCandidateIdentity } from '../src/identity/candidateIdentity';

const NOW_ISO = '2026-12-21T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

const A1 = candidateIdentity('alpha', 'model-a', '1');
const A2 = candidateIdentity('alpha', 'model-a', '2');
const B1 = candidateIdentity('beta', 'model-b', '1');

function tsOffsetDays(days: number): string {
  return new Date(NOW_MS - days * 24 * 60 * 60 * 1000).toISOString();
}

function sig(prompt: string, over: Partial<TaskSignature> = {}): TaskSignature {
  return { ...deriveTaskSignature({ prompt, streaming: false }), ...over };
}

function req(id: string, signature: TaskSignature, ts: string = NOW_ISO): RequestRecord {
  return {
    schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
    requestId: id,
    idempotencyKey: `${id}:idem`,
    taskSignature: signature,
    candidateSet: [A1, A2, B1],
    selectedCandidate: A1,
    decisionPolicyVersion: 'legacy-policy-v1',
    routerVersion: '2.18.0',
    timestamp: ts,
  };
}

function att(
  requestId: string,
  index: number,
  candidateId: string,
  over: Partial<AttemptRecord> = {}
): AttemptRecord {
  const parsed = parseCandidateIdentity(candidateId)!;
  return {
    schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
    attemptId: `${requestId}:a${index}`,
    requestId,
    attemptIndex: index,
    candidateId,
    provider: parsed.provider,
    model: parsed.model,
    modelVersion: parsed.modelVersion,
    fallbackUsed: index > 1,
    transportOutcome: 'success',
    timestamp: NOW_ISO,
    ...over,
  };
}

function episode(id: string, signature: TaskSignature, attempts: AttemptRecord[], ts: string = NOW_ISO): Episode {
  return { request: req(id, signature, ts), attempts };
}

describe('multidimensional task signature (Phase 3 additions)', () => {
  it('detects intent deterministically', () => {
    expect(detectTaskIntent('fix this typescript bug')).toBe('debug');
    expect(detectTaskIntent('implement a function that sorts an array')).toBe('code');
    expect(detectTaskIntent('summarize this article')).toBe('summarize');
    expect(detectTaskIntent('translate this to french')).toBe('translate');
    expect(detectTaskIntent('what is a closure?')).toBe('explain');
    expect(detectTaskIntent('hello there')).toBe('conversation');
    expect(detectTaskIntent('')).toBe('unknown');
  });

  it('detects language/script bucket (hint only)', () => {
    expect(detectTaskLanguage('hello world')).toBe('en');
    expect(detectTaskLanguage('你好世界')).toBe('zh');
    expect(detectTaskLanguage('こんにちは')).toBe('ja');
    expect(detectTaskLanguage('नमस्ते दुनिया')).toBe('hi');
    expect(detectTaskLanguage('नमस्ते hello')).toBe('mixed');
    expect(detectTaskLanguage('')).toBe('unknown');
  });

  it('signature carries intent, language and multi-label niche without any prompt text', () => {
    const s = sig('fix this typescript bug in the router');
    expect(s.intent).toBe('debug');
    expect(s.language).toBe('en');
    expect(s.taskNiche.coding).toBeGreaterThan(0);
    expect(JSON.stringify(s)).not.toContain('router');
    expect(signatureTerms(s)).toContain('intent:debug');
    expect(signatureTerms(s)).toContain('lang:en');
    expect(signatureTerms(s)).toContain('niche:coding');
    expect(structuralKey(s)).toContain('debug');
  });
});

describe('progressive retrieval stages', () => {
  const baseSig = sig('fix this typescript bug');

  it('stage 1a: structured exact match on fingerprint ranks first', () => {
    const episodes = [
      episode('e-exact', baseSig, [att('e-exact', 1, A1)]),
      episode('e-other', sig('write a poem about autumn'), [att('e-other', 1, B1)], tsOffsetDays(0)),
    ];
    const res = retrieveEpisodes(episodes, { taskSignature: baseSig, nowMs: NOW_MS });
    expect(res.schemaVersion).toBe(RETRIEVAL_SCHEMA_VERSION);
    expect(res.selected[0].request.requestId).toBe('e-exact');
    expect(res.selected[0].matchKind).toBe('exact_fingerprint');
    expect(res.selected[0].similarity).toBe(1);
  });

  it('stage 1b: structural exact match when the prompt differs but task fields are identical', () => {
    const query = sig('fix this typescript bug');
    const reordered = sig('typescript bug fix please');
    expect(structuralKey(query)).toBe(structuralKey(reordered));
    expect(query.taskFingerprint).not.toBe(reordered.taskFingerprint);

    const res = retrieveEpisodes([episode('e-1', reordered, [att('e-1', 1, A1)])], {
      taskSignature: query,
      nowMs: NOW_MS,
    });
    expect(res.selected).toHaveLength(1);
    expect(res.selected[0].matchKind).toBe('structured_exact');
    expect(res.selected[0].similarity).toBe(0.85);
  });

  it('stage 2: lexical retrieval when structure differs but term overlap is high', () => {
    const query = sig('fix this typescript bug');
    const recordSig = sig('fix this typescript bug', {
      outputContract: 'tool_call_or_text',
      toolsRequired: ['search'],
      taskFingerprint: '1'.repeat(64),
    });
    expect(structuralKey(query)).not.toBe(structuralKey(recordSig));

    const res = retrieveEpisodes([episode('e-lex', recordSig, [att('e-lex', 1, A1)])], {
      taskSignature: query,
      nowMs: NOW_MS,
    });
    expect(res.selected).toHaveLength(1);
    expect(res.selected[0].matchKind).toBe('lexical');
    expect(res.selected[0].similarity).toBeGreaterThanOrEqual(0.35);
    expect(res.selected[0].similarity).toBeLessThan(0.85);
  });

  it('stage 3: fuzzy retrieval when lexical overlap is below threshold', () => {
    const query = sig('fix this typescript bug');
    const recordSig = sig('fix this typescript bug', {
      outputContract: 'tool_call_or_text',
      toolsRequired: ['search', 'calculator'],
      riskClass: 'high',
      taskFingerprint: '2'.repeat(64),
    });
    // Force the lexical stage to be skipped so the fuzzy stage decides.
    const res = retrieveEpisodes([episode('e-fuzzy', recordSig, [att('e-fuzzy', 1, A1)])], {
      taskSignature: query,
      nowMs: NOW_MS,
      lexicalThreshold: 0.99,
      fuzzyThreshold: 0.3,
    });
    expect(res.selected).toHaveLength(1);
    expect(res.selected[0].matchKind).toBe('fuzzy');
    expect(res.selected[0].similarity).toBeGreaterThanOrEqual(0.3);

    expect(fuzzySimilarity(['intent:debug', 'lang:en'], ['intent:debug', 'lang:en'])).toBe(1);
    expect(fuzzySimilarity(['intent:debug'], ['niche:creative'])).toBeLessThan(0.2);
    expect(lexicalSimilarity(['a', 'b'], ['b', 'c'])).toBeCloseTo(1 / 3, 9);
  });

  it('stage 4: semantic retrieval is explicitly not implemented (never faked)', () => {
    const res = retrieveEpisodes([], { taskSignature: baseSig, nowMs: NOW_MS });
    expect(res.semanticRetrieval).toBe('not_implemented');
    expect(aggregateScopedEvidence([]).semanticRetrieval).toBe('not_implemented');
  });

  it('stage 5: temporal/current-state filtering excludes stale episodes', () => {
    const old = episode('e-old', baseSig, [att('e-old', 1, A1)], tsOffsetDays(10));
    const fresh = episode('e-fresh', baseSig, [att('e-fresh', 1, A1)], tsOffsetDays(1));
    const maxAgeMs = 7 * 24 * 60 * 60 * 1000;

    const res = retrieveEpisodes([old, fresh], { taskSignature: baseSig, nowMs: NOW_MS, maxAgeMs });
    expect(res.stale.map((m) => m.request.requestId)).toEqual(['e-old']);
    expect(res.selected.map((m) => m.request.requestId)).toEqual(['e-fresh']);

    // Direct aggregation also excludes stale episodes.
    const agg = aggregateScopedEvidence([old, fresh], { nowMs: NOW_MS, maxAgeMs });
    expect(agg.excludedStaleEpisodes).toBe(1);
    expect(agg.episodesConsidered).toBe(1);
    expect(agg.byCandidate[A1].episodes).toBe(1);
  });

  it('stage 6: near-duplicate episodes are collapsed and never counted as independent evidence', () => {
    const dup1 = episode('e-1', baseSig, [att('e-1', 1, A1)], tsOffsetDays(1));
    const dup2 = episode('e-2', baseSig, [att('e-2', 1, A1)], tsOffsetDays(0));
    const res = retrieveEpisodes([dup1, dup2], { taskSignature: baseSig, nowMs: NOW_MS });
    expect(res.selected).toHaveLength(1);
    expect(res.selected[0].request.requestId).toBe('e-2'); // most recent representative
    expect(res.duplicates).toEqual([
      { requestId: 'e-1', duplicateOf: 'e-2', similarity: 1 },
    ]);

    // Evidence counts one episode, not two independent observations.
    const ev = evidenceForTask([dup1, dup2], { taskSignature: baseSig, nowMs: NOW_MS });
    expect(ev.evidence.byCandidate[A1].episodes).toBe(1);
  });

  it('stage 6c: distinct requests sharing a structural key are NOT collapsed as near-duplicates', () => {
    // Regression: two different requests (different fingerprints) that share a
    // coarse structural key and identical signature terms were collapsed into
    // one. In a homogeneous corpus that shrank the evidence window until a
    // candidate's quality could no longer be estimated, and the selection fell
    // back to the cost tie-break.
    const sigA = sig('fix this typescript bug', { taskFingerprint: 'a'.repeat(64) });
    const sigB = sig('fix this typescript bug', { taskFingerprint: 'b'.repeat(64) });
    const e1 = episode('e-1', sigA, [att('e-1', 1, A1)], tsOffsetDays(1));
    const e2 = episode('e-2', sigB, [att('e-2', 1, A1)], tsOffsetDays(0));

    const res = retrieveEpisodes([e1, e2], { taskSignature: sigA, nowMs: NOW_MS });
    expect(res.selected).toHaveLength(2);
    expect(res.duplicates).toHaveLength(0);

    // Both requests count as independent observations.
    const ev = evidenceForTask([e1, e2], { taskSignature: sigA, nowMs: NOW_MS });
    expect(ev.evidence.byCandidate[A1].episodes).toBe(2);
  });

  it('stage 6d: legacy episodes without a fingerprint still collapse structurally', () => {
    // Without a fingerprint there is no request identity, so the structural +
    // lexical heuristic remains the fallback.
    const legacyA = sig('fix this typescript bug');
    const legacyB = sig('fix this typescript bug');
    delete (legacyA as { taskFingerprint?: string }).taskFingerprint;
    delete (legacyB as { taskFingerprint?: string }).taskFingerprint;
    const e1 = episode('e-1', legacyA, [att('e-1', 1, A1)], tsOffsetDays(1));
    const e2 = episode('e-2', legacyB, [att('e-2', 1, A1)], tsOffsetDays(0));
    const res = retrieveEpisodes([e1, e2], { taskSignature: legacyA, nowMs: NOW_MS });
    expect(res.selected).toHaveLength(1);
    expect(res.duplicates).toHaveLength(1);
  });

  it('stage 6b: limit bounds the selection', () => {
    const episodes = [
      episode('e-1', sig('fix this typescript bug', { taskFingerprint: '3'.repeat(64) }), [att('e-1', 1, A1)], tsOffsetDays(3)),
      episode('e-2', sig('fix this typescript bug', { riskClass: 'high', taskFingerprint: '4'.repeat(64) }), [att('e-2', 1, A1)], tsOffsetDays(2)),
      episode('e-3', sig('fix this typescript bug', { outputContract: 'tool_call_or_text', taskFingerprint: '5'.repeat(64) }), [att('e-3', 1, A1)], tsOffsetDays(1)),
    ];
    const res = retrieveEpisodes(episodes, { taskSignature: baseSig, nowMs: NOW_MS, limit: 2 });
    expect(res.selected).toHaveLength(2);
  });
});

describe('scoped evidence aggregation', () => {
  const baseSig = sig('fix this typescript bug');

  const episodes: Episode[] = [
    {
      request: req('req1', baseSig),
      attempts: [
        att('req1', 1, A1, {
          latencyMs: 100,
          actualCost: 0.01,
          responseUsability: 'usable',
          transportOutcome: 'success',
          verification: {
            outcome: 'success',
            verifierId: 'v1',
            verifierVersion: '1',
            verifierKind: 'deterministic',
            verifierScore: 0.9,
            verifierReliability: 0.8,
            evidenceStatus: 'independently_verified',
            evidenceProvenance: 'ci://v1',
          },
        }),
        att('req1', 2, A1, {
          latencyMs: 300,
          transportOutcome: 'timeout',
          fallbackUsed: true,
        }),
      ],
    },
    {
      request: req('req2', baseSig),
      attempts: [
        att('req2', 1, B1, {
          latencyMs: 200,
          actualCost: 0.02,
          responseUsability: 'usable',
          verification: {
            outcome: 'failure',
            verifierId: 'v2',
            verifierScore: 0,
            verifierReliability: 1,
            evidenceStatus: 'validated',
          },
        }),
        att('req2', 2, B1, {
          latencyMs: 400,
          actualCost: 0.03,
          responseUsability: 'usable',
          verification: {
            outcome: 'success',
            verifierId: 'v2',
            verifierScore: 1,
            verifierReliability: 1,
            evidenceStatus: 'validated',
          },
        }),
      ],
    },
    {
      request: req('req3', baseSig),
      attempts: [
        att('req3', 1, A2, {
          latencyMs: 50,
          responseUsability: 'usable',
          verification: {
            outcome: 'success',
            verifierId: 'v3',
            verifierScore: 0.5,
            verifierReliability: 1,
            evidenceStatus: 'stale',
          },
        }),
      ],
    },
  ];

  it('keeps every dimension separate and never exposes one aggregate utility score', () => {
    const agg = aggregateScopedEvidence(episodes);
    expect(agg.episodesConsidered).toBe(3);

    const a1 = agg.byCandidate[A1];
    expect(a1.transport).toMatchObject({
      attempts: 2,
      success: 1,
      failure: 1,
      timeout: 1,
      rateLimited: 0,
      cancelled: 0,
      unknown: 0,
      successRate: 0.5,
    });
    expect(a1.transport.latency).toEqual({ samples: 2, meanMs: 200, p50Ms: 100, p95Ms: 300 });
    expect(a1.usability).toMatchObject({ usable: 1, unrated: 1, usableRate: 1 });
    expect(a1.verification).toMatchObject({
      verdicts: 1,
      success: 1,
      partial: 0,
      failure: 0,
      meanScore: 0.9,
      weightedMeanScore: 0.9,
      verifierIds: ['v1'],
    });
    expect(a1.cost).toEqual({ samples: 1, totalUsd: 0.01, meanUsd: 0.01 });
    expect(a1.withheld).toEqual({ stale: 0, superseded: 0, contested: 0 });
    expect(a1.contradictions.conflictingVerdicts).toBe(false);
    expect('utility' in (a1 as unknown as Record<string, unknown>)).toBe(false);
  });

  it('isolates candidates by model version (no reputation transfer)', () => {
    const agg = aggregateScopedEvidence(episodes);
    expect(agg.candidates.map((c) => c.candidateId).sort()).toEqual([A1, A2, B1].sort());
    expect(agg.byCandidate[A1].verification.verdicts).toBe(1);
    expect(agg.byCandidate[A2].verification.verdicts).toBe(0);
  });
  it('detects contradictions and withholds stale/superseded/contested evidence', () => {
    const agg = aggregateScopedEvidence(episodes);
    const b1 = agg.byCandidate[B1];
    expect(b1.transport.success).toBe(2);
    expect(b1.transport.successRate).toBe(1);
    expect(b1.usability.usable).toBe(2);
    expect(b1.verification).toMatchObject({
      verdicts: 2,
      success: 1,
      failure: 1,
      meanScore: 0.5,
      weightedMeanScore: 0.5,
    });
    expect(b1.cost.meanUsd).toBeCloseTo(0.025, 9);
    expect(b1.contradictions).toEqual({
      conflictingVerdicts: true,
      successVerdicts: 1,
      failureVerdicts: 1,
    });

    const a2 = agg.byCandidate[A2];
    expect(a2.withheld.stale).toBe(1);
    expect(a2.verification.verdicts).toBe(0);
    expect(a2.provenance.evidenceStatuses).toEqual(['stale']);
    expect(a2.transport.attempts).toBe(1);
  });

  it('handles superseded and contested statuses explicitly too', () => {
    const eps: Episode[] = [
      episode('s1', baseSig, [
        att('s1', 1, A1, {
          verification: {
            outcome: 'success',
            verifierId: 'v',
            verifierScore: 1,
            evidenceStatus: 'superseded',
          },
        }),
        att('s1', 2, A1, {
          verification: {
            outcome: 'success',
            verifierId: 'v',
            verifierScore: 1,
            evidenceStatus: 'contested',
          },
        }),
      ]),
    ];
    const agg = aggregateScopedEvidence(eps);
    expect(agg.byCandidate[A1].withheld).toEqual({ stale: 0, superseded: 1, contested: 1 });
    expect(agg.byCandidate[A1].verification.verdicts).toBe(0);
  });
});

describe('evidenceForTask (end-to-end Phase 3 helper)', () => {
  it('scopes evidence to retrieved, current, deduplicated episodes', () => {
    const querySig = sig('fix this typescript bug');
    const unrelatedSig = sig('fix this typescript bug', {
      intent: 'unknown',
      language: 'unknown',
      outputContract: 'tool_call_or_text',
      toolsRequired: ['x', 'y'],
      riskClass: 'high',
      complexity: 0.9,
      contextSizeTokens: 50000,
      taskNiche: { other: 1 },
      taskFingerprint: 'b'.repeat(64),
    });
    const episodes: Episode[] = [
      episode('rel', querySig, [
        att('rel', 1, A1, {
          latencyMs: 10,
          responseUsability: 'usable',
          verification: {
            outcome: 'success',
            verifierId: 'v',
            verifierScore: 1,
            verifierReliability: 1,
            evidenceStatus: 'independently_verified',
          },
        }),
      ]),
      episode('unrelated', unrelatedSig, [att('unrelated', 1, B1)], tsOffsetDays(0)),
      episode('stale', querySig, [att('stale', 1, A1)], tsOffsetDays(30)),
    ];

    const { retrieval, evidence } = evidenceForTask(episodes, {
      taskSignature: querySig,
      nowMs: NOW_MS,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
    });
    expect(retrieval.selected.map((m) => m.request.requestId)).toEqual(['rel']);
    expect(retrieval.stale.map((m) => m.request.requestId)).toEqual(['stale']);
    expect(Object.keys(evidence.byCandidate)).toEqual([A1]);
    expect(evidence.byCandidate[A1].verification.success).toBe(1);
    expect(evidence.byCandidate[A1].transport.successRate).toBe(1);
  });
});
