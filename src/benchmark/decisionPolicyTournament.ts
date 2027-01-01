/**
 * Learned-router / decision-policy tournament (ADR-011 / ADR-012).
 *
 * Compares any set of `DecisionPolicy` implementations on the SAME candidate
 * pool and the SAME locked holdout of tasks, with paired bootstrap intervals.
 * It is a policy-agnostic harness: legacy heuristic, memory challenger,
 * query-neighbour, stage-aware, stage controller, cheapest, random, and future
 * RouteLLM/RouterDC implementations all plug in through `DecisionPolicy`.
 *
 * Honesty rules:
 *   - Only training tasks feed the evidence that policies see
 *     (success estimates, neighbour tasks, episodes, best fixed model).
 *     Holdout outcomes are never shown to any policy.
 *   - Outcomes that are `null` (unverified) are excluded from the verified
 *     success denominator, never treated as failure.
 *   - Missing cost makes the policy's total cost `null` (never zero).
 *   - A policy error is counted and never breaks the other policies.
 */

import { bootstrapPairedCI } from '../evaluation/bootstrap';
import type { TaskSignature } from '../learning/taskSignature';
import { signatureTerms } from '../learning/retrieval';
import type { AttemptRecord, Episode, RequestRecord } from '../learning/episodeStore';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
} from '../learning/episodeStore';
import type { QueryNeighbourTask } from '../learning/queryNeighbourChallenger';
import {
  DecisionPolicyRegistry,
  type DecisionCandidate,
  type DecisionConstraints,
  type DecisionInput,
  type DecisionPolicy,
  type DecisionPolicyDescriptor,
} from '../routing/decisionPolicy';
import { splitTournamentHoldout } from './modelTournament';
import {
  defaultTaskGroupKey,
  splitGroupedHoldout,
  type GroupedSplitMode,
} from './groupedHoldoutSplit';

export const DECISION_POLICY_TOURNAMENT_SCHEMA_VERSION = 'decision-policy-tournament-v1';
export const DECISION_POLICY_TOURNAMENT_BOOTSTRAP_SEED = 1337;
export const DECISION_POLICY_TOURNAMENT_BOOTSTRAP_SAMPLES = 2000;

export interface PolicyTournamentCandidate {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  available?: boolean;
  supportsTools?: boolean | null;
  supportsStreaming?: boolean | null;
  supportsMultimodal?: boolean | null;
  contextWindow?: number | null;
  pricingKnown?: boolean;
  costPerMillionUsd?: { input: number; output: number } | null;
}

export interface PolicyTournamentTask {
  taskId: string;
  prompt: string;
  taskSignature: TaskSignature;
  /** Verified outcome per candidate: 1 success, 0 failure, null unverified. */
  outcomes: Record<string, 0 | 1 | null>;
  /** Observed cost per candidate (USD) for this task. */
  costs?: Record<string, number | null>;
  /** Coding-agent stage, when known (defaults to `unknown`). */
  stage?: 'plan' | 'act' | 'observe' | 'repair' | 'verify' | 'unknown';
  /**
   * Source or task-family group. Tasks sharing a group are never separated
   * across the train/holdout boundary. Defaults to the task-id source prefix.
   */
  sourceGroup?: string;
  /** Trajectory identity, when known. Included in the group key so that a
   *  trajectory's attempts cannot straddle the split. */
  trajectoryId?: string;
  /** ISO timestamp, used for chronological splits. */
  timestamp?: string;
}

export interface PolicyTournamentLift {
  tasks: number;
  policyRate: number;
  baselineRate: number;
  lift: number;
  ciLo: number;
  ciHi: number;
}

export interface PolicyTournamentPolicyResult {
  policy: DecisionPolicyDescriptor;
  trials: number;
  observedTrials: number;
  unobservedTrials: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  verifiedSuccessRate: number | null;
  totalCostUsd: number | null;
  costPerVerifiedSuccessUsd: number | null;
  selectionCounts: Record<string, number>;
  distinctModels: number;
  effectiveNumberOfModels: number | null;
  undecidedTrials: number;
  errorTrials: number;
  liftVsBestFixed: PolicyTournamentLift | null;
  liftVsLegacy: PolicyTournamentLift | null;
}

export interface PolicyTournamentResult {
  schemaVersion: typeof DECISION_POLICY_TOURNAMENT_SCHEMA_VERSION;
  generatedAt: string;
  splitSeed: number;
  holdoutFraction: number;
  splitMode: GroupedSplitMode;
  bootstrapSamples: number;
  holdoutTaskIds: string[];
  trainingTaskIds: string[];
  candidates: string[];
  bestFixedCandidateId: string | null;
  byPolicy: PolicyTournamentPolicyResult[];
}

