/**
 * Execution topology decision (ADR-012).
 *
 * Choosing a model and deciding how to execute are different problems. A
 * decision policy first chooses a candidate (subject to safety, capability and
 * quality constraints); the topology then decides how many calls to make and in
 * which order:
 *
 *   - `single`: one ordinary cost-sensitive call;
 *   - `sequential_fallback`: call the selected candidate, then the next eligible
 *     candidate only if it fails (provider failures, high-risk recovery phases);
 *   - `bounded_parallel_ensemble`: call several eligible candidates in parallel,
 *     only when the expected benefit justifies the extra calls and the remaining
 *     budget can afford them.
 *
 * The rules are deterministic and explicit. They are a policy design (not an
 * empirically calibrated optimum) and every decision states its reason codes.
 *
 * Production routing does not execute a topology from this module yet: it is
 * the decision-layer contract that the ensemble / fallback execution can adopt.
 */

export const EXECUTION_TOPOLOGY_SCHEMA_VERSION = 'execution-topology-v1';

export const EXECUTION_TOPOLOGIES = [
  'single',
  'sequential_fallback',
  'bounded_parallel_ensemble',
] as const;
export type ExecutionTopology = (typeof EXECUTION_TOPOLOGIES)[number];

export const CODING_STAGES = [
  'plan',
  'act',
  'observe',
  'repair',
  'verify',
  'unknown',
] as const;
export type CodingStage = (typeof CODING_STAGES)[number];

export const EXECUTION_TOPOLOGY_DEFAULTS = {
  /** Expected benefit (0..1) at or above which a parallel ensemble is considered. */
  ensembleBenefitThreshold: 0.6,
  /** Default cap on parallel calls. */
  maxParallelCallsDefault: 3,
  /** Hard cap on parallel calls (a bounded ensemble). */
  maxParallelCallsCap: 5,
} as const;

export interface ExecutionTopologyInput {
  /** The policy's selected candidate, or null when it could not decide. */
  selectedCandidateId: string | null;
  /** Ordered fallback candidates (eligible), excluding the selected one. */
  fallbackCandidateIds?: string[];
  /** Number of candidates with enough evidence to be viable. */
  viableCandidateCount?: number;
  /** Whether the selected candidate's provider is currently degraded. */
  providerDegraded?: boolean;
  /** Task risk class from the task signature (e.g. `low` / `high`). */
  riskClass?: string | null;
  /** Coding-agent stage, when known. */
  stage?: CodingStage | null;
  /** Remaining per-request budget in USD, when known. */
  remainingBudgetUsd?: number | null;
  /** Estimated cost of ONE model call in USD, when known. */
  estimatedCallCostUsd?: number | null;
  /**
   * Expected benefit of calling several models in parallel, 0..1. When null the
   * ensemble is not considered.
   */
  expectedEnsembleBenefit?: number | null;
  /** Hard cap on parallel calls. Clamped to [1, 5]; default 3. */
  maxParallelCalls?: number;
}

export interface ExecutionTopologyDecision {
  schemaVersion: typeof EXECUTION_TOPOLOGY_SCHEMA_VERSION;
  topology: ExecutionTopology;
  /** Maximum number of model calls this topology may make. */
  maxCalls: number;
  /** Ordered candidates the topology would call. */
  candidateIds: string[];
  reasonCodes: string[];
  reasoning: string;
}

function uniqueOrdered(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (typeof v === 'string' && v.length > 0 && !out.includes(v)) out.push(v);
  }
  return out;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Decide the execution topology for one routing decision.
 *
 * Rules, in order:
 *   1. no selected candidate -> `single` with no calls;
 *   2. `bounded_parallel_ensemble` when ALL of: >= 2 viable candidates, >= 2
 *      allowed parallel calls, a known positive expected ensemble benefit of at
 *      least the threshold, known positive per-call and remaining-budget amounts,
 *      and the remaining budget affords at least two calls. maxCalls is the
 *      minimum of the parallel cap, the candidate count and what the budget
 *      affords;
 *   3. `sequential_fallback` when >= 1 fallback exists AND either the provider
 *      is degraded, the task risk is high, or the coding stage is `repair` or
 *      `verify`;
 *   4. `single` otherwise (the ordinary cost-sensitive path).
 *
 * Unknown budget/cost is never treated as free: the ensemble then falls back to
 * the sequential or single path.
 */
