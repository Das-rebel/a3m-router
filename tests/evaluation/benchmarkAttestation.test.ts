/**
 * Official benchmark verifier attestations -> A3M evidence (Phase 4).
 */

import { describe, expect, it } from 'vitest';
import {
  BENCHMARK_ATTESTATION_SCHEMA_VERSION,
  benchmarkAttestationDigest,
  benchmarkAttestationSigningPayload,
  signBenchmarkAttestation,
  summarizeBenchmarkAttestations,
  summarizeBenchmarkCost,
  requiredSharedTasksForNonInferiority,
  validateBenchmarkAttestation,
  verifyBenchmarkAttestationSignature,
  type BenchmarkRequestCostRecord,
  type BenchmarkVerifierAttestation,
  type UnsignedBenchmarkVerifierAttestation,
} from '../../src/evaluation/benchmarkAttestation';

const SECRET = 'benchmark-controller-secret';
const TS = '2026-12-31T12:00:00.000Z';

function requestRecord(
  attemptId: string,
  overrides: Partial<BenchmarkRequestCostRecord> = {}
): BenchmarkRequestCostRecord {
  return {
    attemptId,
    provider: 'acme',
    model: 'coder',
    modelVersion: '1',
    promptTokens: 100,
    completionTokens: 50,
    actualCostUsd: 0.01,
    timestamp: TS,
    ...overrides,
  };
}

function unsignedAttestation(
  overrides: Partial<UnsignedBenchmarkVerifierAttestation> = {}
): UnsignedBenchmarkVerifierAttestation {
  const requestRecords = overrides.cost?.requestRecords ?? [
    requestRecord('a1'),
    requestRecord('a2'),
  ];
  const attemptIds = overrides.attemptIds ?? requestRecords.map((r) => r.attemptId).sort();
  const cost = overrides.cost ?? {
    requestRecords,
    ...summarizeBenchmarkCost(requestRecords),
  };
  return {
    schemaVersion: BENCHMARK_ATTESTATION_SCHEMA_VERSION,
    attestationId: 'att-1',
    benchmark: { name: 'terminal_bench', release: 'terminal-bench-core==0.1.1' },
    officialTaskId: 'task-1',
    candidate: {
      provider: 'acme',
      model: 'coder',
      modelVersion: '1',
      candidateId: 'acme/coder@1',
    },
    trajectoryId: 'traj-1',
    attemptIds,
    result: { commitSha: 'a'.repeat(40) },
    officialVerifier: {
      id: 'terminal-bench-official-verifier',
      version: '3.0',
      verifiedProperty: 'terminal_bench_task_pass',
    },
    officialResult: { outcome: 'success', score: 1 },
    timing: {
      agentStartedAt: '2026-12-31T11:00:00.000Z',
      agentCompletedAt: '2026-12-31T11:05:00.000Z',
      verifierStartedAt: '2026-12-31T11:05:00.000Z',
      verifierCompletedAt: '2026-12-31T11:06:00.000Z',
    },
    cost,
    retries: 1,
    fallbackUsed: false,
    modelChangedInSession: false,
    signedBy: 'terminal-bench-controller',
    executedAt: TS,
    ...overrides,
  };
}

function signed(
  overrides: Partial<UnsignedBenchmarkVerifierAttestation> = {},
  secret = SECRET
): BenchmarkVerifierAttestation {
  return signBenchmarkAttestation(unsignedAttestation(overrides), secret);
}

describe('benchmark attestation signing', () => {
  it('signs deterministically and verifies', () => {
    const a = signed();
    const b = signed();
    expect(a.signature).toBe(b.signature);
    expect(verifyBenchmarkAttestationSignature(a, SECRET)).toBe(true);
    expect(verifyBenchmarkAttestationSignature(a, 'other')).toBe(false);
  });

  it('detects modification of any signed field', () => {
    const a = signed();
    const tampered = {
      ...a,
      officialResult: { outcome: 'success' as const, score: 0 },
    };
    expect(verifyBenchmarkAttestationSignature(tampered, SECRET)).toBe(false);
    expect(benchmarkAttestationDigest(a)).not.toBe(benchmarkAttestationDigest(tampered));
  });

  it('excludes the signature from the signing payload', () => {
    const a = signed();
    const payload = JSON.parse(benchmarkAttestationSigningPayload(a));
    expect(payload.signature).toBeUndefined();
  });

  it('rejects an empty secret', () => {
    expect(() => signBenchmarkAttestation(unsignedAttestation(), '')).toThrow(/secret is required/);
  });
});

