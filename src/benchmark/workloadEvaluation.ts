/**
 * Verified workload evaluation harness (V4 PR 3).
 *
 * Evaluates routing policies on a real customer-workload evidence set, where
 * "success" means an independent verifier proved the task was solved (see
 * `workloadContract.ts`), not that the model produced text.
 *
 * Policies compared, on the SAME locked holdout and the SAME candidate pool:
 *   - `legacy_a3m`            the production selector (supplied by the caller)
 *   - `best_fixed_model`      one model for everything, chosen on training data
 *   - `memory_challenger`     memory-driven selection, measured on the tasks it
 *                               decided itself (selected-only efficacy)
 *   - `memory_plus_fallback`  the memory policy including fallbacks to legacy
 *                               (the policy a rollout would install)
 *   - `oracle`                diagnostic upper bound, never a deployable policy
 *
 * Honesty rules:
 *   - Transport, response usability and task outcome stay separate. A
 *     transport failure is NOT a task failure; it is unverified.
 *   - Unverified outcomes are excluded from the verified-success denominator.
 *   - Holdout outcomes are never shown to any policy.
 *   - Every lift carries a seeded paired bootstrap interval.
 *   - Primary success and cost criteria are PRE-REGISTERED before the
 *     holdout is looked at; the gate reads them from the preregistration.
 */

import { bootstrapPairedCI } from '../evaluation/bootstrap';
import type { TaskSignature } from '../learning/taskSignature';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  type AttemptRecord,
  type Episode,
  type RequestRecord,
} from '../learning/episodeStore';
import { selectWithMemoryChallenger } from '../learning/memoryChallenger';
import { candidateIdentity } from '../identity/candidateIdentity';
import type { ModelVersionSource } from '../identity/modelVersionProvenance';
import type { TaskOutcome } from '../evaluation/outcomeEvaluator';
import { splitTournamentHoldout } from './modelTournament';

export const WORKLOAD_EVALUATION_SCHEMA_VERSION = 'workload-evaluation-v1';
export const WORKLOAD_BOOTSTRAP_SEED = 1337;
export const WORKLOAD_BOOTSTRAP_SAMPLES = 2000;

export const WORKLOAD_EVAL_POLICIES = [
  'legacy_a3m',
  'best_fixed_model',
  'memory_challenger',
  'memory_plus_fallback',
  'oracle',
] as const;
export type WorkloadEvalPolicy = (typeof WORKLOAD_EVAL_POLICIES)[number];

export interface WorkloadTaskSpec {
  taskId: string;
  contractId: string;
  /** Task signature for evidence retrieval. Required for memory policies. */
  taskSignature?: TaskSignature;
  /** The candidate the legacy selector picks for this task, when not supplied as a function. */
  legacyChoice?: string | null;
}

export interface WorkloadCandidateOutcome {
  taskId: string;
  provider: string;
  model: string;
  modelVersion: string;
  modelVersionSource?: ModelVersionSource;
  /** Verified task outcome; null/undefined means not measured (unknown, not failure). */
  taskOutcome: TaskOutcome | null;
  costUsd?: number | null;
}

/**
 * Pre-registered acceptance criteria. Written before the holdout is examined.
 */
export interface WorkloadPreregistration {
  /** Which comparison is the primary success criterion. */
  primarySuccessMetric: 'lift_over_best_fixed_model' | 'lift_over_legacy_a3m';
  /** Minimum verified-success lift the primary comparison must show. */
  minPrimaryLift: number;
  /** Maximum cost-per-verified-success ratio vs best fixed model. */
  maxCostRatioVsBestFixedModel: number;
  /** Minimum paired-bootstrap 95% interval lower bound for the primary lift. */
  minPrimaryLiftLowerBound: number;
  /** Minimum holdout size. */
  minHoldoutTasks: number;
  /** When and by whom the criteria were registered. */
  registeredAt: string;
  registeredBy?: string;
}

export const DEFAULT_WORKLOAD_PREREGISTRATION: WorkloadPreregistration = {
  primarySuccessMetric: 'lift_over_best_fixed_model',
  minPrimaryLift: 0,
  minPrimaryLiftLowerBound: 0,
  maxCostRatioVsBestFixedModel: 1.25,
  minHoldoutTasks: 20,
  registeredAt: '1970-01-01T00:00:00.000Z',
  registeredBy: 'default',
};

