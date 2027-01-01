/**
 * Decision-policy shadow recorder and scoreboard (ADR-011 / ADR-012).
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DECISION_POLICY_SHADOW_SCHEMA_VERSION,
  InMemoryDecisionPolicyShadowSink,
  JsonlDecisionPolicyShadowSink,
  getDecisionPolicyShadowSink,
  recordDecisionPolicyShadow,
  resetDecisionPolicyShadowSinkForTests,
  setDecisionPolicyShadowSink,
  summarizeDecisionPolicyShadow,
  type DecisionPolicyShadowRecord,
} from '../../src/routing/decisionPolicyShadow';
import {
  DecisionPolicyRegistry,
  createCheapestEligiblePolicy,
  createDefaultDecisionPolicyRegistry,
  createLegacyHeuristicPolicy,
  type DecisionCandidate,
  type DecisionInput,
  type DecisionPolicy,
} from '../../src/routing/decisionPolicy';
import {
  invalidateProfileCache,
  resetDiversityState,
  routeQuery,
  routeQueryLegacy,
} from '../../src/routing/advancedRouter';
import { registerProvider, deregisterProvider } from '../../src/providers/providerConfig';
import { globalEcosystemRouter } from '../../src/routing/ecosystemRouter';

function candidate(overrides: Partial<DecisionCandidate> = {}): DecisionCandidate {
  return {
    candidateId: 'acme/coder@1',
    model: 'coder',
    provider: 'acme',
    modelVersion: '1',
    available: true,
    supportsTools: true,
    supportsStreaming: true,
    supportsMultimodal: false,
    contextWindow: 100000,
    pricingKnown: true,
    costPerMillionUsd: { input: 1, output: 2 },
    ...overrides,
  };
}

function input(overrides: Partial<DecisionInput> = {}): DecisionInput {
  return {
    requestId: 'req-shadow-1',
    prompt: 'fix a bug in this typescript function',
    candidates: [
      candidate({ candidateId: 'acme/coder@1', model: 'coder', costPerMillionUsd: { input: 1, output: 2 } }),
      candidate({ candidateId: 'acme/cheap@1', model: 'cheap', costPerMillionUsd: { input: 0.1, output: 0.2 } }),
    ],
    constraints: { estimatedPromptTokens: 1000, estimatedCompletionTokens: 500 },
    ...overrides,
  };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'a3m-shadow-'));
  resetDecisionPolicyShadowSinkForTests();
});

afterEach(() => {
  resetDecisionPolicyShadowSinkForTests();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('recordDecisionPolicyShadow', () => {
  it('records a shadow-only policy recommendation next to the legacy choice', () => {
    const registry = createDefaultDecisionPolicyRegistry();
    const record = recordDecisionPolicyShadow({
      requestId: 'req-1',
      policyId: 'cheapest_eligible',
      input: input(),
      legacyCandidateId: 'acme/coder@1',
      registry,
      nowMs: Date.parse('2026-12-31T00:00:00.000Z'),
    });
    expect(record).not.toBeNull();
    const r = record!;
    expect(r.schemaVersion).toBe(DECISION_POLICY_SHADOW_SCHEMA_VERSION);
    expect(r.policyId).toBe('cheapest_eligible');
    expect(r.shadowOnly).toBe(true);
    expect(r.legacyCandidateId).toBe('acme/coder@1');
    expect(r.policyCandidateId).toBe('acme/cheap@1');
    expect(r.agreement).toBe(false);
    expect(r.topology).toBe('single');
    expect(r.reasonCodes).toContain('cheapest_eligible');
    expect(r.timestamp).toBe('2026-12-31T00:00:00.000Z');
    expect(getDecisionPolicyShadowSink().all()).toHaveLength(1);
  });

  it('marks agreement when the policy picks the same candidate as legacy', () => {
    const registry = createDefaultDecisionPolicyRegistry();
    const r = recordDecisionPolicyShadow({
      requestId: 'req-2',
      policyId: 'cheapest_eligible',
      input: input(),
      legacyCandidateId: 'acme/cheap@1',
      registry,
    })!;
    expect(r.agreement).toBe(true);
  });

  it('does not store prompt or completion text', () => {
    const registry = createDefaultDecisionPolicyRegistry();
    const r = recordDecisionPolicyShadow({
      requestId: 'req-3',
      policyId: 'cheapest_eligible',
      input: input({ prompt: 'SECRET_PROMPT_TEXT' }),
      legacyCandidateId: null,
      registry,
    })!;
    expect(JSON.stringify(r)).not.toContain('SECRET_PROMPT_TEXT');
    expect('prompt' in r).toBe(false);
  });

  it('returns null for the non-shadow legacy policy (it is the incumbent, not a shadow)', () => {
    const registry = createDefaultDecisionPolicyRegistry();
    const r = recordDecisionPolicyShadow({
      requestId: 'req-4',
      policyId: 'legacy_heuristic',
      input: input(),
      legacyCandidateId: 'acme/coder@1',
      registry,
    });
    expect(r).toBeNull();
    expect(getDecisionPolicyShadowSink().all()).toHaveLength(0);
  });

  it('returns null for an unknown policy without throwing', () => {
    const registry = createDefaultDecisionPolicyRegistry();
    expect(
      recordDecisionPolicyShadow({
        requestId: 'req-5',
        policyId: 'does-not-exist',
        input: input(),
        legacyCandidateId: 'acme/coder@1',
        registry,
      })
    ).toBeNull();
  });

  it('swallows a throwing shadow policy without affecting anything', () => {
    const throwing: DecisionPolicy = {
      id: 'throwing_shadow',
      version: '1',
      shadowOnly: true,
      description: 'throws',
      configHash: '0'.repeat(64),
      decide() {
        throw new Error('boom');
      },
    };
    const registry = new DecisionPolicyRegistry().register(throwing);
    const r = recordDecisionPolicyShadow({
      requestId: 'req-6',
      policyId: 'throwing_shadow',
      input: input(),
      legacyCandidateId: 'acme/coder@1',
      registry,
    });
    expect(r).toBeNull();
    expect(getDecisionPolicyShadowSink().all()).toHaveLength(0);
  });

  it('persists to a JSONL file and reads back', () => {
    const path = join(tmpDir, 'shadow.jsonl');
    setDecisionPolicyShadowSink(new JsonlDecisionPolicyShadowSink(path));
    const registry = createDefaultDecisionPolicyRegistry();
    recordDecisionPolicyShadow({
      requestId: 'req-7',
      policyId: 'cheapest_eligible',
      input: input(),
      legacyCandidateId: 'acme/coder@1',
      registry,
    });
    recordDecisionPolicyShadow({
      requestId: 'req-8',
      policyId: 'cheapest_eligible',
      input: input(),
      legacyCandidateId: 'acme/cheap@1',
      registry,
    });
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const sink = new JsonlDecisionPolicyShadowSink(path);
    expect(sink.all()).toHaveLength(2);
    expect(sink.all()[1].agreement).toBe(true);
  });

  it('supports an in-memory sink via setDecisionPolicyShadowSink', () => {
    const sink = new InMemoryDecisionPolicyShadowSink();
    setDecisionPolicyShadowSink(sink);
    const registry = createDefaultDecisionPolicyRegistry();
    recordDecisionPolicyShadow({
      requestId: 'req-9',
      policyId: 'cheapest_eligible',
      input: input(),
      legacyCandidateId: 'acme/coder@1',
      registry,
    });
    expect(sink.all()).toHaveLength(1);
  });
});

describe('summarizeDecisionPolicyShadow', () => {
  const base = (
    overrides: Partial<DecisionPolicyShadowRecord>
  ): DecisionPolicyShadowRecord => ({
    schemaVersion: DECISION_POLICY_SHADOW_SCHEMA_VERSION,
    requestId: 'r',
    timestamp: '2026-12-31T00:00:00.000Z',
    policyId: 'p1',
    policyVersion: '1',
    policyConfigHash: '0'.repeat(64),
    shadowOnly: true,
    legacyCandidateId: 'a',
    policyCandidateId: 'b',
    agreement: false,
    topology: 'single',
    reasonCodes: ['x'],
    reasoning: 'r',
    evidenceIds: [],
    estimatedSuccessProbability: null,
    estimatedCostUsd: null,
    ...overrides,
  });

  it('computes agreement rate, candidate counts, topology and reason code counts per policy', () => {
    const records = [
      base({ requestId: '1', policyCandidateId: 'a', agreement: true, topology: 'single', reasonCodes: ['x', 'y'] }),
      base({ requestId: '2', policyCandidateId: 'b', agreement: false, topology: 'single', reasonCodes: ['x'] }),
      base({ requestId: '3', policyId: 'p2', policyCandidateId: 'a', agreement: true, topology: 'sequential_fallback', reasonCodes: ['z'] }),
    ];
    const s = summarizeDecisionPolicyShadow(records);
    expect(s.totalRecords).toBe(3);
    expect(s.byPolicy.map((p) => p.policyId)).toEqual(['p1', 'p2']);
    const p1 = s.byPolicy[0];
    expect(p1.decisions).toBe(2);
    expect(p1.agreements).toBe(1);
    expect(p1.agreementRate).toBe(0.5);
    expect(p1.distinctPolicyCandidates).toBe(2);
    expect(p1.policyCandidateCounts).toEqual({ a: 1, b: 1 });
    expect(p1.topologyCounts).toEqual({ single: 2 });
    expect(p1.reasonCodeCounts).toEqual({ x: 2, y: 1 });
    const p2 = s.byPolicy[1];
    expect(p2.agreementRate).toBe(1);
    expect(p2.topologyCounts).toEqual({ sequential_fallback: 1 });
  });

  it('handles an empty record set', () => {
    expect(summarizeDecisionPolicyShadow([])).toEqual({ totalRecords: 0, byPolicy: [] });
  });
});

describe('routeQuery shadow integration', () => {
  const originalPolicyEnv = process.env.A3M_DECISION_POLICY;

  function registerProviders() {
    registerProvider('cheap', {
      id: 'cheap', name: 'CheapCo', baseUrl: 'https://cheap.invalid', apiKeyEnv: '',
      apiKey: 'test-key-not-real', models: ['m'], costPerK: { input: 0.1, output: 0.1 },
      tier: 'budget', format: 'openai', type: 'api', priority: 10, maxTokens: 8192,
    });
    registerProvider('premium', {
      id: 'premium', name: 'PremiumCo', baseUrl: 'https://premium.invalid', apiKeyEnv: '',
      apiKey: 'test-key-not-real', models: ['m'], costPerK: { input: 5, output: 15 },
      tier: 'premium', format: 'openai', type: 'api', priority: 20, maxTokens: 8192,
    });
    invalidateProfileCache();
  }

  afterEach(() => {
    for (const id of ['cheap', 'premium']) deregisterProvider(id);
    invalidateProfileCache();
    resetDiversityState();
    if (originalPolicyEnv === undefined) delete process.env.A3M_DECISION_POLICY;
    else process.env.A3M_DECISION_POLICY = originalPolicyEnv;
    globalEcosystemRouter.resetAll();
    globalEcosystemRouter.disable();
  });

  it('records a shadow decision when A3M_DECISION_POLICY is a shadow policy, without changing routeQuery', () => {
    registerProviders();
    process.env.A3M_DECISION_POLICY = 'random_eligible';
    resetDiversityState();
    const legacy = routeQueryLegacy('hi there', ['cheap/m', 'premium/m'], 1.0);
    resetDiversityState();
    const viaQuery = routeQuery('hi there', ['cheap/m', 'premium/m'], 1.0);
    // parity: the shadow policy does not change production routing
    expect(viaQuery).toEqual(legacy);
    const records = getDecisionPolicyShadowSink().all();
    expect(records).toHaveLength(1);
    expect(records[0].policyId).toBe('random_eligible');
    expect(['cheap/m@unknown', 'premium/m@unknown']).toContain(records[0].policyCandidateId);
    expect(records[0].legacyCandidateId).toBeTruthy();
    expect(records[0].shadowOnly).toBe(true);
    expect(records[0].reasonCodes).toContain('random_eligible');
    // no prompt text recorded
    expect(JSON.stringify(records[0])).not.toContain('hi there');
  });

  it('records nothing for the production legacy policy', () => {
    registerProviders();
    process.env.A3M_DECISION_POLICY = 'legacy_heuristic';
    resetDiversityState();
    routeQuery('hi there', ['cheap/m', 'premium/m'], 1.0);
    expect(getDecisionPolicyShadowSink().all()).toHaveLength(0);
  });
});