describe('validateBenchmarkAttestation', () => {
  const opts = { secret: SECRET };

  it('accepts a complete, authentic, bound attestation', () => {
    const a = signed();
    expect(validateBenchmarkAttestation(a, opts)).toEqual([]);
    expect(
      validateBenchmarkAttestation(a, {
        ...opts,
        expectedBenchmark: 'terminal_bench',
        expectedTaskId: 'task-1',
        expectedCandidateId: 'acme/coder@1',
        expectedTrajectoryId: 'traj-1',
        expectedAttemptIds: ['a1', 'a2'],
      })
    ).toEqual([]);
  });

  it('rejects a forged attestation', () => {
    const a = signed({}, 'a-forged-secret');
    expect(validateBenchmarkAttestation(a, opts).join(' ')).toContain('signature');
  });

  it('rejects a missing official verifier or official result', () => {
    const a = signed();
    const bad = { ...a, officialVerifier: undefined };
    expect(validateBenchmarkAttestation(bad, opts).join(' ')).toContain('officialVerifier');
    const bad2 = { ...a, officialResult: undefined };
    expect(validateBenchmarkAttestation(bad2, opts).join(' ')).toContain('officialResult');
  });

  it('rejects a missing verifier version or verified property', () => {
    const a = signed();
    const bad = {
      ...a,
      officialVerifier: { ...a.officialVerifier, version: '', verifiedProperty: '' },
    };
    const errors = validateBenchmarkAttestation(bad, opts).join(' ');
    expect(errors).toContain('officialVerifier.version');
    expect(errors).toContain('officialVerifier.verifiedProperty');
  });

  it('rejects a missing result commit/patch binding', () => {
    const a = signed({ result: {} });
    expect(validateBenchmarkAttestation(a, opts).join(' ')).toContain(
      'must bind a commitSha or a patchSha256'
    );
  });

  it('rejects a candidate id that does not match provider/model@version', () => {
    const a = signed({
      candidate: {
        provider: 'acme',
        model: 'coder',
        modelVersion: '1',
        candidateId: 'acme/other@1',
      },
    });
    expect(validateBenchmarkAttestation(a, opts).join(' ')).toContain('does not match');
  });

  it('rejects attemptIds that do not match the request records', () => {
    const a = signed({ attemptIds: ['a1'] });
    expect(validateBenchmarkAttestation(a, opts).join(' ')).toContain(
      'attemptIds (must equal the request record attempt ids)'
    );
  });

  it('rejects a missing or inconsistent cost aggregate', () => {
    const a = signed();
    const bad = { ...a, cost: { ...a.cost, totalCostUsd: 999 } };
    expect(validateBenchmarkAttestation(bad, opts).join(' ')).toContain('cost.totalCostUsd');
  });

  it('rejects a missing agent/completion timing inversion', () => {
    const a = signed({
      timing: {
        agentStartedAt: '2026-12-31T11:05:00.000Z',
        agentCompletedAt: '2026-12-31T11:00:00.000Z',
        verifierStartedAt: null,
        verifierCompletedAt: null,
      },
    });
    expect(validateBenchmarkAttestation(a, opts).join(' ')).toContain('agentCompletedAt');
  });

  it('rejects raw prompt or completion content', () => {
    const a = signed() as BenchmarkVerifierAttestation & { prompt?: string };
    const bad = { ...a, prompt: 'do not store me' };
    expect(validateBenchmarkAttestation(bad, opts).join(' ')).toContain('raw content fields');
  });

  it('rejects mismatched expected bindings', () => {
    const a = signed();
    const errors = validateBenchmarkAttestation(a, {
      ...opts,
      expectedBenchmark: 'swe_bench_pro_v2',
      expectedTaskId: 'other-task',
      expectedCandidateId: 'acme/other@1',
      expectedTrajectoryId: 'other-trajectory',
      expectedAttemptIds: ['a1'],
    }).join(' ');
    expect(errors).toContain('benchmark.name');
    expect(errors).toContain('officialTaskId');
    expect(errors).toContain('candidate.candidateId');
    expect(errors).toContain('trajectoryId');
    expect(errors).toContain('attemptIds');
  });

  it('rejects a non-object', () => {
    expect(validateBenchmarkAttestation(null, opts)).toEqual(['<not an object>']);
  });
});

describe('summarizeBenchmarkCost', () => {
  it('sums request-level tokens and cost', () => {
    const s = summarizeBenchmarkCost([
      requestRecord('a1', { promptTokens: 10, completionTokens: 5, actualCostUsd: 0.01 }),
      requestRecord('a2', { promptTokens: 20, completionTokens: 7, actualCostUsd: 0.02 }),
    ]);
    expect(s).toEqual({ totalCostUsd: expect.closeTo(0.03, 10), promptTokens: 30, completionTokens: 12 });
  });

  it('returns null for any aggregate with a missing value (never zero)', () => {
    const s = summarizeBenchmarkCost([
      requestRecord('a1', { promptTokens: 10, completionTokens: 5, actualCostUsd: 0.01 }),
      requestRecord('a2', { promptTokens: null, completionTokens: 7, actualCostUsd: null }),
    ]);
    expect(s.totalCostUsd).toBeNull();
    expect(s.promptTokens).toBeNull();
    expect(s.completionTokens).toBe(12);
  });
});