export interface WorkloadLiftComparison {
  tasks: number;
  policyRate: number | null;
  baselineRate: number | null;
  lift: number | null;
  ciLo: number | null;
  ciHi: number | null;
}

export interface WorkloadPolicyMetrics {
  policy: WorkloadEvalPolicy;
  available: boolean;
  tasks: number;
  trials: number;
  observedTrials: number;
  unobservedTrials: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  verifiedSuccessRate: number | null;
  totalCostUsd: number;
  costPerVerifiedSuccessUsd: number | null;
  /** Distinct holdout tasks decided by this policy itself. */
  uniqueSelectedTasks: number;
  selectionCoverage: number | null;
  /** Trials where this policy did not decide and fell back. */
  fallbackTrials: number;
  fallbackRate: number | null;
  /** How many holdout tasks each candidate was chosen for (by this policy). */
  selectionCounts: Record<string, number>;
  liftVsBestFixedModel: WorkloadLiftComparison | null;
  liftVsLegacyA3m: WorkloadLiftComparison | null;
}

export interface WorkloadGateCriterion {
  name: string;
  available: boolean;
  actual: number | string | null;
  threshold: number | string | null;
  passed: boolean;
  blocking: boolean;
  note?: string;
}

export interface WorkloadGateResult {
  verdict: 'pass' | 'fail' | 'insufficient_evidence';
  passed: boolean;
  canaryAllowed: boolean;
  activationAllowed: false;
  criteria: WorkloadGateCriterion[];
}

export interface WorkloadEvaluationResult {
  schemaVersion: typeof WORKLOAD_EVALUATION_SCHEMA_VERSION;
  splitSeed: number;
  holdoutFraction: number;
  preregistration: WorkloadPreregistration;
  holdoutIds: string[];
  trainingIds: string[];
  candidates: string[];
  byPolicy: Record<WorkloadEvalPolicy, WorkloadPolicyMetrics>;
  gates: WorkloadGateResult;
}

export interface WorkloadEvaluationInput {
  tasks: WorkloadTaskSpec[];
  outcomes: WorkloadCandidateOutcome[];
  candidates?: string[];
  holdoutFraction?: number;
  splitSeed?: number;
  preregistration?: WorkloadPreregistration;
  /** Legacy selector: returns a candidate id, or null when it has no choice. */
  legacySelector?: (task: WorkloadTaskSpec) => string | null;
  /** Task signatures for training episodes. Tasks without one are skipped by memory policies. */
  nowMs?: number;
}

const candidateIdOf = (o: { provider: string; model: string; modelVersion: string }) =>
  candidateIdentity(o.provider, o.model, o.modelVersion);

function outcomeToSuccess(o: TaskOutcome | null | undefined): 1 | 0 | null {
  if (o === 'success') return 1;
  if (o === 'failure' || o === 'partial') return 0;
  // unverified / null / unknown -> excluded from the verified denominator
  return null;
}

function buildTrainingEpisodes(
  tasks: WorkloadTaskSpec[],
  outcomesByTask: Map<string, WorkloadCandidateOutcome[]>,
  nowIso: string
): Episode[] {
  const episodes: Episode[] = [];
  for (const task of tasks) {
    if (!task.taskSignature) continue;
    const outs = outcomesByTask.get(task.taskId) ?? [];
    if (outs.length === 0) continue;
    const requestId = `workload:${task.taskId}`;
    const attempts: AttemptRecord[] = [];
    outs.forEach((o, i) => {
      const candidateId = candidateIdOf(o);
      const success = outcomeToSuccess(o.taskOutcome);
      attempts.push({
        schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
        attemptId: `${requestId}:a${i + 1}`,
        requestId,
        attemptIndex: i + 1,
        retryCount: 0,
        candidateId,
        provider: o.provider,
        model: o.model,
        modelVersion: o.modelVersion,
        ...(o.modelVersionSource ? { modelVersionSource: o.modelVersionSource } : {}),
        fallbackUsed: false,
        transportOutcome: success === null ? 'unknown' : 'success',
        responseUsability: 'usable',
        verification:
          success === null
            ? undefined
            : {
                outcome: success === 1 ? 'success' : 'failure',
                verifierId: 'workload-evaluation',
                verifierVersion: '1',
                verifierKind: 'deterministic',
                verifierScore: success === 1 ? 1 : 0,
                verifierReliability: 1,
              },
        actualCost: o.costUsd ?? undefined,
        timestamp: nowIso,
        completedAt: nowIso,
      });
    });
    if (attempts.length === 0) continue;
    const request: RequestRecord = {
      schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
      requestId,
      idempotencyKey: `${requestId}:workload`,
      taskSignature: task.taskSignature,
      candidateSet: attempts.map((a) => a.candidateId),
      selectedCandidate: null,
      propensity: 1,
      decisionPolicyVersion: 'workload-all-candidates-v1',
      routerVersion: 'workload-evaluation',
      decisionProvenance: { policy: 'all_candidate_evaluation', candidates: attempts.length },
      executionContext: { source: 'workload_evaluation', candidates: attempts.length },
      retentionClass: 'default',
      expiresAt: null,
      timestamp: nowIso,
    };
    episodes.push({ request, attempts });
  }
  return episodes;
}

