/**
 * Hierarchical execution identity (ADR-013).
 *
 * A router that only ever measures one candidate per task cannot learn whether
 * a MULTI-MODEL strategy beats a single fixed model. That question needs a
 * level of accounting above the candidate trajectory:
 *
 *   TaskRun     one complete piece of user work
 *   StrategyRun one execution strategy and policy version being evaluated
 *   Decision    one model-selection or orchestration decision
 *   Trajectory  one candidate-specific attempt trajectory
 *   Attempt     one individual provider invocation
 *   Receipt     authenticated verifier evidence
 *
 * This module provides the identity constructors and the pure aggregation
 * logic that turns candidate trajectories into a strategy-level outcome with
 * honest attribution. It never credits every model in a strategy with the
 * whole success, and it never counts a provider call as a completed task.
 */

export interface ExecutionIdentity {
  /** One complete piece of user work. */
  taskRunId: string;
  /** One execution strategy and policy version being evaluated. */
  strategyRunId: string;
  /** One model-selection or orchestration decision. */
  decisionId?: string;
  /** One candidate-specific attempt trajectory. */
  trajectoryId: string;
  /** One individual provider invocation. */
  attemptId?: string;
  /** Authenticated verifier evidence. */
  receiptId?: string;
}

export function createTaskRunId(taskId: string): string {
  return `taskrun:${taskId}`;
}

export function createStrategyRunId(
  taskRunId: string,
  policyId: string,
  strategyId: string
): string {
  return `strategyrun:${taskRunId}:${policyId}:${strategyId}`;
}

export function createDecisionId(strategyRunId: string, step: number | string): string {
  return `decision:${strategyRunId}:${step}`;
}

/**
 * One candidate's contribution to a strategy run.
 */
export interface CandidateTrajectoryOutcome {
  trajectoryId: string;
  candidateId: string;
  /** Whether this candidate's trajectory verified successfully. */
  succeeded: boolean;
  /** Cost attributable to this trajectory, in USD. Null when unknown. */
  costUsd: number | null;
  /** Wall-clock duration of this trajectory, in milliseconds. */
  durationMs: number | null;
  /** Number of provider invocations in this trajectory. */
  attempts: number;
  /** The step of the strategy this trajectory served, when known. */
  step?: string;
}

export interface StrategyRunOutcome {
  taskRunId: string;
  strategyRunId: string;
  policyId: string;
  strategyId: string;
  /** Whether the WHOLE task was completed. */
  taskCompleted: boolean;
  /** Total cost across every trajectory, in USD. Null when any cost is unknown. */
  totalCostUsd: number | null;
  /** Total duration across every trajectory, in milliseconds. */
  totalDurationMs: number | null;
  /** Total provider invocations. */
  totalAttempts: number;
  /** Per-candidate attribution, sorted by candidate id. */
  candidates: CandidateTrajectoryOutcome[];
  /**
   * The candidate that served the final verification step, when known.
   * Attribution must not be credited to this candidate alone: the strategy
   * succeeded as a whole.
   */
  finalCandidateId: string | null;
}

/**
 * Aggregate candidate trajectories into a strategy-level outcome.
 *
 * The rule is deliberately conservative:
 * - the task completed only if a trajectory verified successfully;
 * - a candidate is credited with its OWN trajectory outcome, never with the
 *   strategy's outcome;
 * - cost is null if ANY trajectory's cost is unknown, so a partial cost can
 *   never be presented as a total.
 */
export function summarizeStrategyRun(input: {
  taskRunId: string;
  strategyRunId: string;
  policyId: string;
  strategyId: string;
  trajectories: CandidateTrajectoryOutcome[];
  finalStep?: string;
}): StrategyRunOutcome {
  const trajectories = [...input.trajectories].sort((a, b) =>
    a.candidateId.localeCompare(b.candidateId) || a.trajectoryId.localeCompare(b.trajectoryId)
  );

  const taskCompleted = trajectories.some((t) => t.succeeded);

  let totalCostUsd = 0;
  let costKnown = true;
  for (const t of trajectories) {
    if (t.costUsd === null || !Number.isFinite(t.costUsd)) {
      costKnown = false;
      break;
    }
    totalCostUsd += t.costUsd;
  }

  let totalDurationMs = 0;
  let durationKnown = true;
  for (const t of trajectories) {
    if (t.durationMs === null || !Number.isFinite(t.durationMs)) {
      durationKnown = false;
      break;
    }
    totalDurationMs += t.durationMs;
  }

  const finalCandidateId =
    input.finalStep !== undefined
      ? (trajectories.find((t) => t.step === input.finalStep)?.candidateId ?? null)
      : null;

  return {
    taskRunId: input.taskRunId,
    strategyRunId: input.strategyRunId,
    policyId: input.policyId,
    strategyId: input.strategyId,
    taskCompleted,
    totalCostUsd: costKnown ? totalCostUsd : null,
    totalDurationMs: durationKnown ? totalDurationMs : null,
    totalAttempts: trajectories.reduce((sum, t) => sum + (Number.isFinite(t.attempts) ? t.attempts : 0), 0),
    candidates: trajectories,
    finalCandidateId,
  };
}

/**
 * Attribution weights for one strategy run.
 *
 * Each candidate receives credit only for its own trajectory, weighted by
 * that trajectory's share of the strategy's total attempts. A candidate that
 * ran three of ten provider calls receives roughly 30% of the credit, so a
 * multi-model strategy can be compared with a single-model strategy on the
 * same scale.
 */
export function strategyAttribution(outcome: StrategyRunOutcome): Record<string, number> {
  const total = outcome.totalAttempts;
  const weights: Record<string, number> = {};
  if (total <= 0) {
    for (const c of outcome.candidates) weights[c.candidateId] = 0;
    return weights;
  }
  for (const c of outcome.candidates) {
    weights[c.candidateId] = (Number.isFinite(c.attempts) ? c.attempts : 0) / total;
  }
  return weights;
}