describe('summarizeBenchmarkAttestations', () => {
  it('counts one success per candidate-task trajectory, not per request', () => {
    // one trajectory with two request records (attempts)
    const a = signed();
    const res = summarizeBenchmarkAttestations([a], { secret: SECRET });
    expect(res.rejected).toEqual([]);
    expect(res.byCandidate).toHaveLength(1);
    const c = res.byCandidate[0];
    expect(c.trajectories).toBe(1);
    expect(c.uniqueTasks).toBe(1);
    expect(c.verifiedSuccesses).toBe(1);
    expect(c.verifiedSuccessRate).toBe(1);
    // cost is the sum of both request records
    expect(c.totalCostUsd).toBeCloseTo(0.02, 10);
    expect(c.costPerVerifiedSuccessUsd).toBeCloseTo(0.02, 10);
  });

  it('deduplicates a repeated attestation for the same trajectory', () => {
    const a = signed();
    const res = summarizeBenchmarkAttestations([a, a], { secret: SECRET });
    expect(res.byCandidate[0].trajectories).toBe(1);
    expect(res.byCandidate[0].verifiedSuccesses).toBe(1);
    expect(res.byCandidate[0].totalCostUsd).toBeCloseTo(0.02, 10);
  });

  it('rejects contradictory outcomes inside one trajectory', () => {
    const pass = signed();
    const fail = signed({
      officialResult: { outcome: 'failure', score: 0 },
    });
    const res = summarizeBenchmarkAttestations([pass, fail], { secret: SECRET });
    expect(res.byCandidate).toEqual([]);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0].reasons.join(' ')).toContain('contradictory');
  });

  it('rejects a forged attestation and reports it', () => {
    const good = signed();
    const forged = signed({ attestationId: 'att-forged' }, 'wrong');
    const res = summarizeBenchmarkAttestations([good, forged], { secret: SECRET });
    expect(res.byCandidate).toHaveLength(1);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0].attestationId).toBe('att-forged');
    expect(res.rejected[0].reasons.join(' ')).toContain('signature');
  });

  it('aggregates multiple candidates and trajectories', () => {
    const a1 = signed({ attestationId: 'a1', trajectoryId: 't1-a', officialTaskId: 't1' });
    const a2 = signed({
      attestationId: 'a2',
      trajectoryId: 't2-a',
      officialTaskId: 't2',
      officialResult: { outcome: 'failure', score: 0 },
    });
    const b1 = signed({
      attestationId: 'b1',
      trajectoryId: 't1-b',
      officialTaskId: 't1',
      candidate: {
        provider: 'acme',
        model: 'other',
        modelVersion: '1',
        candidateId: 'acme/other@1',
      },
      cost: {
        requestRecords: [requestRecord('b1-req')],
        ...summarizeBenchmarkCost([requestRecord('b1-req')]),
      },
      attemptIds: ['b1-req'],
    });
    const res = summarizeBenchmarkAttestations([a1, a2, b1], { secret: SECRET });
    expect(res.byCandidate.map((c) => c.candidateId)).toEqual(['acme/coder@1', 'acme/other@1']);
    const coder = res.byCandidate.find((c) => c.candidateId === 'acme/coder@1')!;
    expect(coder.verifiedSuccesses).toBe(1);
    expect(coder.verifiedFailures).toBe(1);
    expect(coder.verifiedSuccessRate).toBeCloseTo(0.5, 10);
    expect(coder.totalCostUsd).toBeCloseTo(0.04, 10);
    expect(coder.costPerVerifiedSuccessUsd).toBeCloseTo(0.04, 10);
  });

  it('reports missing cost as null rather than zero', () => {
    const records = [requestRecord('a1', { actualCostUsd: null })];
    const a = signed({
      cost: { requestRecords: records, ...summarizeBenchmarkCost(records) },
      attemptIds: ['a1'],
    });
    const res = summarizeBenchmarkAttestations([a], { secret: SECRET });
    expect(res.byCandidate[0].totalCostUsd).toBeNull();
    expect(res.byCandidate[0].costPerVerifiedSuccessUsd).toBeNull();
  });

  it('reports mean agent completion time from agent timestamps only', () => {
    const a = signed();
    const res = summarizeBenchmarkAttestations([a], { secret: SECRET });
    expect(res.byCandidate[0].meanAgentTimeMs).toBe(5 * 60 * 1000);
  });
});


describe('requiredSharedTasksForNonInferiority', () => {
  it('returns a positive sample size that grows as the margin shrinks', () => {
    const n5 = requiredSharedTasksForNonInferiority({ baselineRate: 0.8, margin: 0.05 });
    const n10 = requiredSharedTasksForNonInferiority({ baselineRate: 0.8, margin: 0.1 });
    expect(n5).not.toBeNull();
    expect(n10).not.toBeNull();
    expect(n5!).toBeGreaterThan(n10!);
    expect(n5!).toBeGreaterThan(100);
  });

  it('returns null for invalid inputs', () => {
    expect(requiredSharedTasksForNonInferiority({ baselineRate: 0.8, margin: 0 })).toBeNull();
    expect(requiredSharedTasksForNonInferiority({ baselineRate: 0.8, margin: 0.9 })).toBeNull();
    expect(requiredSharedTasksForNonInferiority({ baselineRate: 1.2, margin: 0.05 })).toBeNull();
  });
});