interface PolicyTaskChoice {
  candidateId: string | null;
  /** True when the policy did not decide and fell back. */
  fallback: boolean;
}

interface TaskEval {
  success: number | null;
  cost: number | null;
  decided: boolean;
}

function collectTaskEvals(
  holdoutIds: string[],
  choiceFor: (taskId: string) => PolicyTaskChoice,
  outcomeOf: (taskId: string, candidateId: string) => { success: 1 | 0 | null; cost: number | null }
): Map<string, TaskEval> {
  const out = new Map<string, TaskEval>();
  for (const taskId of holdoutIds) {
    const choice = choiceFor(taskId);
    if (!choice.candidateId) {
      out.set(taskId, { success: null, cost: null, decided: false });
      continue;
    }
    const res = outcomeOf(taskId, choice.candidateId);
    out.set(taskId, { success: res.success, cost: res.cost, decided: !choice.fallback });
  }
  return out;
}

function metricsFor(
  policy: WorkloadEvalPolicy,
  holdoutIds: string[],
  choiceFor: (taskId: string) => PolicyTaskChoice,
  outcomeOf: (taskId: string, candidateId: string) => { success: 1 | 0 | null; cost: number | null },
  bestFixedId: string | null,
  legacyIdFor: (taskId: string) => string | null
): WorkloadPolicyMetrics {
  const evals = collectTaskEvals(holdoutIds, choiceFor, outcomeOf);
  let trials = 0;
  let observed = 0;
  let successes = 0;
  let failures = 0;
  let totalCost = 0;
  let uniqueSelected = 0;
  let fallbackTrials = 0;
  const selectionCounts: Record<string, number> = {};

  for (const taskId of holdoutIds) {
    trials++;
    const c = choiceFor(taskId);
    if (c.fallback) fallbackTrials++;
    if (c.candidateId) {
      selectionCounts[c.candidateId] = (selectionCounts[c.candidateId] ?? 0) + 1;
    }
    if (c.candidateId && !c.fallback) uniqueSelected++;
    const e = evals.get(taskId)!;
    if (e.success === null) continue;
    observed++;
    if (e.success === 1) successes++;
    else failures++;
    totalCost += e.cost ?? 0;
  }

  const verifiedSuccessRate = successes + failures > 0 ? successes / (successes + failures) : null;
  const costPerVerifiedSuccessUsd = successes > 0 ? totalCost / successes : null;

  const compare = (baselineId: (taskId: string) => string | null): WorkloadLiftComparison | null => {
    const policyRates: number[] = [];
    const baselineRates: number[] = [];
    for (const taskId of holdoutIds) {
      const p = evals.get(taskId)!;
      if (p.success === null) continue;
      const bId = baselineId(taskId);
      if (!bId) continue;
      const b = outcomeOf(taskId, bId);
      if (b.success === null) continue;
      policyRates.push(p.success);
      baselineRates.push(b.success);
    }
    if (policyRates.length === 0) return null;
    const policyRate = policyRates.reduce((a, b) => a + b, 0) / policyRates.length;
    const baselineRate = baselineRates.reduce((a, b) => a + b, 0) / baselineRates.length;
    const ci = bootstrapPairedCI(policyRates, baselineRates, {
      samples: WORKLOAD_BOOTSTRAP_SAMPLES,
      seed: WORKLOAD_BOOTSTRAP_SEED,
      confidence: 0.95,
    });
    return {
      tasks: policyRates.length,
      policyRate,
      baselineRate,
      lift: policyRate - baselineRate,
      ciLo: Number.isFinite(ci.lo) ? ci.lo : null,
      ciHi: Number.isFinite(ci.hi) ? ci.hi : null,
    };
  };

  return {
    policy,
    available: observed > 0,
    tasks: holdoutIds.length,
    trials,
    observedTrials: observed,
    unobservedTrials: trials - observed,
    verifiedSuccesses: successes,
    verifiedFailures: failures,
    verifiedSuccessRate,
    totalCostUsd: totalCost,
    costPerVerifiedSuccessUsd,
    uniqueSelectedTasks: uniqueSelected,
    selectionCoverage: holdoutIds.length > 0 ? uniqueSelected / holdoutIds.length : null,
    fallbackTrials,
    fallbackRate: trials > 0 ? fallbackTrials / trials : null,
    selectionCounts,
    liftVsBestFixedModel: bestFixedId ? compare(() => bestFixedId) : null,
    liftVsLegacyA3m: compare(legacyIdFor),
  };
}

