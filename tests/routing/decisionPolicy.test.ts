/**
 * Evidence-first pluggable decision-policy interface (ADR-011).
 */

import { describe, expect, it } from 'vitest';
import {
  DECISION_POLICY_SCHEMA_VERSION,
  DecisionPolicyRegistry,
  createCheapestEligiblePolicy,
  createDefaultDecisionPolicyRegistry,
  createLegacyHeuristicPolicy,
  createMemoryChallengerPolicy,
  createRandomEligiblePolicy,
  decisionPolicyConfigHash,
  evaluateDecisionEligibility,
  type DecisionCandidate,
  type DecisionInput,
  type DecisionPolicy,
} from '../../src/routing/decisionPolicy';
import type { RouteDecision } from '../../src/routing/advancedRouter';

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
    requestId: 'req-1',
    prompt: 'fix a bug in this typescript function',
    candidates: [
      candidate({ candidateId: 'acme/coder@1', model: 'coder', costPerMillionUsd: { input: 1, output: 2 } }),
      candidate({
        candidateId: 'acme/cheap@1',
        model: 'cheap',
        provider: 'acme',
        costPerMillionUsd: { input: 0.1, output: 0.2 },
      }),
      candidate({
        candidateId: 'acme/no-price@1',
        model: 'no-price',
        pricingKnown: false,
        costPerMillionUsd: null,
      }),
      candidate({
        candidateId: 'acme/no-tools@1',
        model: 'no-tools',
        supportsTools: null,
      }),
    ],
    constraints: {
      estimatedPromptTokens: 1000,
      estimatedCompletionTokens: 500,
    },
    ...overrides,
  };
}

describe('shared eligibility gate', () => {
  it('filters by explicit candidate pool', () => {
    const ctx = evaluateDecisionEligibility(
      input({ constraints: { allowedCandidates: ['acme/coder@1'] } })
    );
    expect(ctx.eligibleCandidateIds).toEqual(['acme/coder@1']);
    expect(ctx.eligibility.find((e) => e.candidateId === 'acme/cheap@1')?.reasons).toContain(
      'not_in_candidate_pool'
    );
  });

  it('filters unavailable candidates', () => {
    const ctx = evaluateDecisionEligibility(
      input({
        constraints: { allowedCandidates: ['acme/coder@1'] },
        candidates: [candidate({ available: false })],
      })
    );
    expect(ctx.eligibleCandidateIds).toEqual([]);
    expect(ctx.eligibility[0].reasons).toContain('unavailable');
  });

  it('treats an unknown capability as ineligible, never as true', () => {
    const ctx = evaluateDecisionEligibility(
      input({ constraints: { requireTools: true } })
    );
    const noTools = ctx.eligibility.find((e) => e.candidateId === 'acme/no-tools@1')!;
    expect(noTools.eligible).toBe(false);
    expect(noTools.reasons).toContain('missing_capability:tools');
    // coder and cheap declare supportsTools true; no-price also declares true
    expect(ctx.eligibleCandidateIds).toContain('acme/coder@1');
  });

  it('rejects a candidate whose context window is too small or unknown', () => {
    const ctx = evaluateDecisionEligibility(
      input({
        candidates: [
          candidate({ candidateId: 'acme/small@1', contextWindow: 100 }),
          candidate({ candidateId: 'acme/unknown-ctx@1', contextWindow: null }),
        ],
        constraints: { minContextTokens: 1000 },
      })
    );
    expect(ctx.eligibleCandidateIds).toEqual([]);
    expect(ctx.eligibility[0].reasons).toContain('context_window_insufficient');
    expect(ctx.eligibility[1].reasons).toContain('context_window_insufficient');
  });

  it('estimates request cost from known per-million prices', () => {
    const ctx = evaluateDecisionEligibility(input());
    // coder: 1000/1e6*1 + 500/1e6*2 = 0.001 + 0.001 = 0.002
    expect(ctx.estimatedCostUsdByCandidate['acme/coder@1']).toBeCloseTo(0.002, 12);
    expect(ctx.estimatedCostUsdByCandidate['acme/no-price@1']).toBeNull();
  });

  it('rejects a candidate with an unknown price when a budget ceiling is set', () => {
    const ctx = evaluateDecisionEligibility(
      input({ constraints: { estimatedPromptTokens: 1000, estimatedCompletionTokens: 500, maxCostPerRequestUsd: 0.01 } })
    );
    const noPrice = ctx.eligibility.find((e) => e.candidateId === 'acme/no-price@1')!;
    expect(noPrice.eligible).toBe(false);
    expect(noPrice.reasons).toContain('price_unknown_for_budget');
  });

  it('rejects a candidate over the budget ceiling', () => {
    const ctx = evaluateDecisionEligibility(
      input({ constraints: { estimatedPromptTokens: 1000, estimatedCompletionTokens: 500, maxCostPerRequestUsd: 0.001 } })
    );
    const coder = ctx.eligibility.find((e) => e.candidateId === 'acme/coder@1')!;
    expect(coder.eligible).toBe(false);
    expect(coder.reasons).toContain('over_budget');
  });

  it('leaves a budget-free unknown price eligible but with null cost', () => {
    const ctx = evaluateDecisionEligibility(input());
    const noPrice = ctx.eligibility.find((e) => e.candidateId === 'acme/no-price@1')!;
    expect(noPrice.eligible).toBe(true);
    expect(noPrice.estimatedCostUsd).toBeNull();
  });
});

