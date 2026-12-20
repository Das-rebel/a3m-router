/**
 * Execution planning: choose ONE bounded execution mode for a request.
 *
 * The planner never turns every request into a multi-agent workflow. It picks
 * the cheapest mode that can plausibly meet the quality target, and every mode
 * is capped by the policy and the remaining budget. It is not wired into the
 * production request path; the default policy is single-call.
 */

import type { TaskContext } from '../intelligence/taskContext';
import type { Candidate } from '../decision/candidateEligibility';
import type { MonteCarloResult } from '../decision/monteCarloEngine';
import type { BudgetController } from '../decision/budgetController';

export type ExecutionMode = 'direct' | 'escalation' | 'parallel' | 'agentic' | 'verified_ensemble';

export interface HarnessPolicy {
  maxModelCalls: number;
  maxToolCalls: number;
  maxParallelism: number;
  maxCostUsd: number;
  maxWallClockMs: number;
  allowEscalation: boolean;
  allowParallel: boolean;
  allowEnsemble: boolean;
  /** Above this P(best), one call is enough. */
  directProbBestThreshold: number;
  /** Treat top candidates as tied when expected utilities differ by less than this. */
  parallelUtilityMargin: number;
}

/** Conservative default: exactly the current single-response behaviour. */
export const DEFAULT_HARNESS_POLICY: HarnessPolicy = {
  maxModelCalls: 1,
  maxToolCalls: 0,
  maxParallelism: 1,
  maxCostUsd: 0.05,
  maxWallClockMs: 30_000,
  allowEscalation: false,
  allowParallel: false,
  allowEnsemble: false,
  directProbBestThreshold: 0.7,
  parallelUtilityMargin: 0.05,
};

export interface PlanInput {
  task: TaskContext;
  decision: MonteCarloResult;
  budget: BudgetController;
  policy?: Partial<HarnessPolicy>;
  /** Positive only when independent evaluation demonstrated a marginal gain. */
  verifiedMarginalGain?: number;
}

export interface ExecutionPlan {
  mode: ExecutionMode;
  candidates: Candidate[];
  rationale: string;
  maxModelCalls: number;
  maxToolCalls: number;
  maxParallelism: number;
  requiresVerification: boolean;
  /** True when there is nothing to execute (no eligible candidate). */
  terminalIfEmpty: boolean;
}

/**
 * @param eligible candidates that already passed the HARD gates
 */
export function planExecution(input: PlanInput, eligible: Candidate[]): ExecutionPlan {
  const policy: HarnessPolicy = { ...DEFAULT_HARNESS_POLICY, ...input.policy };
  const budget = input.budget;
  const maxModelCalls = Math.max(0, Math.min(policy.maxModelCalls, budget.remainingModelCalls));
  const maxToolCalls = Math.max(0, Math.min(policy.maxToolCalls, budget.remainingToolCalls));
  const maxParallelism = Math.max(1, Math.min(policy.maxParallelism, Math.max(1, maxModelCalls)));
  const base = { maxModelCalls, maxToolCalls, maxParallelism, requiresVerification: false, terminalIfEmpty: false };

  if (eligible.length === 0 || maxModelCalls === 0 || budget.exhausted() !== null) {
    return {
      ...base,
      mode: 'direct',
      candidates: [],
      rationale: eligible.length === 0 ? 'no_eligible_candidates' : 'budget_exhausted',
      terminalIfEmpty: true,
    };
  }

  const byId = new Map(eligible.map((c) => [c.id, c]));
  const ranked = [...input.decision.candidates]
    .filter((c) => byId.has(c.candidateId))
    .sort((a, b) => b.expectedUtility - a.expectedUtility);
  if (ranked.length === 0) {
    return { ...base, mode: 'direct', candidates: [], rationale: 'no_ranked_candidates', terminalIfEmpty: true };
  }
  const top = ranked[0];
  const second = ranked[1];

  // High-stakes work gets the single best candidate; no exploration.
  if (input.task.riskClass === 'high' || input.task.riskClass === 'restricted') {
    return {
      ...base,
      mode: 'direct',
      candidates: [byId.get(top.candidateId)!],
      rationale: 'high_risk_direct_single_candidate',
      requiresVerification: true,
    };
  }

  // Tool-driven work: one task owner, bounded tool actions.
  if (input.task.toolRequirements.length > 0 && maxToolCalls > 0) {
    return {
      ...base,
      mode: 'agentic',
      candidates: [byId.get(top.candidateId)!],
      rationale: 'tool_requirements_present_agentic_loop',
      requiresVerification: input.task.qualityTarget > 0.5,
    };
  }

  // Ensemble only when an independent evaluation has shown positive marginal gain.
  if (policy.allowEnsemble && ranked.length >= 3 && (input.verifiedMarginalGain ?? 0) > 0) {
    return {
      ...base,
      mode: 'verified_ensemble',
      candidates: ranked.slice(0, Math.min(3, maxParallelism)).map((c) => byId.get(c.candidateId)!),
      rationale: 'verified_marginal_gain_positive',
      requiresVerification: true,
    };
  }

  // Escalation: cheap first, then stronger, when the best is unlikely to hit target.
  if (policy.allowEscalation && maxModelCalls >= 2 && ranked.length >= 2 && top.expectedTaskSuccess < input.task.qualityTarget) {
    const cheapest = [...ranked].sort((a, b) => a.expectedCostUsd - b.expectedCostUsd)[0];
    const chain = [byId.get(cheapest.candidateId)!];
    const stronger = byId.get(top.candidateId)!;
    if (chain[0].id !== stronger.id) chain.push(stronger);
    return {
      ...base,
      mode: 'escalation',
      candidates: chain,
      rationale: 'expected_success_below_quality_target',
      requiresVerification: true,
    };
  }

  // Parallel only when the top two are effectively tied and budget allows.
  if (
    policy.allowParallel &&
    maxParallelism >= 2 &&
    second &&
    top.expectedUtility - second.expectedUtility < policy.parallelUtilityMargin
  ) {
    return {
      ...base,
      mode: 'parallel',
      candidates: ranked.slice(0, Math.min(maxParallelism, 2)).map((c) => byId.get(c.candidateId)!),
      rationale: 'top_candidates_within_uncertainty_margin',
      requiresVerification: input.task.qualityTarget > 0.5,
    };
  }

  return {
    ...base,
    mode: 'direct',
    candidates: [byId.get(top.candidateId)!],
    rationale: top.probBest >= policy.directProbBestThreshold ? 'clear_best_candidate' : 'single_call_default',
    requiresVerification: input.task.qualityTarget > 0.5,
  };
}
