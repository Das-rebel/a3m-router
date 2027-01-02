/**
 * V4 / PWE-1 deliverable 5-6: all-candidate model tournament.
 *
 * Offline outcome-table evaluation over a common candidate pool (see
 * docs/BENCHMARK_STRATEGY_V1.md §3-4):
 * - every task is executed against EVERY candidate (all-candidate matrix),
 *   repeated `repeats` times, through an injected `TournamentExecutor`;
 * - the holdout manifest is frozen by deterministic hash and never used to
 *   build memory;
 * - training memory is built from training observations only;
 * - policies compared: historical model, global best model (training only),
 *   legacy A3M (if a selector is provided), structured-memory challenger,
 *   hybrid-memory challenger, and per-prompt oracle(best observed candidate,
 *   upper bound only, never deployable);
 * - missing/unverified observations remain null and are NEVER invented.
 *
 * The executor is injected on purpose: this module contains no provider calls.
 * Production routing is untouched and this harness never activates a policy.
 */

import { createHash } from 'node:crypto';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  type AttemptRecord,
  type AttemptVerification,
  type Episode,
  type RequestRecord,
} from '../learning/episodeStore';
import type { TaskSignature } from '../learning/taskSignature';
import {
  selectWithMemoryChallenger,
  type ChallengerConstraints,
  type MemoryChallengerCandidate,
} from '../learning/memoryChallenger';
import type { ResponseUsability, TransportOutcome } from '../learning/eventLedger';
import { bootstrapPairedCI } from '../evaluation/bootstrap';

/** Seeded bootstrap configuration for reported lift intervals. */
export const TOURNAMENT_BOOTSTRAP_SEED = 1337;
export const TOURNAMENT_BOOTSTRAP_SAMPLES = 2000;
const BOOTSTRAP_SEED = TOURNAMENT_BOOTSTRAP_SEED;
const BOOTSTRAP_SAMPLES = TOURNAMENT_BOOTSTRAP_SAMPLES;

export const TOURNAMENT_PLAN_SCHEMA_VERSION = 'model-tournament-plan-v1';
export const TOURNAMENT_RESULT_SCHEMA_VERSION = 'model-tournament-result-v1';

export const TOURNAMENT_POLICIES = [
  'historical_model',
  'global_baseline',
  'legacy_a3m',
  'structured_memory',
  'hybrid_memory',
  /**
   * The memory policy evaluated over the complete holdout, including the
   * tasks where it fell back. This is the policy a rollout would actually
   * install, so it is reported separately from the selected-only efficacy of
   * the memory policy itself.
   */
  'memory_plus_fallback',
  /**
   * Deterministic pseudo-random pick among the candidate pool, seeded per
   * task. A stateless reference baseline.
   */
  'random_eligible',
  /**
   * Lowest mean observed cost on the training tasks. A stateless reference
   * baseline.
   */
  'cheapest_eligible',
  'oracle',
] as const;
export type TournamentPolicyName = (typeof TOURNAMENT_POLICIES)[number];

// ============================================================
// TYPES
// ============================================================

export interface TournamentCandidate {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  available?: boolean;
  maxContextTokens?: number;
  supportsTools?: boolean;
  supportsMultimodal?: boolean;
  supportsStreaming?: boolean;
  costPer1kInputUsd?: number;
  costPer1kOutputUsd?: number;
  latencyMsHint?: number;
}

export interface TournamentTask {
  taskId: string;
  workflowId?: string;
  repoCommit?: string | null;
  taskSignature: TaskSignature;
  acceptanceKinds?: string[];
  /** Model that originally performed this task (historical baseline). */
  historicalCandidateId?: string | null;
  timestamp?: string;
}

export interface TournamentObservation {
  taskId: string;
  candidateId: string;
  repeat: number;
  transportOutcome: TransportOutcome;
  responseUsability?: ResponseUsability;
  verification?: AttemptVerification;
  latencyMs?: number;
  actualCostUsd?: number;
  failureClassification?: string;
  executorError?: string;
}

export type TournamentExecutor = (
  task: TournamentTask,
  candidate: TournamentCandidate,
  repeat: number
) => TournamentObservation | Promise<TournamentObservation>;

// ============================================================
// PLAN
// ============================================================

export interface TournamentCandidateManifestEntry {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  costPer1kInputUsd: number | null;
  costPer1kOutputUsd: number | null;
}

