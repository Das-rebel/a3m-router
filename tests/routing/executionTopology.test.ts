/**
 * Execution topology decision (ADR-012): model choice is separate from how
 * many calls are made and in which order.
 */

import { describe, expect, it } from 'vitest';
import {
  CODING_STAGES,
  EXECUTION_TOPOLOGIES,
  EXECUTION_TOPOLOGY_DEFAULTS,
  EXECUTION_TOPOLOGY_SCHEMA_VERSION,
  decideExecutionTopology,
  type ExecutionTopologyInput,
} from '../../src/routing/executionTopology';

function topo(overrides: Partial<ExecutionTopologyInput> = {}) {
  return decideExecutionTopology({
    selectedCandidateId: 'acme/a@1',
    fallbackCandidateIds: ['acme/b@1'],
    viableCandidateCount: 2,
    ...overrides,
  });
}

describe('execution topology', () => {
  it('declares schema, topology names and defaults', () => {
    expect(EXECUTION_TOPOLOGY_SCHEMA_VERSION).toBe('execution-topology-v1');
    expect(EXECUTION_TOPOLOGIES).toEqual([
      'single',
      'sequential_fallback',
      'bounded_parallel_ensemble',
    ]);
    expect(CODING_STAGES).toContain('repair');
    expect(EXECUTION_TOPOLOGY_DEFAULTS.ensembleBenefitThreshold).toBe(0.6);
    expect(EXECUTION_TOPOLOGY_DEFAULTS.maxParallelCallsDefault).toBe(3);
    expect(EXECUTION_TOPOLOGY_DEFAULTS.maxParallelCallsCap).toBe(5);
  });

  it('returns no calls when no candidate was selected', () => {
    const d = decideExecutionTopology({ selectedCandidateId: null });
    expect(d.topology).toBe('single');
    expect(d.maxCalls).toBe(0);
    expect(d.candidateIds).toEqual([]);
    expect(d.reasonCodes).toEqual(['no_selected_candidate']);
  });

  it('defaults to a single call for an ordinary cost-sensitive request', () => {
    const d = topo();
    expect(d.topology).toBe('single');
    expect(d.maxCalls).toBe(1);
    expect(d.candidateIds).toEqual(['acme/a@1']);
    expect(d.reasonCodes).toEqual(['single_default']);
  });

  it('deduplicates candidates and never includes the selected one twice', () => {
    const d = topo({
      fallbackCandidateIds: ['acme/a@1', 'acme/b@1', 'acme/b@1', ''],
    });
    // no fallback escalation without a trigger, so single
    expect(d.topology).toBe('single');
    expect(d.candidateIds).toEqual(['acme/a@1']);
    // with a trigger, the candidates are deduped and selected is first
    const d2 = topo({
      fallbackCandidateIds: ['acme/a@1', 'acme/b@1', 'acme/b@1'],
      providerDegraded: true,
    });
    expect(d2.candidateIds).toEqual(['acme/a@1', 'acme/b@1']);
  });

  it('uses sequential fallback on a degraded provider', () => {
    const d = topo({ providerDegraded: true });
    expect(d.topology).toBe('sequential_fallback');
    expect(d.maxCalls).toBeGreaterThanOrEqual(2);
    expect(d.candidateIds).toEqual(['acme/a@1', 'acme/b@1']);
    expect(d.reasonCodes).toContain('provider_degraded');
  });

  it('uses sequential fallback for high-risk tasks', () => {
    const d = topo({ riskClass: 'high' });
    expect(d.topology).toBe('sequential_fallback');
    expect(d.reasonCodes).toContain('risk_high');
  });

  it('uses sequential fallback in the repair and verify stages', () => {
    expect(topo({ stage: 'repair' }).topology).toBe('sequential_fallback');
    expect(topo({ stage: 'verify' }).topology).toBe('sequential_fallback');
    expect(topo({ stage: 'plan' }).topology).toBe('single');
    expect(topo({ stage: 'observe' }).topology).toBe('single');
  });

  it('does not use sequential fallback when there is no fallback candidate', () => {
    const d = topo({ fallbackCandidateIds: [], providerDegraded: true, riskClass: 'high' });
    expect(d.topology).toBe('single');
  });

  it('uses a bounded parallel ensemble when benefit and budget justify it', () => {
    const d = topo({
      fallbackCandidateIds: ['acme/b@1', 'acme/c@1', 'acme/d@1'],
      viableCandidateCount: 4,
      expectedEnsembleBenefit: 0.8,
      remainingBudgetUsd: 1.0,
      estimatedCallCostUsd: 0.1,
      maxParallelCalls: 3,
    });
    expect(d.topology).toBe('bounded_parallel_ensemble');
    expect(d.maxCalls).toBe(3);
    expect(d.candidateIds).toHaveLength(3);
    expect(d.reasonCodes).toContain('bounded_parallel_ensemble');
  });

  it('bounds the ensemble by what the remaining budget affords', () => {
    const d = topo({
      fallbackCandidateIds: ['acme/b@1', 'acme/c@1', 'acme/d@1'],
      viableCandidateCount: 4,
      expectedEnsembleBenefit: 0.9,
      remainingBudgetUsd: 0.25,
      estimatedCallCostUsd: 0.1,
      maxParallelCalls: 5,
    });
    expect(d.topology).toBe('bounded_parallel_ensemble');
    expect(d.maxCalls).toBe(2);
    expect(d.candidateIds).toEqual(['acme/a@1', 'acme/b@1']);
    expect(d.reasonCodes).toContain('affordable_calls:2');
  });

  it('never chooses an ensemble when benefit is below the threshold or unknown', () => {
    expect(
      topo({
        expectedEnsembleBenefit: 0.59,
        remainingBudgetUsd: 10,
        estimatedCallCostUsd: 0.1,
      }).topology
    ).toBe('single');
    expect(
      topo({
        expectedEnsembleBenefit: null,
        remainingBudgetUsd: 10,
        estimatedCallCostUsd: 0.1,
      }).topology
    ).toBe('single');
  });

  it('never chooses an ensemble when budget or call cost is unknown', () => {
    expect(
      topo({
        expectedEnsembleBenefit: 0.9,
        remainingBudgetUsd: null,
        estimatedCallCostUsd: 0.1,
      }).topology
    ).toBe('single');
    expect(
      topo({
        expectedEnsembleBenefit: 0.9,
        remainingBudgetUsd: 10,
        estimatedCallCostUsd: null,
      }).topology
    ).toBe('single');
  });

  it('never chooses an ensemble when the budget cannot afford two calls', () => {
    const d = topo({
      expectedEnsembleBenefit: 0.9,
      remainingBudgetUsd: 0.15,
      estimatedCallCostUsd: 0.1,
    });
    expect(d.topology).toBe('single');
  });

  it('never chooses an ensemble with fewer than two viable candidates', () => {
    const d = topo({
      fallbackCandidateIds: [],
      viableCandidateCount: 1,
      expectedEnsembleBenefit: 0.9,
      remainingBudgetUsd: 10,
      estimatedCallCostUsd: 0.1,
    });
    expect(d.topology).toBe('single');
  });

  it('caps maxParallelCalls at 5 and clamps invalid values', () => {
    const d = topo({
      fallbackCandidateIds: ['acme/b@1', 'acme/c@1', 'acme/d@1', 'acme/e@1', 'acme/f@1'],
      viableCandidateCount: 6,
      expectedEnsembleBenefit: 0.9,
      remainingBudgetUsd: 100,
      estimatedCallCostUsd: 0.1,
      maxParallelCalls: 99,
    });
    expect(d.maxCalls).toBe(5);
    const d2 = topo({
      expectedEnsembleBenefit: 0.9,
      remainingBudgetUsd: 100,
      estimatedCallCostUsd: 0.1,
      maxParallelCalls: 0,
    });
    // clamped to 1 -> ensemble requires >= 2 parallel calls -> single
    expect(d2.topology).toBe('single');
  });

  it('is deterministic', () => {
    const i: ExecutionTopologyInput = {
      selectedCandidateId: 'acme/a@1',
      fallbackCandidateIds: ['acme/b@1'],
      viableCandidateCount: 2,
      providerDegraded: true,
    };
    expect(decideExecutionTopology(i)).toEqual(decideExecutionTopology(i));
  });
});