/**
 * Evaluate routing policies on a verified customer-workload evidence set.
 *
 * Pure and deterministic for a given input (seeded split, seeded bootstrap).
 */
export async function evaluateWorkload(
  input: WorkloadEvaluationInput
): Promise<WorkloadEvaluationResult> {
  const holdoutFraction = input.holdoutFraction ?? 0.4;
  const splitSeed = input.splitSeed ?? 13;
  const preregistration = input.preregistration ?? DEFAULT_WORKLOAD_PREREGISTRATION;
  const nowMs = input.nowMs ?? Date.parse('2026-01-01T00:00:00.000Z');
  const nowIso = new Date(nowMs).toISOString();

  const tasksById = new Map(input.tasks.map((t) => [t.taskId, t]));
  const outcomesByTask = new Map<string, WorkloadCandidateOutcome[]>();
  const outcomeIndex = new Map<string, WorkloadCandidateOutcome>();
  for (const o of input.outcomes) {
    if (!outcomeIndex.has(`${o.taskId}|${candidateIdOf(o)}`)) {
      outcomeIndex.set(`${o.taskId}|${candidateIdOf(o)}`, o);
    }
    const arr = outcomesByTask.get(o.taskId) ?? [];
    arr.push(o);
    outcomesByTask.set(o.taskId, arr);
  }

  // Candidate pool: either the caller's list, or the candidates with complete coverage.
  let candidateIds: string[];
  if (input.candidates && input.candidates.length > 0) {
    candidateIds = [...new Set(input.candidates)].sort();
  } else {
    const byCand = new Map<string, number>();
    for (const o of input.outcomes) {
      const id = candidateIdOf(o);
      byCand.set(id, (byCand.get(id) ?? 0) + 1);
    }
    candidateIds = [...byCand.entries()]
      .filter(([, n]) => n === input.tasks.length)
      .map(([id]) => id)
      .sort();
  }

  const outcomeOf = (taskId: string, candidateId: string) => {
    const o = outcomeIndex.get(`${taskId}|${candidateId}`);
    if (!o) return { success: null as 1 | 0 | null, cost: null as number | null };
    return { success: outcomeToSuccess(o.taskOutcome), cost: o.costUsd ?? 0 };
  };

  const split = splitTournamentHoldout(input.tasks, holdoutFraction, splitSeed);
  const trainingIds = split.training.map((t) => t.taskId).sort();
  const holdoutIds = split.holdoutIds;

  // ---- best fixed model, chosen on training tasks only ----
  let bestFixedId: string | null = null;
  let bestFixedRate = -1;
  for (const cid of candidateIds) {
    let s = 0;
    let n = 0;
    for (const taskId of trainingIds) {
      const o = outcomeOf(taskId, cid);
      if (o.success === null) continue;
      n++;
      s += o.success;
    }
    const rate = n > 0 ? s / n : -1;
    if (rate > bestFixedRate) {
      bestFixedRate = rate;
      bestFixedId = cid;
    }
  }
  if (bestFixedRate < 0) bestFixedId = null;

  // ---- legacy selector ----
  const legacyChoiceFor = (taskId: string): string | null => {
    const task = tasksById.get(taskId);
    if (!task) return null;
    if (input.legacySelector) return input.legacySelector(task);
    return task.legacyChoice ?? null;
  };
  const legacyAvailable = holdoutIds.some((id) => legacyChoiceFor(id) !== null);

  // ---- memory challenger (uses training episodes only) ----
  const episodes = buildTrainingEpisodes(split.training, outcomesByTask, nowIso);
  const memoryChoiceCache = new Map<string, string | null>();
  const memoryChoiceFor = (taskId: string): string | null => {
    if (memoryChoiceCache.has(taskId)) return memoryChoiceCache.get(taskId)!;
    const task = tasksById.get(taskId);
    let chosen: string | null = null;
    if (task?.taskSignature && episodes.length > 0 && candidateIds.length > 0) {
      const decision = selectWithMemoryChallenger({
        requestId: `workload-eval:${taskId}`,
        taskSignature: task.taskSignature,
        candidates: candidateIds.map((id) => {
          const at = id.lastIndexOf('@');
          const pm = id.slice(0, at).split('/');
          return {
            candidateId: id,
            provider: pm[0],
            model: pm.slice(1).join('/'),
            modelVersion: id.slice(at + 1),
            available: true,
            supportsTools: true,
            supportsMultimodal: true,
            supportsStreaming: true,
          };
        }),
        episodes,
        nowMs,
        constraints: { objective: 'verified_success' },
      });
      chosen = decision.backoff.shouldUseLegacy ? null : decision.selectedCandidate;
    }
    memoryChoiceCache.set(taskId, chosen);
    return chosen;
  };

  const choose = (
    policy: WorkloadEvalPolicy,
    taskId: string
  ): PolicyTaskChoice => {
    switch (policy) {
      case 'legacy_a3m':
        return { candidateId: legacyChoiceFor(taskId), fallback: false };
      case 'best_fixed_model':
        return { candidateId: bestFixedId, fallback: false };
      case 'memory_challenger':
        return { candidateId: memoryChoiceFor(taskId), fallback: false };
      case 'memory_plus_fallback': {
        const mem = memoryChoiceFor(taskId);
        if (mem) return { candidateId: mem, fallback: false };
        const legacy = legacyChoiceFor(taskId);
        return { candidateId: legacy, fallback: legacy !== null };
      }
      case 'oracle':
      default: {
        // Diagnostic upper bound: the best observed outcome among the pool.
        let best: string | null = null;
        let bestSuccess = -1;
        for (const cid of candidateIds) {
          const o = outcomeOf(taskId, cid);
          if (o.success === null) continue;
          if (o.success > bestSuccess) {
            bestSuccess = o.success;
            best = cid;
          }
        }
        return { candidateId: best, fallback: false };
      }
    }
  };

  const byPolicy = {} as Record<WorkloadEvalPolicy, WorkloadPolicyMetrics>;
  for (const policy of WORKLOAD_EVAL_POLICIES) {
    byPolicy[policy] = metricsFor(
      policy,
      holdoutIds,
      (taskId) => choose(policy, taskId),
      outcomeOf,
      bestFixedId,
      legacyChoiceFor
    );
  }
  byPolicy.legacy_a3m.available = legacyAvailable && byPolicy.legacy_a3m.observedTrials > 0;
  byPolicy.oracle.available = byPolicy.oracle.available !== false;

  // ---- gates (pre-registered) ----
  const gates = evaluateWorkloadGates({
    holdoutIds,
    byPolicy,
    legacyAvailable,
    preregistration,
  });

  return {
    schemaVersion: WORKLOAD_EVALUATION_SCHEMA_VERSION,
    splitSeed,
    holdoutFraction,
    preregistration,
    holdoutIds,
    trainingIds,
    candidates: candidateIds,
    byPolicy,
    gates,
  };
}