export function decideExecutionTopology(
  input: ExecutionTopologyInput
): ExecutionTopologyDecision {
  const selected = input.selectedCandidateId;
  if (!selected) {
    return {
      schemaVersion: EXECUTION_TOPOLOGY_SCHEMA_VERSION,
      topology: 'single',
      maxCalls: 0,
      candidateIds: [],
      reasonCodes: ['no_selected_candidate'],
      reasoning: 'No candidate was selected, so no model call topology is proposed.',
    };
  }

  const fallbacks = uniqueOrdered(input.fallbackCandidateIds ?? []).filter((c) => c !== selected);
  const allCandidates = [selected, ...fallbacks];
  const maxParallelConfigured = clampInt(
    input.maxParallelCalls,
    1,
    EXECUTION_TOPOLOGY_DEFAULTS.maxParallelCallsCap,
    EXECUTION_TOPOLOGY_DEFAULTS.maxParallelCallsDefault
  );
  const viable = input.viableCandidateCount ?? allCandidates.length;
  const benefit = input.expectedEnsembleBenefit ?? null;
  const budget = input.remainingBudgetUsd ?? null;
  const callCost = input.estimatedCallCostUsd ?? null;

  const ensembleEligible =
    viable >= 2 &&
    allCandidates.length >= 2 &&
    maxParallelConfigured >= 2 &&
    benefit != null &&
    benefit >= EXECUTION_TOPOLOGY_DEFAULTS.ensembleBenefitThreshold &&
    budget != null &&
    callCost != null &&
    callCost > 0 &&
    budget >= callCost * 2;

  if (ensembleEligible) {
    const affordableCalls = Math.floor(budget! / callCost!);
    const calls = Math.max(
      2,
      Math.min(maxParallelConfigured, allCandidates.length, affordableCalls)
    );
    return {
      schemaVersion: EXECUTION_TOPOLOGY_SCHEMA_VERSION,
      topology: 'bounded_parallel_ensemble',
      maxCalls: calls,
      candidateIds: allCandidates.slice(0, calls),
      reasonCodes: [
        'bounded_parallel_ensemble',
        `expected_ensemble_benefit:${benefit!.toFixed(2)}`,
        `affordable_calls:${affordableCalls}`,
      ],
      reasoning:
        `Expected ensemble benefit ${benefit!.toFixed(2)} >= threshold ` +
        `${EXECUTION_TOPOLOGY_DEFAULTS.ensembleBenefitThreshold}, with ${allCandidates.length} viable candidate(s) ` +
        `and remaining budget ${budget!.toFixed(6)} USD affording at least 2 calls; ` +
        `calling at most ${calls} candidate(s) in parallel.`,
    };
  }

  const requiresFallback =
    fallbacks.length > 0 &&
    (input.providerDegraded === true ||
      input.riskClass === 'high' ||
      input.stage === 'repair' ||
      input.stage === 'verify');

  if (requiresFallback) {
    return {
      schemaVersion: EXECUTION_TOPOLOGY_SCHEMA_VERSION,
      topology: 'sequential_fallback',
      maxCalls: Math.min(allCandidates.length, Math.max(2, maxParallelConfigured)),
      candidateIds: allCandidates.slice(0, Math.min(allCandidates.length, Math.max(2, maxParallelConfigured))),
      reasonCodes: [
        'sequential_fallback',
        ...(input.providerDegraded === true ? ['provider_degraded'] : []),
        ...(input.riskClass === 'high' ? ['risk_high'] : []),
        ...(input.stage ? [`stage:${input.stage}`] : []),
      ],
      reasoning:
        `Sequential fallback over ${fallbacks.length} fallback candidate(s): ` +
        `${input.providerDegraded === true ? 'provider degraded; ' : ''}` +
        `${input.riskClass === 'high' ? 'high risk task; ' : ''}` +
        `${input.stage ? `stage ${input.stage}; ` : ''}` +
        `the ensemble was not justified or affordable.`,
    };
  }

  return {
    schemaVersion: EXECUTION_TOPOLOGY_SCHEMA_VERSION,
    topology: 'single',
    maxCalls: 1,
    candidateIds: [selected],
    reasonCodes: ['single_default'],
    reasoning:
      'Ordinary cost-sensitive request: one call to the selected candidate, no parallel ensemble ' +
      'and no fallback escalation.',
  };
}
