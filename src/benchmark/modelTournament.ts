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
import { parseCandidateIdentity } from '../identity/candidateIdentity';

export const TOURNAMENT_PLAN_SCHEMA_VERSION = 'model-tournament-plan-v1';
export const TOURNAMENT_RESULT_SCHEMA_VERSION = 'model-tournament-result-v1';

export const TOURNAMENT_POLICIES = [
  'historical_model',
  'global_baseline',
  'legacy_a3m',
  'structured_memory',
  'hybrid_memory',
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
  selectionCounts: Record<string, number>;
}

export interface TournamentGates {
  minHoldoutTasks: number;
  minMemoryVerifiedSuccessRate: number;
  minLiftOverGlobalBaseline: number;
  minLiftOverHistoricalModel: number;
  maxCostPerVerifiedSuccessRatioVsGlobalBaseline: number;
  maxOracleGap: number;
}

export const DEFAULT_TOURNAMENT_GATES: TournamentGates = {
  minHoldoutTasks: 20,
  minMemoryVerifiedSuccessRate: 0.5,
  minLiftOverGlobalBaseline: 0.0,
  minLiftOverHistoricalModel: 0.0,
  maxCostPerVerifiedSuccessRatioVsGlobalBaseline: 1.25,
  maxOracleGap: 0.35,
};

export interface TournamentGateCriterion {
  name: string;
  available: boolean;
  actual: number | string | null;
  threshold: number | string | null;
  passed: boolean;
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
    selectionCounts: {},
  };
}

function finalizeMetrics(m: TournamentPolicyMetrics): TournamentPolicyMetrics {
  const denom = m.verifiedSuccesses + m.verifiedFailures;
  return {
    ...m,
    verifiedSuccessRate: denom > 0 ? m.verifiedSuccesses / denom : null,
    costPerVerifiedSuccessUsd: m.verifiedSuccesses > 0 ? m.totalCostUsd / m.verifiedSuccesses : null,
  };
}

export function evaluateTournamentGates(
  result: Pick<ModelTournamentResult, 'holdoutIds' | 'byPolicy'>,
  gates: TournamentGates = DEFAULT_TOURNAMENT_GATES
): TournamentGateResult {
  const hybrid = result.byPolicy.hybrid_memory;
  const global = result.byPolicy.global_baseline;
  const historical = result.byPolicy.historical_model;
  const oracle = result.byPolicy.oracle;

  const criteria: TournamentGateCriterion[] = [];
  const add = (c: TournamentGateCriterion) => criteria.push(c);

  add({
    name: 'holdout_size',
    available: true,
    actual: result.holdoutIds.length,
    threshold: gates.minHoldoutTasks,
    passed: result.holdoutIds.length >= gates.minHoldoutTasks,
  });

  const hRate = hybrid?.verifiedSuccessRate ?? null;
  add({
    name: 'memory_verified_success_rate',
    available: true,
    actual: hRate,
    threshold: gates.minMemoryVerifiedSuccessRate,
    passed: hRate != null && hRate >= gates.minMemoryVerifiedSuccessRate,
  });

  const gRate = global?.verifiedSuccessRate ?? null;
  const liftGlobal = hRate != null && gRate != null ? hRate - gRate : null;
  add({
    name: 'lift_over_global_baseline',
    available: true,
    actual: liftGlobal,
    threshold: gates.minLiftOverGlobalBaseline,
    passed: liftGlobal != null && liftGlobal >= gates.minLiftOverGlobalBaseline,
  });

  const histRate = historical?.verifiedSuccessRate ?? null;
  const histAvailable = !!historical?.available && histRate != null;
  add({
    name: 'lift_over_historical_model',
    available: histAvailable,
    actual: histAvailable && hRate != null ? hRate - histRate! : null,
    threshold: gates.minLiftOverHistoricalModel,
    passed: histAvailable && hRate != null && hRate - histRate! >= gates.minLiftOverHistoricalModel,
    note: histAvailable ? undefined : 'historical model baseline unavailable for this corpus',
  });

  const hCost = hybrid?.costPerVerifiedSuccessUsd ?? null;
  const gCost = global?.costPerVerifiedSuccessUsd ?? null;
  const costRatio = hCost != null && gCost != null && gCost > 0 ? hCost / gCost : null;
  add({
    name: 'cost_per_verified_success_ratio_vs_global_baseline',
    available: true,
    actual: costRatio,
    threshold: gates.maxCostPerVerifiedSuccessRatioVsGlobalBaseline,
    passed: costRatio != null && costRatio <= gates.maxCostPerVerifiedSuccessRatioVsGlobalBaseline,
  });

  const oRate = oracle?.verifiedSuccessRate ?? null;
  const oracleGap = oRate != null && hRate != null ? oRate - hRate : null;
  add({
    name: 'oracle_gap',
    available: true,
    actual: oracleGap,
    threshold: gates.maxOracleGap,
    passed: oracleGap != null && oracleGap <= gates.maxOracleGap,
  });

  const insufficient =
    result.holdoutIds.length < gates.minHoldoutTasks || hRate == null || !histAvailable;
  const passed = !insufficient && criteria.every((c) => c.passed);
  return {
    passed,
    verdict: insufficient ? 'insufficient_evidence' : passed ? 'pass' : 'fail',
    criteria,
    canaryAllowed: passed,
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

  // ---- 4. Evaluate policies on the locked holdout ----
  const evaluateChooser = (
    policy: TournamentPolicyName,
    choose: (task: TournamentTask) => { candidateId: string | null; backoff?: boolean }
  ): TournamentPolicyMetrics => {
    const metrics = emptyMetrics(policy);
    metrics.tasks = split.holdout.length;
    for (const task of split.holdout) {
      const choice = choose(task);
      if (choice.backoff) metrics.backoffTrials++;
      if (choice.candidateId) metrics.selectionCounts[choice.candidateId] =
        (metrics.selectionCounts[choice.candidateId] ?? 0) + 1;
      for (let repeat = 0; repeat < repeats; repeat++) {
        metrics.trials++;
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
      }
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

  const policies = TOURNAMENT_POLICIES.map((p) => byPolicy[p]);
  const gates = evaluateTournamentGates(
    { holdoutIds: split.holdoutIds, byPolicy },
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