export interface WorkloadGateInput {
  holdoutIds: string[];
  byPolicy: Record<WorkloadEvalPolicy, WorkloadPolicyMetrics>;
  legacyAvailable: boolean;
  preregistration: WorkloadPreregistration;
}

export function evaluateWorkloadGates(input: WorkloadGateInput): WorkloadGateResult {
  const { holdoutIds, byPolicy, preregistration } = input;
  const criteria: WorkloadGateCriterion[] = [];
  const add = (c: Omit<WorkloadGateCriterion, 'blocking'> & { blocking?: boolean }) =>
    criteria.push({ blocking: true, ...c });

  const memory = byPolicy.memory_challenger;
  const full = byPolicy.memory_plus_fallback;

  add({
    name: 'holdout_size',
    available: true,
    actual: holdoutIds.length,
    threshold: preregistration.minHoldoutTasks,
    passed: holdoutIds.length >= preregistration.minHoldoutTasks,
  });

  add({
    name: 'memory_selection_coverage',
    available: memory.selectionCoverage != null,
    actual: memory.selectionCoverage,
    threshold: 0.5,
    passed: memory.selectionCoverage != null && memory.selectionCoverage >= 0.5,
    note: 'the memory policy must decide at least half of the holdout itself',
  });

  add({
    name: 'memory_verified_success_rate',
    available: memory.verifiedSuccessRate != null,
    actual: memory.verifiedSuccessRate,
    threshold: null,
    passed: memory.verifiedSuccessRate != null,
    note: 'measured on the tasks the memory policy decided itself',
  });

  const primary =
    preregistration.primarySuccessMetric === 'lift_over_legacy_a3m'
      ? byPolicy.memory_plus_fallback.liftVsLegacyA3m
      : byPolicy.memory_plus_fallback.liftVsBestFixedModel;
  const primaryAvailable =
    primary != null && primary.lift != null && primary.ciLo != null && primary.ciHi != null;
  add({
    name: `primary_success:${preregistration.primarySuccessMetric}`,
    available: primaryAvailable,
    actual: primary?.lift ?? null,
    threshold: preregistration.minPrimaryLift,
    passed:
      primaryAvailable &&
      (primary!.lift ?? -Infinity) >= preregistration.minPrimaryLift &&
      (primary!.ciLo ?? -Infinity) > preregistration.minPrimaryLiftLowerBound,
    note: primaryAvailable
      ? `95% CI [${primary!.ciLo!.toFixed(4)}, ${primary!.ciHi!.toFixed(4)}]; lower bound must exceed ${preregistration.minPrimaryLiftLowerBound}`
      : 'the primary comparison is unavailable',
  });

  const costRatio =
    full.costPerVerifiedSuccessUsd != null &&
    byPolicy.best_fixed_model.costPerVerifiedSuccessUsd != null &&
    byPolicy.best_fixed_model.costPerVerifiedSuccessUsd > 0
      ? full.costPerVerifiedSuccessUsd / byPolicy.best_fixed_model.costPerVerifiedSuccessUsd
      : null;
  add({
    name: 'cost_per_verified_success_ratio_vs_best_fixed_model',
    available: costRatio != null,
    actual: costRatio,
    threshold: preregistration.maxCostRatioVsBestFixedModel,
    passed: costRatio != null && costRatio <= preregistration.maxCostRatioVsBestFixedModel,
    note: 'unverified outcomes are excluded from the verified-success denominator',
  });

  const legacyLift = full.liftVsLegacyA3m;
  add({
    name: 'lift_vs_legacy_a3m',
    available: legacyLift != null && legacyLift.lift != null,
    actual: legacyLift?.lift ?? null,
    threshold: preregistration.minPrimaryLift,
    passed:
      legacyLift != null &&
      legacyLift.lift != null &&
      (legacyLift.ciLo ?? -Infinity) > preregistration.minPrimaryLiftLowerBound,
    note: !input.legacyAvailable
      ? 'the legacy selector was not supplied, so the production comparator was not evaluated'
      : legacyLift
        ? `full-workload comparison; 95% CI [${legacyLift.ciLo?.toFixed(4)}, ${legacyLift.ciHi?.toFixed(4)}]`
        : undefined,
  });

  const insufficient =
    holdoutIds.length < preregistration.minHoldoutTasks ||
    memory.selectionCoverage == null ||
    memory.selectionCoverage < 0.5 ||
    !primaryAvailable;

  const passed = !insufficient && criteria.every((c) => !c.blocking || !c.available || c.passed);
  const legacyCriterion = criteria.find((c) => c.name === 'lift_vs_legacy_a3m');
  const legacyEvaluatedAndPassed = !!legacyCriterion && legacyCriterion.available && legacyCriterion.passed;

  return {
    verdict: insufficient ? 'insufficient_evidence' : passed ? 'pass' : 'fail',
    passed,
    canaryAllowed: passed && legacyEvaluatedAndPassed,
    activationAllowed: false,
    criteria,
  };
}

/**
 * Estimate the cost of running a workload evaluation before spending anything.
 * Returns null when the per-task cost is unknown.
 */
export function estimateWorkloadCost(
  taskCount: number,
  candidatesPerTask: number,
  averageCostPerCallUsd: number | null
): number | null {
  if (averageCostPerCallUsd == null || !Number.isFinite(averageCostPerCallUsd)) return null;
  if (taskCount <= 0 || candidatesPerTask <= 0) return 0;
  return taskCount * candidatesPerTask * averageCostPerCallUsd;
}