export interface PolicyTournamentInput {
  tasks: PolicyTournamentTask[];
  candidates: PolicyTournamentCandidate[];
  policies: DecisionPolicy[];
  holdoutFraction?: number;
  splitSeed?: number;
  bootstrapSamples?: number;
  /**
   * Holdout split mode.
   * - 'grouped' (default): tasks are split by source/family group so
   *   correlated examples stay together.
   * - 'chronological_grouped': groups are additionally ordered by time and
   *   the holdout is the newest end, so training precedes holdout in time.
   */
  splitMode?: GroupedSplitMode;
  /** Override the group resolver (defaults to sourceGroup + trajectoryId). */
  splitGroupKeyOf?: (task: PolicyTournamentTask) => string;
  /** Shared constraints applied to every policy (e.g. token estimates for cost). */
  constraints?: DecisionConstraints;
  /** Optional legacy selector used for the `liftVsLegacy` comparison. */
  legacySelector?: (task: PolicyTournamentTask) => string | null;
  generatedAt?: string;
  nowMs?: number;
}

function toDecisionCandidate(c: PolicyTournamentCandidate): DecisionCandidate {
  return {
    candidateId: c.candidateId,
    model: c.model,
    provider: c.provider,
    modelVersion: c.modelVersion,
    available: c.available !== false,
    supportsTools: c.supportsTools ?? null,
    supportsStreaming: c.supportsStreaming ?? null,
    supportsMultimodal: c.supportsMultimodal ?? null,
    contextWindow: c.contextWindow ?? null,
    pricingKnown: c.pricingKnown !== false,
    costPerMillionUsd: c.costPerMillionUsd ?? null,
  };
}

function effectiveNumberOfModels(counts: Record<string, number>): number | null {
  const values = Object.values(counts);
  const total = values.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  let entropy = 0;
  for (const v of values) {
    const p = v / total;
    if (p > 0) entropy -= p * Math.log(p);
  }
  return Math.exp(entropy);
}

/** Beta posterior lower bound (90%) used to turn training outcomes into estimates. */
function betaLowerBound(successes: number, failures: number): number | null {
  const n = successes + failures;
  if (n === 0) return null;
  const alpha = 1 + successes;
  const beta = 1 + failures;
  const total = alpha + beta;
  const mean = alpha / total;
  const sd = Math.sqrt((alpha * beta) / (total * total * (total + 1)));
  return Math.max(0, Math.min(1, mean - 1.6448536269514722 * sd));
}

function buildTrainingEpisodes(
  trainingTasks: PolicyTournamentTask[],
  candidates: PolicyTournamentCandidate[],
  nowIso: string
): Episode[] {
  const episodes: Episode[] = [];
  for (const task of trainingTasks) {
    const attempts: AttemptRecord[] = [];
    let idx = 0;
    for (const c of candidates) {
      const outcome = task.outcomes[c.candidateId];
      if (outcome === null || outcome === undefined) continue;
      idx++;
      const success = outcome === 1;
      attempts.push({
        schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
        attemptId: `tournament:${task.taskId}:${c.candidateId}:${idx}`,
        requestId: `tournament:${task.taskId}`,
        attemptIndex: idx,
        retryCount: 0,
        candidateId: c.candidateId,
        provider: c.provider,
        model: c.model,
        modelVersion: c.modelVersion,
        fallbackUsed: false,
        transportOutcome: 'success',
        responseUsability: 'usable',
        verification: {
          outcome: success ? 'success' : 'failure',
          verifierId: 'policy-tournament-verifier',
          verifierVersion: '1',
          verifierKind: 'deterministic',
          verifierScore: success ? 1 : 0,
          verifierReliability: 1,
        },
        ...(task.costs?.[c.candidateId] != null
          ? { actualCost: task.costs[c.candidateId] as number }
          : {}),
        timestamp: nowIso,
        completedAt: nowIso,
      });
    }
    if (attempts.length === 0) continue;
    const request: RequestRecord = {
      schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
      requestId: `tournament:${task.taskId}`,
      idempotencyKey: `tournament:${task.taskId}`,
      taskSignature: task.taskSignature,
      candidateSet: attempts.map((a) => a.candidateId),
      selectedCandidate: null,
      propensity: 1,
      decisionPolicyVersion: 'policy-tournament-v1',
      routerVersion: 'policy-tournament',
      decisionProvenance: { policy: 'policy_tournament', candidates: attempts.length },
      executionContext: { source: 'policy_tournament', candidates: attempts.length },
      retentionClass: 'default',
      expiresAt: null,
      timestamp: nowIso,
    };
    episodes.push({ request, attempts });
  }
  return episodes;
}