describe('legacy heuristic policy', () => {
  it('is the only non-shadow default policy', () => {
    const policy = createLegacyHeuristicPolicy();
    expect(policy.id).toBe('legacy_heuristic');
    expect(policy.shadowOnly).toBe(false);
    expect(policy.configHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('maps the legacy routeQueryLegacy result onto eligible candidates', () => {
    const fakeSelector = (): RouteDecision => ({
      query: 'q',
      features: {} as never,
      primary_model: 'cheap',
      fallback_models: ['coder'],
      confidence: 0.9,
      reasoning: 'legacy picked cheap',
      estimated_cost: 0.0001,
      estimated_cost_known: true,
      estimated_latency_ms: 100,
      provider_type: 'cheap',
    });
    const policy = createLegacyHeuristicPolicy({ selector: fakeSelector });
    const ctx = evaluateDecisionEligibility(input());
    const out = policy.decide(input(), ctx);
    expect(out.selectedCandidateId).toBe('acme/cheap@1');
    expect(out.rankedCandidateIds[0]).toBe('acme/cheap@1');
    expect(out.rankedCandidateIds).toContain('acme/coder@1');
    expect(out.reasonCodes).toContain('legacy_heuristic');
    expect(out.reasoning).toBe('legacy picked cheap');
    expect(out.estimatedCostUsd).toBeCloseTo(0.0001, 10);
  });

  it('never selects a candidate rejected by the shared gate', () => {
    const fakeSelector = (): RouteDecision => ({
      query: 'q',
      features: {} as never,
      primary_model: 'no-tools',
      fallback_models: ['coder'],
      confidence: 0.9,
      reasoning: 'legacy picked an ineligible model',
      estimated_cost: 0.0001,
      estimated_cost_known: true,
      estimated_latency_ms: 100,
      provider_type: 'cheap',
    });
    const policy = createLegacyHeuristicPolicy({ selector: fakeSelector });
    const ctx = evaluateDecisionEligibility(input({ constraints: { requireTools: true } }));
    const out = policy.decide(input({ constraints: { requireTools: true } }), ctx);
    // no-tools is ineligible, so the next eligible fallback (coder) is selected
    expect(out.selectedCandidateId).toBe('acme/coder@1');
    expect(out.selectedCandidateId).not.toBe('acme/no-tools@1');
  });

  it('returns no selection when no candidate is eligible', () => {
    const policy = createLegacyHeuristicPolicy();
    const inp = input({ constraints: { allowedCandidates: [] } });
    const out = policy.decide(inp, evaluateDecisionEligibility(inp));
    expect(out.selectedCandidateId).toBeNull();
    expect(out.reasonCodes).toContain('no_eligible_candidate');
  });
});

describe('memory challenger policy', () => {
  it('is shadow-only and backs off with no evidence', () => {
    const policy = createMemoryChallengerPolicy();
    expect(policy.shadowOnly).toBe(true);
    const inp = input({
      taskSignature: {
        schemaVersion: 'task-signature-v1',
        featureSchemaVersion: 'task-signature-v1',
        intent: 'code',
        language: 'en',
        taskNiche: { coding: 1 },
        complexity: 0.3,
        reasoningDepth: 0.5,
        riskClass: 'low',
        contextSizeTokens: 800,
        modality: 'text',
        outputContract: 'code',
        toolsRequired: ['build'],
        executionMode: 'non_stream',
        taskFingerprint: 'a'.repeat(64),
        promptChars: 100,
      },
    });
    const out = policy.decide(inp, evaluateDecisionEligibility(inp));
    expect(out.selectedCandidateId).toBeNull();
    expect(out.reasonCodes).toContain('no_evidence');
    expect(out.shadowOnly).toBe(true);
    expect(out.fellBackToLegacy).toBe(true);
  });

  it('returns no selection when no task signature is supplied', () => {
    const policy = createMemoryChallengerPolicy();
    const inp = input();
    const out = policy.decide(inp, evaluateDecisionEligibility(inp));
    expect(out.reasonCodes).toContain('no_task_signature');
  });
});

describe('stateless baseline policies', () => {
  it('cheapest_eligible picks the lowest known estimated cost', () => {
    const policy = createCheapestEligiblePolicy();
    const inp = input();
    const out = policy.decide(inp, evaluateDecisionEligibility(inp));
    expect(out.selectedCandidateId).toBe('acme/cheap@1');
    expect(out.estimatedCostUsd).toBeCloseTo(0.0002, 12);
    expect(out.reasonCodes).toContain('cheapest_eligible');
  });

  it('cheapest_eligible never treats an unknown price as free', () => {
    const policy = createCheapestEligiblePolicy();
    const inp = input({
      candidates: [candidate({ candidateId: 'acme/no-price@1', pricingKnown: false, costPerMillionUsd: null })],
    });
    const out = policy.decide(inp, evaluateDecisionEligibility(inp));
    expect(out.selectedCandidateId).toBeNull();
    expect(out.reasonCodes).toContain('no_known_price_estimate');
  });

  it('random_eligible is deterministic for a seed and only picks eligible candidates', () => {
    const p1 = createRandomEligiblePolicy(1337);
    const p2 = createRandomEligiblePolicy(1337);
    const inp = input({ constraints: { allowedCandidates: ['acme/coder@1', 'acme/cheap@1'] } });
    const o1 = p1.decide(inp, evaluateDecisionEligibility(inp));
    const o2 = p2.decide(inp, evaluateDecisionEligibility(inp));
    expect(o1.selectedCandidateId).toBe(o2.selectedCandidateId);
    expect(['acme/coder@1', 'acme/cheap@1']).toContain(o1.selectedCandidateId);
    // different request ids can pick different candidates
    const picks = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const inpI = { ...inp, requestId: `req-${i}` };
      picks.add(p1.decide(inpI, evaluateDecisionEligibility(inpI)).selectedCandidateId!);
    }
    expect(picks.size).toBeGreaterThan(1);
  });

  it('returns no selection when nothing is eligible', () => {
    const policy = createRandomEligiblePolicy();
    const inp = input({ constraints: { allowedCandidates: [] } });
    const out = policy.decide(inp, evaluateDecisionEligibility(inp));
    expect(out.selectedCandidateId).toBeNull();
    expect(out.reasonCodes).toContain('no_eligible_candidate');
  });
});

describe('query-neighbour policy (RouterEval-style, shadow-only)', () => {
  const sig = {
    schemaVersion: 'task-signature-v1',
    featureSchemaVersion: 'task-signature-v1',
    intent: 'code',
    language: 'en',
    taskNiche: { coding: 1 },
    complexity: 0.3,
    reasoningDepth: 0.5,
    riskClass: 'low',
    contextSizeTokens: 800,
    modality: 'text',
    outputContract: 'code',
    toolsRequired: ['build'],
    executionMode: 'non_stream',
    taskFingerprint: 'a'.repeat(64),
    promptChars: 100,
  } as const;

  it('is shadow-only and backs off with no neighbour tasks', () => {
    const policy = createDefaultDecisionPolicyRegistry().get('query_neighbour')!;
    expect(policy.shadowOnly).toBe(true);
    const inp = input({ taskSignature: sig as never });
    const out = policy.decide(inp, evaluateDecisionEligibility(inp));
    expect(out.selectedCandidateId).toBeNull();
    expect(out.reasonCodes).toContain('no_neighbour_evidence');
    expect(out.fellBackToLegacy).toBe(true);
  });

  it('selects using neighbour tasks derived from signature terms', async () => {
    const { signatureTerms } = await import('../../src/learning/retrieval');
    const terms = signatureTerms(sig as never);
    const registry = createDefaultDecisionPolicyRegistry();
    const inp = input({
      taskSignature: sig as never,
      neighbourTasks: [
        {
          taskId: 'n1',
          terms,
          outcomes: [
            { candidateId: 'acme/coder@1', outcome: 'success' },
            { candidateId: 'acme/cheap@1', outcome: 'failure' },
          ],
        },
        {
          taskId: 'n2',
          terms,
          outcomes: [
            { candidateId: 'acme/coder@1', outcome: 'success' },
            { candidateId: 'acme/cheap@1', outcome: 'failure' },
          ],
        },
      ],
    });
    const out = registry.decide('query_neighbour', inp);
    expect(out.selectedCandidateId).toBe('acme/coder@1');
    expect(out.evidenceIds).toEqual(['n1', 'n2']);
    expect(out.estimatedSuccessProbability).toBe(1);
    expect(out.shadowOnly).toBe(true);
  });

  it('never selects a candidate outside the eligible set', async () => {
    const { signatureTerms } = await import('../../src/learning/retrieval');
    const terms = signatureTerms(sig as never);
    const registry = createDefaultDecisionPolicyRegistry();
    const inp = input({
      taskSignature: sig as never,
      constraints: { allowedCandidates: ['acme/cheap@1'] },
      neighbourTasks: [
        {
          taskId: 'n1',
          terms,
          outcomes: [
            { candidateId: 'acme/coder@1', outcome: 'success' },
            { candidateId: 'acme/cheap@1', outcome: 'failure' },
          ],
        },
      ],
    });
    const out = registry.decide('query_neighbour', inp);
    expect(out.selectedCandidateId).toBe('acme/cheap@1');
    expect(['acme/coder@1', 'acme/cheap@1']).toContain(out.selectedCandidateId);
  });
});

describe('DecisionPolicyRegistry', () => {
  it('registers the four built-in policies', () => {
    const registry = createDefaultDecisionPolicyRegistry();
    const ids = registry.list().map((p) => p.id).sort();
    expect(ids).toEqual([
      'cheapest_eligible',
      'legacy_heuristic',
      'memory_challenger',
      'query_neighbour',
      'random_eligible',
    ]);
    for (const d of registry.list()) {
      expect(d.version).toBeTruthy();
      expect(d.configHash).toMatch(/^[0-9a-f]{64}$/);
      expect(typeof d.shadowOnly).toBe('boolean');
      expect(d.description).toBeTruthy();
    }
  });

  it('rejects duplicate registration and unknown policy ids', () => {
    const registry = new DecisionPolicyRegistry();
    registry.register(createLegacyHeuristicPolicy());
    expect(() => registry.register(createLegacyHeuristicPolicy())).toThrow(/already registered/);
    expect(() => registry.decide('nope', input())).toThrow(/Unknown decision policy/);
  });

  it('enforces the shared eligibility gate on a misbehaving custom policy', () => {
    const rogue: DecisionPolicy = {
      id: 'rogue',
      version: '1',
      shadowOnly: true,
      description: 'tries to select an ineligible candidate',
      configHash: decisionPolicyConfigHash({ id: 'rogue' }),
      decide(_inp, _ctx) {
        return {
          schemaVersion: DECISION_POLICY_SCHEMA_VERSION,
          policyId: 'rogue',
          policyVersion: '1',
          policyConfigHash: decisionPolicyConfigHash({ id: 'rogue' }),
          selectedCandidateId: 'acme/no-tools@1',
          selectedModel: 'no-tools',
          rankedCandidateIds: ['acme/no-tools@1'],
          reasonCodes: ['rogue'],
          reasoning: 'picking an ineligible candidate',
          estimatedCostUsd: null,
          estimatedCostKnown: false,
          estimatedSuccessProbability: null,
          evidenceIds: [],
          shadowOnly: true,
          fellBackToLegacy: false,
          eligibility: [],
          latencyMs: 0,
        };
      },
    };
    const registry = new DecisionPolicyRegistry().register(rogue);
    const inp = input({ constraints: { requireTools: true } });
    const out = registry.decide('rogue', inp);
    // no-tools has supportsTools null -> ineligible under requireTools
    expect(out.selectedCandidateId).toBeNull();
    expect(out.reasonCodes).toContain('eligibility_gate_rejected_selection');
  });

  it('every built-in policy receives the same eligible candidate set and constraints', () => {
    const registry = createDefaultDecisionPolicyRegistry({
      legacySelector: (): RouteDecision => ({
        query: 'q',
        features: {} as never,
        primary_model: 'coder',
        fallback_models: [],
        confidence: 0.5,
        reasoning: 'test',
        estimated_cost: 0.001,
        estimated_cost_known: true,
        estimated_latency_ms: 10,
        provider_type: 'mid',
      }),
    });
    const inp = input({ constraints: { requireTools: true, allowedCandidates: ['acme/coder@1', 'acme/cheap@1'] } });
    const ctx = registry.evaluateEligibility(inp);
    expect(ctx.eligibleCandidateIds.sort()).toEqual(['acme/cheap@1', 'acme/coder@1']);
    for (const d of registry.list()) {
      const out = registry.decide(d.id, inp);
      expect(out.eligibility).toEqual(ctx.eligibility);
      if (out.selectedCandidateId != null) {
        expect(ctx.eligibleCandidateIds).toContain(out.selectedCandidateId);
      }
      expect(out.schemaVersion).toBe(DECISION_POLICY_SCHEMA_VERSION);
      expect(out.policyId).toBe(d.id);
      expect(out.latencyMs).toBeGreaterThanOrEqual(0);
    }
  });
});