export interface TournamentPlan {
  schemaVersion: typeof TOURNAMENT_PLAN_SCHEMA_VERSION;
  tasks: number;
  candidates: number;
  repeats: number;
  totalRuns: number;
  trainingTasks: number;
  holdoutTasks: number;
  holdoutIds: string[];
  holdoutHash: string;
  tasksWithRepoCommit: number;
  tasksWithAcceptanceSignal: number;
  candidateManifest: TournamentCandidateManifestEntry[];
  estimatedCostUsd: number | null;
  estimatedCostNote: string;
  execution: 'not_executed';
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

export interface HoldoutSplit<T> {
  training: T[];
  holdout: T[];
  holdoutIds: string[];
  holdoutHash: string;
}

/** Deterministic locked holdout split by task id hash. */
export function splitTournamentHoldout<T extends { taskId: string }>(
  tasks: T[],
  holdoutFraction = 0.4,
  splitSeed = 13
): HoldoutSplit<T> {
  const ordered = [...tasks].sort(
    (a, b) =>
      sha256(`${splitSeed}|${a.taskId}`).localeCompare(sha256(`${splitSeed}|${b.taskId}`)) ||
      a.taskId.localeCompare(b.taskId)
  );
  const holdoutCount = Math.max(1, Math.ceil(ordered.length * holdoutFraction));
  const holdout = ordered.slice(0, holdoutCount);
  const training = ordered.slice(holdoutCount);
  const holdoutIds = holdout.map((t) => t.taskId).sort();
  return {
    training,
    holdout,
    holdoutIds,
    holdoutHash: sha256(holdoutIds.join('\n')),
  };
}

function estimateTaskTokens(sig: TaskSignature): { inputTokens: number; outputTokens: number } {
  const inputTokens = Math.max(1, Math.round(sig.contextSizeTokens || 1));
  const outputTokens = Math.max(64, Math.min(2048, Math.round(inputTokens / 4) || 256));
  return { inputTokens, outputTokens };
}

/**
 * Plan a tournament WITHOUT executing anything: matrix size, frozen holdout
 * manifest and (when candidate pricing is known) an estimated cost.
 */
export function planModelTournament(input: {
  tasks: TournamentTask[];
  candidates: TournamentCandidate[];
  repeats: number;
  holdoutFraction?: number;
  splitSeed?: number;
}): TournamentPlan {
  const repeats = Math.max(1, input.repeats);
  const split = splitTournamentHoldout(input.tasks, input.holdoutFraction ?? 0.4, input.splitSeed ?? 13);
  const candidates = input.candidates.filter((c) => c.available !== false);

  const manifest: TournamentCandidateManifestEntry[] = input.candidates.map((c) => ({
    candidateId: c.candidateId,
    provider: c.provider,
    model: c.model,
    modelVersion: c.modelVersion,
    costPer1kInputUsd:
      typeof c.costPer1kInputUsd === 'number' && Number.isFinite(c.costPer1kInputUsd)
        ? c.costPer1kInputUsd
        : null,
    costPer1kOutputUsd:
      typeof c.costPer1kOutputUsd === 'number' && Number.isFinite(c.costPer1kOutputUsd)
        ? c.costPer1kOutputUsd
        : null,
  }));

  const missingPrice = candidates.filter(
    (c) =>
      typeof c.costPer1kInputUsd !== 'number' ||
      !Number.isFinite(c.costPer1kInputUsd) ||
      typeof c.costPer1kOutputUsd !== 'number' ||
      !Number.isFinite(c.costPer1kOutputUsd)
  );

  let estimatedCostUsd: number | null = 0;
  if (missingPrice.length > 0) {
    estimatedCostUsd = null;
  } else {
    let total = 0;
    for (const task of input.tasks) {
      const { inputTokens, outputTokens } = estimateTaskTokens(task.taskSignature);
      for (const c of candidates) {
        total +=
          (inputTokens / 1000) * (c.costPer1kInputUsd as number) +
          (outputTokens / 1000) * (c.costPer1kOutputUsd as number);
      }
    }
    estimatedCostUsd = total * repeats;
  }

  return {
    schemaVersion: TOURNAMENT_PLAN_SCHEMA_VERSION,
    tasks: input.tasks.length,
    candidates: candidates.length,
    repeats,
    totalRuns: input.tasks.length * candidates.length * repeats,
    trainingTasks: split.training.length,
    holdoutTasks: split.holdout.length,
    holdoutIds: split.holdoutIds,
    holdoutHash: split.holdoutHash,
    tasksWithRepoCommit: input.tasks.filter((t) => !!t.repoCommit).length,
    tasksWithAcceptanceSignal: input.tasks.filter((t) => (t.acceptanceKinds ?? []).length > 0).length,
    candidateManifest: manifest,
    estimatedCostUsd,
    estimatedCostNote:
      missingPrice.length > 0
        ? `pricing unknown for ${missingPrice.length} candidate(s): ${missingPrice
            .map((c) => c.candidateId)
            .join(', ')}`
        : 'estimate uses TaskSignature contextSizeTokens as input and clamp(input/4, 64, 2048) as output; not billed cost',
    execution: 'not_executed',
  };
}

// ============================================================
// EXECUTION
// ============================================================

export interface TournamentPolicyMetrics {
  policy: TournamentPolicyName;
  available: boolean;
  tasks: number;
  trials: number;
  observedTrials: number;
  unobservedTrials: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  /** Over observed trials (unverified successes are excluded, unobserved are excluded). */
  verifiedSuccessRate: number | null;
  totalCostUsd: number;
  costPerVerifiedSuccessUsd: number | null;
  backoffTrials: number;
  /**
   * Fraction of trials the policy fell back to another policy's choice. A
   * policy that always backs off has a fallback rate of 1 and decides nothing.
   */
  fallbackRate: number | null;
  selectionCounts: Record<string, number>;
  /** Selection counts excluding fallback (backoff) trials. */
  selectedSelectionCounts: Record<string, number>;
  /**
   * Trials where the policy itself chose the candidate, excluding backoff
   * trials. Backoff trials reuse another policy's choice (legacy selector or
   * the historical model), so including them would let a policy that never
   * decides anything inherit another policy's score.
   */
  selectedTrials: number;
  selectedVerifiedSuccesses: number;
  selectedVerifiedFailures: number;
  selectedVerifiedSuccessRate: number | null;
  selectedTotalCostUsd: number;
  selectedCostPerVerifiedSuccessUsd: number | null;
  /**
   * Distinct holdout tasks the policy decided itself. Repeated trials of the
   * same task must not inflate this.
   */
  uniqueSelectedTasks: number;
  /** Distinct holdout tasks the policy decided itself and that produced a verified outcome. */
  uniqueSelectedTasksWithVerifiedOutcome: number;
  /** uniqueSelectedTasks / holdout tasks. */
  selectionCoverage: number | null;
  /** Same-task comparison against the global baseline on the tasks this policy chose. */
  comparisonVsGlobalBaseline: PolicySubsetComparison | null;
  /** Same-task comparison against the historical model on the tasks this policy chose. */
  comparisonVsHistoricalModel: PolicySubsetComparison | null;
  /** Same-task comparison against the stateless random baseline on the tasks this policy chose. */
  comparisonVsRandomEligible: PolicySubsetComparison | null;
  /** Same-task comparison against the stateless cheapest baseline on the tasks this policy chose. */
  comparisonVsCheapestEligible: PolicySubsetComparison | null;
  /**
   * Full-workload comparison against the legacy A3M selector over the complete
   * holdout, including the tasks where this policy fell back. This is the
   * total policy impact, and it is deliberately separate from the selected-only
   * comparison, which measures efficacy on the tasks the policy decided.
   */
  comparisonVsLegacyFullWorkload: PolicySubsetComparison | null;
}

/**
 * Comparison between a policy and a baseline policy, restricted to the tasks
 * where the policy made its own choice. Comparing on the same task subset
 * avoids crediting a policy for tasks it declined to answer.
 */
export interface PolicySubsetComparison {
  tasks: number;
  policyRate: number | null;
  baselineRate: number | null;
  lift: number | null;
  policyCostPerVerifiedSuccessUsd: number | null;
  baselineCostPerVerifiedSuccessUsd: number | null;
  costRatio: number | null;
  /**
   * Seeded paired bootstrap interval for `lift`. A point estimate on its own
   * cannot be told apart from measurement noise; this says how wide the
   * uncertainty is around the reported difference.
   */
  liftConfidence: {
    lo: number;
    hi: number;
    confidence: number;
    samples: number;
    seed: number;
  } | null;
}

export interface TournamentGates {
  minHoldoutTasks: number;
  minMemoryVerifiedSuccessRate: number;
  minLiftOverGlobalBaseline: number;
  /**
   * Maximum cost-per-verified-success ratio of the memory policy against the
   * global baseline, measured on the same task subset.
   */
  maxCostPerVerifiedSuccessRatioVsGlobalBaseline: number;
  maxOracleGap: number;
  /**
   * Minimum number of distinct holdout tasks the memory policy must have
   * decided itself.
   *
   * Rationale (structural, not empirical): the selected-only comparison is
   * conditioned on the policy's own decisions, so a rollout decision must not
   * rest on fewer decided tasks than the holdout minimum requires. This is a
   * design floor chosen for the size of the decision, not a measured threshold.
   */
  minSelectedTasks: number;
  /**
   * Minimum fraction of the holdout the memory policy must have decided
   * itself.
   *
   * Rationale (structural, not empirical): below half the holdout, the
   * selected-only estimate describes a narrow subset rather than the workload,
   * and the full-workload number becomes the operative measurement instead.
   */
  minSelectedTaskCoverage: number;
}

export const DEFAULT_TOURNAMENT_GATES: TournamentGates = {
  minHoldoutTasks: 20,
  minMemoryVerifiedSuccessRate: 0.5,
  minLiftOverGlobalBaseline: 0.0,
  maxCostPerVerifiedSuccessRatioVsGlobalBaseline: 1.25,
  maxOracleGap: 0.35,
  minSelectedTasks: 20,
  minSelectedTaskCoverage: 0.5,
};

export interface TournamentGateCriterion {
  name: string;
  available: boolean;
  actual: number | string | null;
  threshold: number | string | null;
  passed: boolean;
  /**
   * Whether this criterion participates in the verdict. Diagnostic criteria
   * are reported but never block: the historical-model baseline is a
   * reference (ADR-003), not a promotion target.
   */
  blocking: boolean;
  /** Confidence interval for `actual`, when one was computed. */
  ci?: { lo: number; hi: number; confidence: number } | null;
  note?: string;
}

export interface TournamentGateResult {
  passed: boolean;
  verdict: 'pass' | 'fail' | 'insufficient_evidence';
  criteria: TournamentGateCriterion[];
  canaryAllowed: boolean;
  activationAllowed: false;
  rollbackPlan: string;
}

export interface ModelTournamentResult {
  schemaVersion: typeof TOURNAMENT_RESULT_SCHEMA_VERSION;
  config: {
    tasks: number;
    candidates: number;
    repeats: number;
    holdoutFraction: number;
    splitSeed: number;
    trainingTasks: number;
    holdoutTasks: number;
  };
  holdoutIds: string[];
  holdoutHash: string;
  candidateManifest: TournamentCandidateManifestEntry[];
  observations: {
    totalRuns: number;
    executorErrors: number;
    transportSuccesses: number;
    observedVerified: number;
    unverified: number;
    totalCostUsd: number;
  };
  policies: TournamentPolicyMetrics[];
  byPolicy: Record<TournamentPolicyName, TournamentPolicyMetrics>;
  gates: TournamentGateResult;
  /** Present only when requested; used for diagnostics/tests. */
  trainingEpisodes?: Episode[];
}

export interface RunTournamentInput {
  tasks: TournamentTask[];
  candidates: TournamentCandidate[];
  repeats: number;
  executor: TournamentExecutor;
  holdoutFraction?: number;
  splitSeed?: number;
  constraints?: ChallengerConstraints;
  nowMs?: number;
  /** Optional legacy A3M selector for the same candidate pool. */
  legacySelector?: (task: TournamentTask) => string | null;
  gates?: TournamentGates;
  /** Fixed timestamp used for episode records (default: now). */
  nowIso?: string;
  /** Include the training episodes in the result (diagnostics). */
  includeTrainingEpisodes?: boolean;
  /** Bootstrap resamples for the reported lift intervals (default 2000). */
  bootstrapSamples?: number;
}

const STRUCTURED_ONLY: Partial<ChallengerConstraints> = {
  lexicalThreshold: 2,
  fuzzyThreshold: 2,
};

function toChallengerCandidate(c: TournamentCandidate): MemoryChallengerCandidate {
  return {
    candidateId: c.candidateId,
    provider: c.provider,
    model: c.model,
    modelVersion: c.modelVersion,
    available: c.available !== false,
    maxContextTokens: c.maxContextTokens,
    supportsTools: c.supportsTools,
    supportsMultimodal: c.supportsMultimodal,
    supportsStreaming: c.supportsStreaming,
    costPer1kInputUsd: c.costPer1kInputUsd,
    costPer1kOutputUsd: c.costPer1kOutputUsd,
    latencyMsHint: c.latencyMsHint,
  };
}

/** Outcome label for an observation; null = unverified (not a failure). */
export function observationOutcome(obs: TournamentObservation | undefined): {
  success: boolean | null;
  cost: number;
} {
  if (!obs) return { success: null, cost: 0 };
  const cost = typeof obs.actualCostUsd === 'number' && Number.isFinite(obs.actualCostUsd) ? obs.actualCostUsd : 0;
  if (obs.transportOutcome !== 'success') return { success: false, cost };
  const v = obs.verification;
  if (!v || v.outcome === 'unverified') return { success: null, cost };
  return { success: v.outcome === 'success', cost };
}

function buildEpisodeForAllCandidates(
  task: TournamentTask,
  candidates: TournamentCandidate[],
  observationsByCandidate: Map<string, TournamentObservation>,
  candidateIds: string[],
  repeat: number,
  nowIso: string
): Episode | null {
  const requestId = `tour:${task.taskId}:r${repeat}`;
  const attempts: AttemptRecord[] = [];
  let attemptIndex = 0;
  for (const cand of candidates) {
    const obs = observationsByCandidate.get(cand.candidateId);
    if (!obs) continue;
    attemptIndex++;
    attempts.push({
      schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
      attemptId: `${requestId}:a${attemptIndex}`,
      requestId,
      attemptIndex,
      retryCount: 0,
      candidateId: cand.candidateId,
      provider: cand.provider,
      model: cand.model,
      modelVersion: cand.modelVersion,
      fallbackUsed: false,
      transportOutcome: obs.transportOutcome,
      responseUsability: obs.responseUsability,
      verification: obs.verification,
      latencyMs: obs.latencyMs,
      actualCost: obs.actualCostUsd,
      failureClassification: obs.failureClassification,
      timestamp: task.timestamp ?? nowIso,
      completedAt: task.timestamp ?? nowIso,
    });
  }
  if (attempts.length === 0) return null;

  const request: RequestRecord = {
    schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
    requestId,
    ...(task.workflowId ? { workflowId: task.workflowId } : {}),
    idempotencyKey: `${requestId}:tournament`,
    taskSignature: task.taskSignature,
    candidateSet: candidateIds,
    // All candidates were tried in this offline evaluation; no single model was
    // selected by a router.
    selectedCandidate: null,
    // Every candidate gets the same chance in the all-candidate matrix.
    propensity: 1,
    decisionPolicyVersion: 'tournament-all-candidates-v1',
    routerVersion: 'pi-tournament',
    decisionProvenance: { policy: 'all_candidate_evaluation', repeat, candidates: attempts.length },
    executionContext: {
      source: 'model_tournament',
      repeat,
      candidates: attempts.length,
      ...(task.repoCommit ? { repoCommit: task.repoCommit } : {}),
      ...(task.acceptanceKinds && task.acceptanceKinds.length > 0
        ? { acceptanceKinds: task.acceptanceKinds.join(',') }
        : {}),
    },
    retentionClass: 'default',
    expiresAt: null,
    timestamp: task.timestamp ?? nowIso,
  };
  return { request, attempts };
}

function emptyMetrics(policy: TournamentPolicyName, available = true): TournamentPolicyMetrics {
  return {
    policy,
    available,
    tasks: 0,
    trials: 0,
    observedTrials: 0,
    unobservedTrials: 0,
    verifiedSuccesses: 0,
    verifiedFailures: 0,
    verifiedSuccessRate: null,
    totalCostUsd: 0,
    costPerVerifiedSuccessUsd: null,
    backoffTrials: 0,
    fallbackRate: null,
    selectionCounts: {},
    selectedSelectionCounts: {},
    selectedTrials: 0,
    selectedVerifiedSuccesses: 0,
    selectedVerifiedFailures: 0,
    selectedVerifiedSuccessRate: null,
    selectedTotalCostUsd: 0,
    selectedCostPerVerifiedSuccessUsd: null,
    uniqueSelectedTasks: 0,
    uniqueSelectedTasksWithVerifiedOutcome: 0,
    selectionCoverage: null,
    comparisonVsGlobalBaseline: null,
    comparisonVsHistoricalModel: null,
    comparisonVsRandomEligible: null,
    comparisonVsCheapestEligible: null,
    comparisonVsLegacyFullWorkload: null,
  };
}

function finalizeMetrics(m: TournamentPolicyMetrics): TournamentPolicyMetrics {
  const denom = m.verifiedSuccesses + m.verifiedFailures;
  const selectedDenom = m.selectedVerifiedSuccesses + m.selectedVerifiedFailures;
  return {
    ...m,
    verifiedSuccessRate: denom > 0 ? m.verifiedSuccesses / denom : null,
    costPerVerifiedSuccessUsd: m.verifiedSuccesses > 0 ? m.totalCostUsd / m.verifiedSuccesses : null,
    selectedVerifiedSuccessRate: selectedDenom > 0 ? m.selectedVerifiedSuccesses / selectedDenom : null,
    selectedCostPerVerifiedSuccessUsd:
      m.selectedVerifiedSuccesses > 0 ? m.selectedTotalCostUsd / m.selectedVerifiedSuccesses : null,
    // Coverage against the complete holdout, not against the trial count.
    selectionCoverage: m.tasks > 0 ? m.uniqueSelectedTasks / m.tasks : null,
    fallbackRate: m.trials > 0 ? m.backoffTrials / m.trials : null,
  };
}

export function evaluateTournamentGates(
  result: Pick<ModelTournamentResult, 'holdoutIds' | 'byPolicy'> & {
    /**
     * Oracle gap measured on the same observed task set as the memory policy.
     * Computed by the tournament because it needs per-task outcomes; when it
     * is absent the criterion is unavailable rather than silently compared on
     * different denominators.
     */
    oracleGapOnMatchedTasks?: number | null;
  },
  gates: TournamentGates = DEFAULT_TOURNAMENT_GATES
): TournamentGateResult {
  const hybrid = result.byPolicy.hybrid_memory;
  const historical = result.byPolicy.historical_model;

  const criteria: TournamentGateCriterion[] = [];
  const add = (c: Omit<TournamentGateCriterion, 'blocking'> & { blocking?: boolean }) =>
    criteria.push({ blocking: true, ...c });

  add({
    name: 'holdout_size',
    available: true,
    actual: result.holdoutIds.length,
    threshold: gates.minHoldoutTasks,
    passed: result.holdoutIds.length >= gates.minHoldoutTasks,
  });

  // Selection coverage. The selected-only comparison is conditioned on the
  // tasks the policy decided itself, so a policy that decides on a narrow
  // slice of the holdout produces an estimate that does not describe the
  // workload. Coverage is reported against the complete holdout.
  const uniqueSelectedTasks = hybrid?.uniqueSelectedTasks ?? 0;
  const uniqueSelectedTasksWithVerifiedOutcome =
    hybrid?.uniqueSelectedTasksWithVerifiedOutcome ?? 0;
  const selectionCoverage = hybrid?.selectionCoverage ?? null;
  add({
    name: 'memory_selection_coverage',
    available: true,
    actual: uniqueSelectedTasks,
    threshold: gates.minSelectedTasks,
    passed:
      uniqueSelectedTasks >= gates.minSelectedTasks &&
      selectionCoverage != null &&
      selectionCoverage >= gates.minSelectedTaskCoverage,
    note:
      `decided ${uniqueSelectedTasks} distinct task(s) ` +
      `(${uniqueSelectedTasksWithVerifiedOutcome} with a verified outcome), ` +
      `coverage ${selectionCoverage == null ? 'n/a' : `${(selectionCoverage * 100).toFixed(1)}%`} ` +
      `of ${result.holdoutIds.length} holdout task(s); ` +
      `requires >= ${gates.minSelectedTasks} tasks and >= ` +
      `${(gates.minSelectedTaskCoverage * 100).toFixed(0)}% coverage`,
  });

  // Memory-policy numbers are measured on the tasks where the policy itself
  // chose the candidate. Backoff trials reuse another policy's choice, so
  // including them would let a policy that never decides anything inherit
  // another policy's score and pass the gate. There is deliberately no
  // fallback to the backoff-inflated overall rate here.
  const hybridSelectedRate = hybrid?.selectedVerifiedSuccessRate ?? null;
  const hybridComparisonGlobal = hybrid?.comparisonVsGlobalBaseline ?? null;
  const hybridComparisonHistorical = hybrid?.comparisonVsHistoricalModel ?? null;
  const hybridComparisonLegacy = hybrid?.comparisonVsLegacyFullWorkload ?? null;

  add({
    name: 'memory_verified_success_rate',
    available: hybridSelectedRate != null,
    actual: hybridSelectedRate,
    threshold: gates.minMemoryVerifiedSuccessRate,
    passed:
      hybridSelectedRate != null &&
      hybridSelectedRate >= gates.minMemoryVerifiedSuccessRate,
    note:
      hybrid && hybrid.selectedTrials === 0
        ? 'memory policy made no selection of its own'
        : 'measured on the tasks the policy decided itself; fallback decisions are excluded',
  });

  // The primary comparison. A positive point estimate whose interval crosses
  // the threshold is not evidence of superiority, so the lower bound of the
  // paired interval is what has to clear it.
  const liftGlobal = hybridComparisonGlobal?.lift ?? null;
  const liftGlobalCi = hybridComparisonGlobal?.liftConfidence ?? null;
  add({
    name: 'lift_over_global_baseline',
    available: liftGlobal != null && liftGlobalCi != null,
    actual: liftGlobal,
    threshold: gates.minLiftOverGlobalBaseline,
    passed:
      liftGlobalCi != null && liftGlobalCi.lo > gates.minLiftOverGlobalBaseline,
    ci: liftGlobalCi
      ? { lo: liftGlobalCi.lo, hi: liftGlobalCi.hi, confidence: liftGlobalCi.confidence }
      : null,
    note: hybridComparisonGlobal
      ? `same-task comparison over ${hybridComparisonGlobal.tasks} selected task(s); ` +
        `the lower confidence bound must exceed the threshold` +
        (liftGlobalCi
          ? `; 95% CI [${liftGlobalCi.lo.toFixed(4)}, ${liftGlobalCi.hi.toFixed(4)}]`
          : '; no confidence interval was computed')
      : 'no same-task comparison against the global baseline was possible',
  });

  // The historical-model baseline is a reference, not a promotion target
  // (ADR-003): it selects only models that had already solved the task, so
  // it is a time-restricted per-task oracle. It is reported for diagnostics
  // and never blocks a decision.
  const histRate = historical?.verifiedSuccessRate ?? null;
  const histAvailable = !!historical?.available && histRate != null;
  const liftHistorical = hybridComparisonHistorical?.lift ?? null;
  add({
    name: 'lift_over_historical_model',
    available: histAvailable && liftHistorical != null,
    actual: liftHistorical,
    threshold: null,
    passed: false,
    blocking: false,
    ci: hybridComparisonHistorical?.liftConfidence
      ? {
          lo: hybridComparisonHistorical.liftConfidence.lo,
          hi: hybridComparisonHistorical.liftConfidence.hi,
          confidence: hybridComparisonHistorical.liftConfidence.confidence,
        }
      : null,
    note: histAvailable
      ? `diagnostic only (ADR-003): the historical baseline is a time-restricted per-task oracle, ` +
        `not a promotion target` +
        (hybridComparisonHistorical
          ? `; same-task comparison over ${hybridComparisonHistorical.tasks} selected task(s)`
          : '; no same-task comparison was possible')
      : 'historical model baseline unavailable for this corpus',
  });

  // Total policy impact: the memory policy including its fallbacks against
  // the production selector over the same complete holdout. Blocking when the
  // caller supplied a legacy selector; when none was supplied the comparison
  // is unavailable and a canary is not permitted.
  const legacyAvailable = result.byPolicy.legacy_a3m?.available === true;
  const liftLegacy = hybridComparisonLegacy?.lift ?? null;
  const liftLegacyCi = hybridComparisonLegacy?.liftConfidence ?? null;
  add({
    name: 'lift_vs_legacy_a3m_full_workload',
    available: legacyAvailable && liftLegacy != null && liftLegacyCi != null,
    actual: liftLegacy,
    threshold: gates.minLiftOverGlobalBaseline,
    passed:
      legacyAvailable &&
      liftLegacyCi != null &&
      liftLegacyCi.lo > gates.minLiftOverGlobalBaseline,
    ci: liftLegacyCi
      ? { lo: liftLegacyCi.lo, hi: liftLegacyCi.hi, confidence: liftLegacyCi.confidence }
      : null,
    note: !legacyAvailable
      ? 'no legacy selector was supplied; the production comparator was not evaluated'
      : `full-workload comparison over ${hybridComparisonLegacy?.tasks ?? 0} task(s) ` +
        '(memory policy including fallbacks against the legacy selector on the same tasks)' +
        (liftLegacyCi ? `; 95% CI [${liftLegacyCi.lo.toFixed(4)}, ${liftLegacyCi.hi.toFixed(4)}]` : ''),
  });

  // Cost per verified success, on the same task subset and the same candidate
  // decisions as the lift comparison above.
  const hCost = hybridComparisonGlobal?.policyCostPerVerifiedSuccessUsd ?? null;
  const gCost = hybridComparisonGlobal?.baselineCostPerVerifiedSuccessUsd ?? null;
  const costRatio = hCost != null && gCost != null && gCost > 0 ? hCost / gCost : null;
  add({
    name: 'cost_per_verified_success_ratio_vs_global_baseline',
    available: costRatio != null,
    actual: costRatio,
    threshold: gates.maxCostPerVerifiedSuccessRatioVsGlobalBaseline,
    passed: costRatio != null && costRatio <= gates.maxCostPerVerifiedSuccessRatioVsGlobalBaseline,
    note: hybridComparisonGlobal
      ? `same-task comparison over ${hybridComparisonGlobal.tasks} selected task(s)`
      : 'no same-task comparison was possible',
  });

  // Oracle gap: both sides measured on the same tasks. The oracle is the best
  // observed candidate per task; the memory side is the full workload
  // (including fallbacks) over exactly the tasks where the oracle was
  // observed.
  const oracleGap = result.oracleGapOnMatchedTasks ?? null;
  add({
    name: 'oracle_gap',
    available: oracleGap != null,
    actual: oracleGap,
    threshold: gates.maxOracleGap,
    passed: oracleGap != null && oracleGap <= gates.maxOracleGap,
    note: 'oracle and memory measured on the same observed task set',
  });

  const insufficient =
    result.holdoutIds.length < gates.minHoldoutTasks ||
    hybridSelectedRate == null ||
    uniqueSelectedTasks < gates.minSelectedTasks ||
    selectionCoverage == null ||
    selectionCoverage < gates.minSelectedTaskCoverage ||
    liftGlobal == null ||
    liftGlobalCi == null;
  // An unavailable criterion does not fail the verdict on its own: the
  // primary comparison's absence is handled by the insufficient-evidence
  // rule below, and the production comparator's absence is handled by the
  // canary rule. A criterion that IS available and below threshold fails.
  const passed = !insufficient && criteria.every((c) => !c.blocking || !c.available || c.passed);
  // A canary additionally requires the production comparator to have been
  // evaluated and to have passed.
  const legacyBlocking = criteria.find((c) => c.name === 'lift_vs_legacy_a3m_full_workload');
  const legacyEvaluatedAndPassed =
    !!legacyBlocking && legacyBlocking.available && legacyBlocking.passed;
  return {
    passed,
    verdict: insufficient ? 'insufficient_evidence' : passed ? 'pass' : 'fail',
    criteria,
    canaryAllowed: passed && legacyEvaluatedAndPassed,
    activationAllowed: false,
    rollbackPlan:
      'Set A3M_DECISION_ENGINE=legacy (default) and A3M_MEMORY_ENABLED=0; memory/shadow modes only record and always return the legacy decision.',
  };
}

/**
 * Execute the full all-candidate matrix and evaluate every policy on the
 * locked holdout.
 */
export async function runModelTournament(
  input: RunTournamentInput
): Promise<ModelTournamentResult> {
  const repeats = Math.max(1, input.repeats);
  const holdoutFraction = input.holdoutFraction ?? 0.4;
  const splitSeed = input.splitSeed ?? 13;
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = input.nowIso ?? new Date(nowMs).toISOString();
  const split = splitTournamentHoldout(input.tasks, holdoutFraction, splitSeed);
  const candidates = input.candidates.filter((c) => c.available !== false);
  const candidateIds = candidates.map((c) => c.candidateId);
  const candById = new Map(candidates.map((c) => [c.candidateId, c]));

  // ---- 1. All-candidate matrix (both training and holdout) ----
  const matrix = new Map<string, TournamentObservation[]>(); // key: taskId|candidateId
  let totalRuns = 0;
  let executorErrors = 0;
  let transportSuccesses = 0;
  let observedVerified = 0;
  let unverified = 0;
  let totalCostUsd = 0;

  for (const task of input.tasks) {
    for (const cand of candidates) {
      const list: TournamentObservation[] = [];
      for (let repeat = 0; repeat < repeats; repeat++) {
        totalRuns++;
        let obs: TournamentObservation;
        try {
          obs = await input.executor(task, cand, repeat);
          obs = { ...obs, taskId: task.taskId, candidateId: cand.candidateId, repeat };
        } catch (err) {
          executorErrors++;
          obs = {
            taskId: task.taskId,
            candidateId: cand.candidateId,
            repeat,
            transportOutcome: 'unknown',
            failureClassification: 'executor_error',
            executorError: err instanceof Error ? err.message : String(err),
            actualCostUsd: 0,
          };
        }
        list.push(obs);
        if (obs.transportOutcome === 'success') transportSuccesses++;
        const outcome = observationOutcome(obs);
        if (outcome.success !== null) observedVerified++;
        else unverified++;
        totalCostUsd += outcome.cost;
      }
      matrix.set(`${task.taskId}|${cand.candidateId}`, list);
    }
  }

  const obsFor = (taskId: string, candidateId: string, repeat: number): TournamentObservation | undefined =>
    matrix.get(`${taskId}|${candidateId}`)?.[repeat];

  // ---- 2. Training episodes (training tasks only) ----
  // One logical episode per (task, repeat) containing an attempt for EVERY
  // candidate, so all candidates' evidence survives retrieval deduplication.
  const trainingEpisodes: Episode[] = [];
  for (const task of split.training) {
    for (let repeat = 0; repeat < repeats; repeat++) {
      const byCand = new Map<string, TournamentObservation>();
      for (const cand of candidates) {
        const obs = obsFor(task.taskId, cand.candidateId, repeat);
        if (obs) byCand.set(cand.candidateId, obs);
      }
      const ep = buildEpisodeForAllCandidates(
        task,
        candidates,
        byCand,
        candidateIds,
        repeat,
        nowIso
      );
      if (ep) trainingEpisodes.push(ep);
    }
  }

  // ---- 3. Global baseline from training observations only ----
  let globalChoice: string | null = null;
  {
    let best: { id: string; rate: number; costPerSuccess: number } | null = null;
    for (const cand of candidates) {
      let successes = 0;
      let denom = 0;
      let cost = 0;
      for (const task of split.training) {
        for (let repeat = 0; repeat < repeats; repeat++) {
          const o = observationOutcome(obsFor(task.taskId, cand.candidateId, repeat));
          if (o.success !== null) {
            denom++;
            if (o.success) successes++;
          }
          cost += o.cost;
        }
      }
      const rate = denom > 0 ? successes / denom : -1;
      const cps = successes > 0 ? cost / successes : Number.POSITIVE_INFINITY;
      if (
        !best ||
        rate > best.rate ||
        (rate === best.rate && cps < best.costPerSuccess) ||
        (rate === best.rate && cps === best.costPerSuccess && cand.candidateId < best.id)
      ) {
        best = { id: cand.candidateId, rate, costPerSuccess: cps };
      }
    }
    globalChoice = best && best.rate >= 0 ? best.id : null;
  }

  // ---- 3b. Additional stateless baselines from training observations only ----
  // Cheapest: lowest mean observed cost on the training tasks.
  let cheapestChoice: string | null = null;
  {
    let best: { id: string; meanCost: number } | null = null;
    for (const cand of candidates) {
      let cost = 0;
      let denom = 0;
      for (const task of split.training) {
        for (let repeat = 0; repeat < repeats; repeat++) {
          const o = observationOutcome(obsFor(task.taskId, cand.candidateId, repeat));
          if (o.success === null) continue;
          denom++;
          cost += o.cost;
        }
      }
      if (denom === 0) continue;
      const meanCost = cost / denom;
      if (
        !best ||
        meanCost < best.meanCost ||
        (meanCost === best.meanCost && cand.candidateId < best.id)
      ) {
        best = { id: cand.candidateId, meanCost };
      }
    }
    cheapestChoice = best ? best.id : null;
  }

  // Deterministic pseudo-random pick: a stable hash of task id + split seed.
  const randomChoice = (taskId: string): string | null => {
    if (candidates.length === 0) return null;
    let h = 2166136261;
    const s2 = `${taskId}|${splitSeed}|${repeats}`;
    for (let i = 0; i < s2.length; i++) {
      h ^= s2.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % candidates.length;
    return candidates[idx].candidateId;
  };

  const bootstrapSamples =
    typeof input.bootstrapSamples === 'number' && input.bootstrapSamples > 0
      ? Math.floor(input.bootstrapSamples)
      : BOOTSTRAP_SAMPLES;

  // ---- 4. Evaluate policies on the locked holdout ----
  interface TaskOutcomeSummary {
    successes: number;
    failures: number;
    costUsd: number;
    backoff: boolean;
  }
  const perTaskByPolicy = new Map<TournamentPolicyName, Map<string, TaskOutcomeSummary>>();

  const evaluateChooser = (
    policy: TournamentPolicyName,
    choose: (task: TournamentTask) => { candidateId: string | null; backoff?: boolean }
  ): TournamentPolicyMetrics => {
    const metrics = emptyMetrics(policy);
    const perTask = new Map<string, TaskOutcomeSummary>();
    perTaskByPolicy.set(policy, perTask);
    metrics.tasks = split.holdout.length;
    for (const task of split.holdout) {
      const choice = choose(task);
      const isBackoff = choice.backoff === true;
      if (isBackoff) metrics.backoffTrials++;
      if (choice.candidateId) {
        metrics.selectionCounts[choice.candidateId] =
          (metrics.selectionCounts[choice.candidateId] ?? 0) + 1;
        if (!isBackoff) {
          metrics.selectedSelectionCounts[choice.candidateId] =
            (metrics.selectedSelectionCounts[choice.candidateId] ?? 0) + 1;
        }
      }
      const summary: TaskOutcomeSummary = { successes: 0, failures: 0, costUsd: 0, backoff: isBackoff };
      // Unique decided tasks: repeated trials of the same task must not
      // inflate the count of tasks the policy actually decided.
      if (!isBackoff && choice.candidateId) metrics.uniqueSelectedTasks++;
      for (let repeat = 0; repeat < repeats; repeat++) {
        metrics.trials++;
        if (!isBackoff) metrics.selectedTrials++;
        if (!choice.candidateId) {
          metrics.unobservedTrials++;
          continue;
        }
        const obs = obsFor(task.taskId, choice.candidateId, repeat);
        const o = observationOutcome(obs);
        if (o.success === null) {
          metrics.unobservedTrials++;
          continue;
        }
        metrics.observedTrials++;
        if (o.success) metrics.verifiedSuccesses++;
        else metrics.verifiedFailures++;
        metrics.totalCostUsd += o.cost;
        summary.costUsd += o.cost;
        if (o.success) summary.successes++;
        else summary.failures++;
        if (!isBackoff) {
          if (o.success) metrics.selectedVerifiedSuccesses++;
          else metrics.selectedVerifiedFailures++;
          metrics.selectedTotalCostUsd += o.cost;
        }
      }
      // Counted once per decided task that produced at least one verified
      // outcome, regardless of how many repeats it had.
      if (!isBackoff && choice.candidateId && summary.successes + summary.failures > 0) {
        metrics.uniqueSelectedTasksWithVerifiedOutcome++;
      }
      perTask.set(task.taskId, summary);
    }
    return finalizeMetrics(metrics);
  };

  const memoryChoose = (
    policy: 'structured_memory' | 'hybrid_memory'
  ): ((task: TournamentTask) => { candidateId: string | null; backoff?: boolean }) => {
    return (task: TournamentTask) => {
      const decision = selectWithMemoryChallenger({
        taskSignature: task.taskSignature,
        candidates: candidates.map(toChallengerCandidate),
        episodes: trainingEpisodes,
        constraints:
          policy === 'structured_memory'
            ? { ...(input.constraints ?? {}), ...STRUCTURED_ONLY }
            : input.constraints,
        nowMs,
      });
      if (decision.selectedCandidate) return { candidateId: decision.selectedCandidate };
      // Backoff: use legacy selector when provided, then historical model; else unobserved.
      const fallback =
        input.legacySelector?.(task) ?? task.historicalCandidateId ?? null;
      if (fallback && candById.has(fallback)) {
        return { candidateId: fallback, backoff: true };
      }
      return { candidateId: null, backoff: true };
    };
  };

  const byPolicy: Record<TournamentPolicyName, TournamentPolicyMetrics> = {
    historical_model: evaluateChooser('historical_model', (task) => ({
      candidateId: task.historicalCandidateId && candById.has(task.historicalCandidateId)
        ? task.historicalCandidateId
        : null,
    })),
    global_baseline: evaluateChooser('global_baseline', () => ({
      candidateId: globalChoice && candById.has(globalChoice) ? globalChoice : null,
    })),
    legacy_a3m: evaluateChooser('legacy_a3m', (task) => {
      const choice = input.legacySelector?.(task) ?? null;
      return { candidateId: choice && candById.has(choice) ? choice : null };
    }),
    structured_memory: evaluateChooser('structured_memory', memoryChoose('structured_memory')),
    hybrid_memory: evaluateChooser('hybrid_memory', memoryChoose('hybrid_memory')),
    // The memory policy including its fallbacks: it always produces a
    // decision, so every task counts as decided. Reported separately from the
    // selected-only efficacy of the memory policy itself.
    memory_plus_fallback: emptyMetrics('memory_plus_fallback'),
    random_eligible: evaluateChooser('random_eligible', (task) => ({
      candidateId: randomChoice(task.taskId),
    })),
    cheapest_eligible: evaluateChooser('cheapest_eligible', () => ({
      candidateId: cheapestChoice,
    })),
    oracle: evaluateChooser('oracle', (task) => {
      // Best observed candidate for THIS task across repeats (reference only).
      let best: { id: string; rate: number; cost: number } | null = null;
      for (const cand of candidates) {
        let succ = 0;
        let denom = 0;
        let cost = 0;
        for (let repeat = 0; repeat < repeats; repeat++) {
          const o = observationOutcome(obsFor(task.taskId, cand.candidateId, repeat));
          if (o.success !== null) {
            denom++;
            if (o.success) succ++;
          }
          cost += o.cost;
        }
        if (denom === 0) continue;
        const rate = succ / denom;
        const meanCost = cost / denom;
        if (
          !best ||
          rate > best.rate ||
          (rate === best.rate && meanCost < best.cost) ||
          (rate === best.rate && meanCost === best.cost && cand.candidateId < best.id)
        ) {
          best = { id: cand.candidateId, rate, cost: meanCost };
        }
      }
      return { candidateId: best?.id ?? null };
    }),
  };

  // Mark unavailable for policies with no observable trials.
  byPolicy.historical_model.available = byPolicy.historical_model.observedTrials > 0;
  byPolicy.legacy_a3m.available = byPolicy.legacy_a3m.observedTrials > 0;

  // Same-task comparisons, restricted to the tasks where the policy itself
  // made the choice. Without this, a policy that always backs off inherits
  // the baseline's score and the gate cannot tell the difference.
  const compareTasks = (
    policy: TournamentPolicyName,
    baseline: TournamentPolicyName,
    options: { selectedOnly: boolean }
  ): PolicySubsetComparison | null => {
    const policyTasks = perTaskByPolicy.get(policy);
    const baselineTasks = perTaskByPolicy.get(baseline);
    if (!policyTasks || !baselineTasks) return null;
    let tasks = 0;
    let policySuccesses = 0;
    let policyFailures = 0;
    let policyCost = 0;
    let baselineSuccesses = 0;
    let baselineFailures = 0;
    let baselineCost = 0;
    const policyRates: number[] = [];
    const baselineRates: number[] = [];
    for (const [taskId, p] of policyTasks) {
      // selectedOnly: efficacy on the tasks the policy decided itself.
      // full workload: total policy impact, including fallback decisions.
      if (options.selectedOnly && p.backoff) continue;
      if (p.successes + p.failures === 0) continue;
      const b = baselineTasks.get(taskId);
      if (!b || b.successes + b.failures === 0) continue;
      tasks++;
      policySuccesses += p.successes;
      policyFailures += p.failures;
      policyCost += p.costUsd;
      baselineSuccesses += b.successes;
      baselineFailures += b.failures;
      baselineCost += b.costUsd;
      policyRates.push(p.successes / (p.successes + p.failures));
      baselineRates.push(b.successes / (b.successes + b.failures));
    }
    if (tasks === 0) return null;
    const policyRate = policySuccesses / (policySuccesses + policyFailures);
    const baselineRate = baselineSuccesses / (baselineSuccesses + baselineFailures);
    const policyCps =
      policySuccesses > 0 ? policyCost / policySuccesses : Number.POSITIVE_INFINITY;
    const baselineCps =
      baselineSuccesses > 0 ? baselineCost / baselineSuccesses : Number.POSITIVE_INFINITY;
    // Seeded paired bootstrap over the same task subset, so the reported lift
    // carries an interval instead of a bare point estimate.
    const ci = bootstrapPairedCI(policyRates, baselineRates, {
      samples: bootstrapSamples,
      seed: BOOTSTRAP_SEED,
      confidence: 0.95,
    });
    return {
      tasks,
      policyRate,
      baselineRate,
      lift: policyRate - baselineRate,
      policyCostPerVerifiedSuccessUsd:
        policySuccesses > 0 ? policyCps : null,
      baselineCostPerVerifiedSuccessUsd:
        baselineSuccesses > 0 ? baselineCps : null,
      costRatio:
        policySuccesses > 0 && baselineSuccesses > 0 ? policyCps / baselineCps : null,
      liftConfidence: Number.isFinite(ci.lo) && Number.isFinite(ci.hi)
        ? { lo: ci.lo, hi: ci.hi, confidence: ci.confidence, samples: ci.samples, seed: BOOTSTRAP_SEED }
        : null,
    };
  };

  for (const policy of ['structured_memory', 'hybrid_memory'] as const) {
    byPolicy[policy].comparisonVsGlobalBaseline = compareTasks(policy, 'global_baseline', {
      selectedOnly: true,
    });
    byPolicy[policy].comparisonVsHistoricalModel = compareTasks(policy, 'historical_model', {
      selectedOnly: true,
    });
    byPolicy[policy].comparisonVsRandomEligible = compareTasks(policy, 'random_eligible', {
      selectedOnly: true,
    });
    byPolicy[policy].comparisonVsCheapestEligible = compareTasks(policy, 'cheapest_eligible', {
      selectedOnly: true,
    });
    // Total policy impact: the memory policy including its fallbacks, against
    // the production selector over exactly the same complete holdout.
    byPolicy[policy].comparisonVsLegacyFullWorkload = compareTasks(policy, 'legacy_a3m', {
      selectedOnly: false,
    });
  }

  // The memory-plus-fallback policy is the hybrid memory policy measured over
  // the complete holdout: it decides every task (falling back where it
  // cannot), so it has no fallback rate of its own and full task coverage.
  {
    const memory = byPolicy.hybrid_memory;
    const full = {
      ...memory,
      policy: 'memory_plus_fallback' as TournamentPolicyName,
      backoffTrials: 0,
      fallbackRate: 0,
      selectedTrials: memory.trials,
      selectedVerifiedSuccesses: memory.verifiedSuccesses,
      selectedVerifiedFailures: memory.verifiedFailures,
      selectedVerifiedSuccessRate: memory.verifiedSuccessRate,
      selectedTotalCostUsd: memory.totalCostUsd,
      selectedCostPerVerifiedSuccessUsd: memory.costPerVerifiedSuccessUsd,
      uniqueSelectedTasks: memory.tasks,
      uniqueSelectedTasksWithVerifiedOutcome: memory.observedTrials,
      selectionCoverage: memory.tasks > 0 ? 1 : null,
      comparisonVsGlobalBaseline: null,
      comparisonVsHistoricalModel: null,
      comparisonVsLegacyFullWorkload: null,
    };
    byPolicy.memory_plus_fallback = full;
  }

  // Oracle gap on the same observed task set as the memory policy. Both sides
  // must be measured on the same tasks, otherwise the gap compares different
  // denominators.
  const oracleTasks = perTaskByPolicy.get('oracle');
  const hybridTasks = perTaskByPolicy.get('hybrid_memory');
  let oracleGapOnMatchedTasks: number | null = null;
  if (oracleTasks && hybridTasks) {
    let oracleSuccesses = 0;
    let oracleFailures = 0;
    let hybridSuccesses = 0;
    let hybridFailures = 0;
    for (const [taskId, o] of oracleTasks) {
      if (o.successes + o.failures === 0) continue;
      const h = hybridTasks.get(taskId);
      if (!h || h.successes + h.failures === 0) continue;
      oracleSuccesses += o.successes;
      oracleFailures += o.failures;
      hybridSuccesses += h.successes;
      hybridFailures += h.failures;
    }
    const oracleDenom = oracleSuccesses + oracleFailures;
    const hybridDenom = hybridSuccesses + hybridFailures;
    if (oracleDenom > 0 && hybridDenom > 0) {
      oracleGapOnMatchedTasks =
        oracleSuccesses / oracleDenom - hybridSuccesses / hybridDenom;
    }
  }

  const policies = TOURNAMENT_POLICIES.map((p) => byPolicy[p]);
  const gates = evaluateTournamentGates(
    {
      holdoutIds: split.holdoutIds,
      byPolicy,
      oracleGapOnMatchedTasks,
    },
    input.gates ?? DEFAULT_TOURNAMENT_GATES
  );

  return {
    schemaVersion: TOURNAMENT_RESULT_SCHEMA_VERSION,
    config: {
      tasks: input.tasks.length,
      candidates: candidates.length,
      repeats,
      holdoutFraction,
      splitSeed,
      trainingTasks: split.training.length,
      holdoutTasks: split.holdout.length,
    },
    holdoutIds: split.holdoutIds,
    holdoutHash: split.holdoutHash,
    candidateManifest: planModelTournament({
      tasks: input.tasks,
      candidates: input.candidates,
      repeats,
      holdoutFraction,
      splitSeed,
    }).candidateManifest,
    observations: {
      totalRuns,
      executorErrors,
      transportSuccesses,
      observedVerified,
      unverified,
      totalCostUsd,
    },
    policies,
    byPolicy,
    gates,
    ...(input.includeTrainingEpisodes ? { trainingEpisodes } : {}),
  };
}

/** Format a tournament result as a compact markdown report. */
export function formatTournamentReport(result: ModelTournamentResult): string {
  const lines: string[] = [];
  lines.push(`A3M model tournament (${result.schemaVersion})`);
  lines.push(
    `Tasks=${result.config.tasks}, candidates=${result.config.candidates}, repeats=${result.config.repeats}, training=${result.config.trainingTasks}, holdout=${result.config.holdoutTasks}`
  );
  lines.push(`Holdout hash: ${result.holdoutHash}`);
  lines.push('');
  lines.push('| Policy | Available | Observed | Unobserved | Success rate | Cost/verified success | Backoff |');
  lines.push('|---|---|---:|---:|---:|---:|---:|');
  const f = (n: number | null) => (n == null ? 'n/a' : n.toFixed(4));
  for (const p of result.policies) {
    lines.push(
      `| ${p.policy} | ${p.available} | ${p.observedTrials}/${p.trials} | ${p.unobservedTrials} | ${f(p.verifiedSuccessRate)} | ${f(p.costPerVerifiedSuccessUsd)} | ${p.backoffTrials} |`
    );
  }
  lines.push('');
  lines.push(`Gate verdict: ${result.gates.verdict} (passed=${result.gates.passed})`);
  for (const c of result.gates.criteria) {
    lines.push(
      `  ${c.passed ? 'PASS' : 'FAIL'} ${c.name}: actual=${c.actual} threshold=${c.threshold}${c.note ? ` (${c.note})` : ''}`
    );
  }
  lines.push(`Canary allowed: ${result.gates.canaryAllowed}; activation allowed: ${result.gates.activationAllowed}`);
  return lines.join('\n');
}