/**
 * Run a tournament of decision policies over the same candidate pool and the
 * same locked holdout of tasks.
 *
 * Deterministic for a given input (split and bootstrap are seeded).
 */
export function runDecisionPolicyTournament(
  input: PolicyTournamentInput
): PolicyTournamentResult {
  const holdoutFraction = input.holdoutFraction ?? 0.4;
  const splitSeed = input.splitSeed ?? 13;
  const bootstrapSamples =
    input.bootstrapSamples ?? DECISION_POLICY_TOURNAMENT_BOOTSTRAP_SAMPLES;
  const nowMs = input.nowMs ?? Date.parse('2026-12-31T00:00:00.000Z');
  const nowIso = new Date(nowMs).toISOString();
  const generatedAt = input.generatedAt ?? nowIso;

  const candidates = [...input.candidates].sort((a, b) =>
    a.candidateId.localeCompare(b.candidateId)
  );
  const candidateIds = candidates.map((c) => c.candidateId);
  const candidateSet = new Set(candidateIds);

  const splitMode: GroupedSplitMode = input.splitMode ?? 'grouped';
  const groupKeyOf =
    input.splitGroupKeyOf ??
    ((t: PolicyTournamentTask) =>
      t.sourceGroup ??
      (t.trajectoryId ? `${defaultTaskGroupKey(t.taskId)}::${t.trajectoryId}` : defaultTaskGroupKey(t.taskId)));

  let trainingTasks: PolicyTournamentTask[];
  let holdoutIds: string[];
  if (splitMode === 'grouped') {
    const split = splitGroupedHoldout(input.tasks, {
      holdoutFraction,
      splitSeed,
      mode: 'grouped',
      groupKeyOf,
    });
    trainingTasks = split.training;
    holdoutIds = split.holdoutIds;
  } else {
    const split = splitGroupedHoldout(input.tasks, {
      holdoutFraction,
      splitSeed,
      mode: 'chronological_grouped',
      groupKeyOf,
      chronologicalKeyOf: (t: PolicyTournamentTask) => t.timestamp,
    });
    trainingTasks = split.training;
    holdoutIds = split.holdoutIds;
  }
  const holdoutTasks = input.tasks.filter((t) => holdoutIds.includes(t.taskId));

  // ---- training-only evidence ----
  const trainingCounts: Record<string, { successes: number; failures: number }> = {};
  for (const id of candidateIds) trainingCounts[id] = { successes: 0, failures: 0 };
  for (const task of trainingTasks) {
    for (const id of candidateIds) {
      const o = task.outcomes[id];
      if (o === 1) trainingCounts[id].successes++;
      else if (o === 0) trainingCounts[id].failures++;
    }
  }

  // Best fixed model: argmax training success rate (ties: lower mean cost, then id)
  let bestFixedCandidateId: string | null = null;
  let bestFixedScore = -1;
  for (const id of candidateIds) {
    const { successes, failures } = trainingCounts[id];
    const denom = successes + failures;
    const rate = denom > 0 ? successes / denom : -1;
    if (rate > bestFixedScore) {
      bestFixedScore = rate;
      bestFixedCandidateId = id;
    }
  }
  if (bestFixedScore < 0) bestFixedCandidateId = null;

  const successEstimates: Record<string, number | null> = {};
  for (const id of candidateIds) {
    successEstimates[id] = betaLowerBound(
      trainingCounts[id].successes,
      trainingCounts[id].failures
    );
  }

  const neighbourTasks: QueryNeighbourTask[] = trainingTasks.map((task) => ({
    taskId: task.taskId,
    terms: signatureTerms(task.taskSignature),
    outcomes: candidateIds
      .filter((id) => task.outcomes[id] === 0 || task.outcomes[id] === 1)
      .map((id) => ({
        candidateId: id,
        outcome: task.outcomes[id] === 1 ? ('success' as const) : ('failure' as const),
      })),
  }));

  const episodes = buildTrainingEpisodes(trainingTasks, candidates, nowIso);

  const decisionCandidates = candidates.map(toDecisionCandidate);
  const constraints: DecisionConstraints = {
    estimatedPromptTokens: 1000,
    estimatedCompletionTokens: 500,
    ...(input.constraints ?? {}),
  };

  // Registry enforces the shared eligibility gate for every policy.
  const registry = new DecisionPolicyRegistry();
  for (const policy of input.policies) registry.register(policy);

  // ---- evaluate every policy on the same holdout tasks ----
  const selectionByPolicy = new Map<string, Map<string, string | null>>();
  const errorByPolicy = new Map<string, number>();

  for (const policy of input.policies) {
    const choices = new Map<string, string | null>();
    let errors = 0;
    for (const task of holdoutTasks) {
      const di: DecisionInput = {
        requestId: `tournament:${task.taskId}`,
        prompt: task.prompt,
        candidates: decisionCandidates,
        constraints,
        taskSignature: task.taskSignature,
        episodes,
        neighbourTasks,
        successEstimates,
        session: { stage: task.stage ?? 'unknown' },
      };
      try {
        const out = registry.decide(policy.id, di);
        choices.set(task.taskId, out.selectedCandidateId);
      } catch {
        errors++;
        choices.set(task.taskId, null);
      }
    }
    selectionByPolicy.set(policy.id, choices);
    errorByPolicy.set(policy.id, errors);
  }

  const outcomeFor = (task: PolicyTournamentTask, cid: string | null): 0 | 1 | null => {
    if (!cid || !candidateSet.has(cid)) return null;
    const o = task.outcomes[cid];
    return o === 1 || o === 0 ? o : null;
  };

  const compareTo = (
    choices: Map<string, string | null>,
    baselineChoice: (task: PolicyTournamentTask) => string | null
  ): PolicyTournamentLift | null => {
    const a: number[] = [];
    const b: number[] = [];
    for (const task of holdoutTasks) {
      const o = outcomeFor(task, choices.get(task.taskId) ?? null);
      const bo = outcomeFor(task, baselineChoice(task));
      if (o === null || bo === null) continue;
      a.push(o);
      b.push(bo);
    }
    if (a.length === 0) return null;
    const policyRate = a.reduce((x, y) => x + y, 0) / a.length;
    const baselineRate = b.reduce((x, y) => x + y, 0) / b.length;
    const ci = bootstrapPairedCI(a, b, {
      samples: bootstrapSamples,
      seed: DECISION_POLICY_TOURNAMENT_BOOTSTRAP_SEED,
      confidence: 0.95,
    });
    return {
      tasks: a.length,
      policyRate,
      baselineRate,
      lift: policyRate - baselineRate,
      ciLo: Number.isFinite(ci.lo) ? ci.lo : 0,
      ciHi: Number.isFinite(ci.hi) ? ci.hi : 0,
    };
  };

  const byPolicy: PolicyTournamentPolicyResult[] = input.policies.map((policy) => {
    const choices = selectionByPolicy.get(policy.id)!;
    let observed = 0;
    let successes = 0;
    let failures = 0;
    let totalCost = 0;
    let costMissing = false;
    let undecided = 0;
    const selectionCounts: Record<string, number> = {};

    for (const task of holdoutTasks) {
      const cid = choices.get(task.taskId) ?? null;
      if (!cid) {
        undecided++;
        continue;
      }
      selectionCounts[cid] = (selectionCounts[cid] ?? 0) + 1;
      const o = outcomeFor(task, cid);
      if (o === null) continue;
      observed++;
      if (o === 1) successes++;
      else failures++;
      const cost = task.costs?.[cid];
      if (typeof cost === 'number' && Number.isFinite(cost)) totalCost += cost;
      else costMissing = true;
    }

    const denom = successes + failures;
    const verifiedSuccessRate = denom > 0 ? successes / denom : null;
    const totalCostUsd = observed > 0 && !costMissing ? totalCost : null;
    const costPerVerifiedSuccessUsd =
      successes > 0 && totalCostUsd != null ? totalCostUsd / successes : null;

    return {
      policy: {
        id: policy.id,
        version: policy.version,
        shadowOnly: policy.shadowOnly,
        description: policy.description,
        configHash: policy.configHash,
      },
      trials: holdoutTasks.length,
      observedTrials: observed,
      unobservedTrials: holdoutTasks.length - observed,
      verifiedSuccesses: successes,
      verifiedFailures: failures,
      verifiedSuccessRate,
      totalCostUsd,
      costPerVerifiedSuccessUsd,
      selectionCounts,
      distinctModels: Object.keys(selectionCounts).length,
      effectiveNumberOfModels: effectiveNumberOfModels(selectionCounts),
      undecidedTrials: undecided,
      errorTrials: errorByPolicy.get(policy.id) ?? 0,
      liftVsBestFixed: bestFixedCandidateId
        ? compareTo(choices, () => bestFixedCandidateId)
        : null,
      liftVsLegacy: input.legacySelector
        ? compareTo(choices, (task) => input.legacySelector!(task))
        : null,
    };
  });

  return {
    schemaVersion: DECISION_POLICY_TOURNAMENT_SCHEMA_VERSION,
    generatedAt,
    splitSeed,
    holdoutFraction,
    splitMode,
    bootstrapSamples,
    holdoutTaskIds: holdoutIds,
    trainingTaskIds: trainingTasks.map((t) => t.taskId).sort(),
    candidates: candidateIds,
    bestFixedCandidateId,
    byPolicy,
  };
}
