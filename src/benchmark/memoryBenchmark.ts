/**
 * V4 Phase 5: offline evaluation harness for the memory-driven router.
 *
 * Compares, on a LOCKED HOLDOUT, with repeated runs and independently
 * verified outcomes:
 * - `legacy`: the existing heuristic router (real `routeQuery`, constrained to
 *   the benchmark candidate pool).
 * - `global_baseline`: the single globally best model chosen from training
 *   outcomes (the classic "one model for everything" baseline).
 * - `structured_memory`: memory challenger with exact/structured retrieval only
 *   (lexical/fuzzy disabled).
 * - `hybrid_memory`: memory challenger with the full Phase 3 retrieval pipeline.
 * - `oracle`: reference only, knows the latent per-task quality of every
 *   candidate (never a deployable router; used to report oracle gap).
 *
 * IMPORTANT HONESTY NOTES:
 * - The world is SYNTHETIC (`synthetic: true`). It validates the harness,
 *   determinism and gate logic; it is NOT evidence of real-world model quality.
 * - Outcomes are "independently verified": transport success, response
 *   usability and verification are modelled as separate events, and only a
 *   verification verdict counts as a verified success.
 * - Selection bias: memory policies only ever seen outcomes of candidates they
 *   (or their exploration/backoff) selected. Holdout evaluation never lets a
 *   policy see the holdout outcomes, and oracle is reported separately.
 * - Shadow mode validates integration/logging only, not counterfactual quality.
 */

import { createHash } from 'node:crypto';
import { SeededRandom } from '../decision/seededRandom';
import { registerProvider, deregisterProvider } from '../providers/providerConfig';
import { routeQuery, invalidateProfileCache, resetDiversityState } from '../routing/advancedRouter';
import { candidateIdentity, parseCandidateIdentity } from '../identity/candidateIdentity';
import { deriveTaskSignature, type TaskSignature } from '../learning/taskSignature';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  type AttemptRecord,
  type AttemptVerification,
  type Episode,
  type RequestRecord,
} from '../learning/episodeStore';
import {
  selectWithMemoryChallenger,
  type ChallengerConstraints,
  type MemoryChallengerCandidate,
} from '../learning/memoryChallenger';
import type { ResponseUsability, TransportOutcome } from '../learning/eventLedger';

export const MEMORY_BENCHMARK_SCHEMA_VERSION = 'memory-benchmark-v1';
export const MEMORY_BENCHMARK_SUITE_SCHEMA_VERSION = 'memory-benchmark-suite-v1';

export const MEMORY_BENCHMARK_POLICIES = [
  'legacy',
  'global_baseline',
  'structured_memory',
  'hybrid_memory',
  'oracle',
] as const;
export type MemoryBenchmarkPolicy = (typeof MEMORY_BENCHMARK_POLICIES)[number];

const NICHES = ['coding', 'reasoning', 'retrieval', 'creative'] as const;
const NOW_MS = Date.parse('2026-12-21T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

// ============================================================
// WORLD
// ============================================================

export interface MemoryWorldCandidate {
  candidateId: string;
  /** Legacy `provider/model` key used by MODEL_PROFILES / routeQuery. */
  legacyKey: string;
  provider: string;
  model: string;
  modelVersion: string;
  costPer1kInputUsd: number;
  costPer1kOutputUsd: number;
  baseQuality: number;
  nicheQuality: Record<string, number>;
  transportReliability: number;
  usabilityRate: number;
  latencyMs: number;
}

export interface MemoryWorldTask {
  taskId: string;
  prompt: string;
  niche: string;
  difficulty: number;
  budgetUsd: number;
  /** Tool names the task requires (part of the task signature). */
  tools: string[];
}

export interface MemoryBenchmarkWorld {
  schemaVersion: typeof MEMORY_BENCHMARK_SCHEMA_VERSION;
  synthetic: true;
  seed: number;
  candidates: MemoryWorldCandidate[];
  tasks: MemoryWorldTask[];
}

export interface CreateWorldOptions {
  seed?: number;
  candidateCount?: number;
  taskCount?: number;
}

const PROMPT_TEMPLATES: Array<(i: number, niche: string) => string> = [
  (i, n) => `implement a TypeScript function number ${i} that parses a CSV file for ${n}`,
  (i, n) => `fix this TypeScript bug number ${i} where the ${n} parser drops the last row`,
  (i, n) => `explain how the ${n} hash table implementation number ${i} handles collisions`,
  (i, n) => `summarize the ${n} design document number ${i} about the routing pipeline`,
  (i, n) => `extract all email addresses from the ${n} text number ${i} and output JSON`,
  (i, n) => `write a short ${n} poem number ${i} about autonomous systems`,
];

export function createMemoryBenchmarkWorld(opts: CreateWorldOptions = {}): MemoryBenchmarkWorld {
  const seed = opts.seed ?? 7;
  const candidateCount = opts.candidateCount ?? 4;
  const taskCount = opts.taskCount ?? 200;
  const rng = new SeededRandom(seed);

  const candidates: MemoryWorldCandidate[] = [];
  for (let i = 0; i < candidateCount; i++) {
    const provider = `bench-${i}`;
    const model = `model-${i}`;
    const costPer1kInputUsd = 0.002 + rng.next() * 0.028;
    const costPer1kOutputUsd = costPer1kInputUsd * (2 + rng.next() * 1.5);
    const nicheQuality: Record<string, number> = {};
    for (const niche of NICHES) nicheQuality[niche] = -0.18 + rng.next() * 0.36;
    candidates.push({
      candidateId: candidateIdentity(provider, model, '1'),
      legacyKey: `${provider}/${model}`,
      provider,
      model,
      modelVersion: '1',
      costPer1kInputUsd,
      costPer1kOutputUsd,
      baseQuality: 0.5 + rng.next() * 0.42,
      nicheQuality,
      transportReliability: 0.92 + rng.next() * 0.07,
      usabilityRate: 0.93 + rng.next() * 0.06,
      latencyMs: 300 + Math.floor(rng.next() * 2500),
    });
  }

  const tasks: MemoryWorldTask[] = [];
  const toolPool = ['search', 'calculator', 'code_executor', 'browser', 'sql', 'files', 'scheduler', 'notifier'];
  for (let i = 0; i < taskCount; i++) {
    const niche = NICHES[i % NICHES.length];
    const template = PROMPT_TEMPLATES[i % PROMPT_TEMPLATES.length];
    const difficulty = rng.next();
    const budgetUsd = 0.05 + rng.next() * 0.2;
    // Heterogeneous workloads: varied tool sets and context lengths so task
    // signatures (intent/language/modality/context/output contract/tools/risk/
    // complexity/execution mode) are genuinely different across tasks.
    const toolCount = i % 4; // 0, 1, 2, 3 tools
    const tools = Array.from({ length: toolCount }, (_, k) => toolPool[(i + k) % toolPool.length]);
    const padding = 'background context '.repeat((i % 9) * 90);
    tasks.push({
      taskId: `task-${String(i).padStart(4, '0')}`,
      prompt: `${template(i, niche)}. Niche: ${niche}. ${padding}`.trim(),
      niche,
      difficulty,
      budgetUsd,
      tools,
    });
  }

  return {
    schemaVersion: MEMORY_BENCHMARK_SCHEMA_VERSION,
    synthetic: true,
    seed,
    candidates,
    tasks,
  };
}

// ============================================================
// DETERMINISTIC LATENT OUTCOMES (independent verifier model)
// ============================================================

function uniform(...parts: Array<string | number>): number {
  const h = createHash('sha256').update(parts.join('|')).digest();
  return h.readUInt32BE(0) / 0xffffffff;
}

function taskTokens(task: MemoryWorldTask): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens: 400 + Math.round(task.difficulty * 1600),
    outputTokens: 200 + Math.round(task.difficulty * 200),
  };
}

export function taskCostUsd(cand: MemoryWorldCandidate, task: MemoryWorldTask): number {
  const { inputTokens, outputTokens } = taskTokens(task);
  return (inputTokens / 1000) * cand.costPer1kInputUsd + (outputTokens / 1000) * cand.costPer1kOutputUsd;
}

export function expectedVerifiedSuccess(cand: MemoryWorldCandidate, task: MemoryWorldTask): number {
  const p = Math.max(
    0.01,
    Math.min(0.99, cand.baseQuality + (cand.nicheQuality[task.niche] ?? 0) - 0.25 * (task.difficulty - 0.5))
  );
  return p * cand.transportReliability * cand.usabilityRate;
}

export interface LatentOutcome {
  transportOutcome: TransportOutcome;
  responseUsability?: ResponseUsability;
  verification?: AttemptVerification;
  latencyMs: number;
  actualCostUsd: number;
}

/**
 * Realise one attempt from the latent world. Transport success, usability and
 * verified correctness are drawn separately.
 */
export function latentOutcome(
  task: MemoryWorldTask,
  cand: MemoryWorldCandidate,
  repeatSeed: number,
  stage: 'train' | 'holdout'
): LatentOutcome {
  const base = `${repeatSeed}|${stage}|${task.taskId}|${cand.candidateId}`;
  const transportOk = uniform(base, 'transport') <= cand.transportReliability;
  if (!transportOk) {
    const kinds: TransportOutcome[] = ['timeout', 'rate_limited', 'provider_error'];
    const transportOutcome = kinds[Math.floor(uniform(base, 'transport-kind') * kinds.length) % kinds.length];
    return {
      transportOutcome,
      latencyMs: cand.latencyMs,
      actualCostUsd: 0,
    };
  }

  const usable = uniform(base, 'usability') <= cand.usabilityRate;
  if (!usable) {
    return {
      transportOutcome: 'success',
      responseUsability: 'empty',
      latencyMs: cand.latencyMs,
      actualCostUsd: taskCostUsd(cand, task),
    };
  }

  const p = Math.max(
    0.01,
    Math.min(0.99, cand.baseQuality + (cand.nicheQuality[task.niche] ?? 0) - 0.25 * (task.difficulty - 0.5))
  );
  const success = uniform(base, 'quality') <= p;
  const u = uniform(base, 'score');
  const verifierScore = success ? 0.8 + 0.2 * u : 0.2 * u;

  return {
    transportOutcome: 'success',
    responseUsability: 'usable',
    latencyMs: cand.latencyMs,
    actualCostUsd: taskCostUsd(cand, task),
    verification: {
      outcome: success ? 'success' : 'failure',
      verifierId: 'offline-verifier',
      verifierVersion: '1',
      verifierKind: 'deterministic',
      verifierScore,
      verifierReliability: 1,
      evidenceStatus: 'independently_verified',
      evidenceProvenance: 'synthetic://offline-verifier@1',
    },
  };
}

// ============================================================
// SPLIT (LOCKED HOLDOUT)
// ============================================================

export interface HoldoutSplit {
  training: MemoryWorldTask[];
  holdout: MemoryWorldTask[];
  holdoutIds: string[];
  holdoutHash: string;
}

/**
 * Deterministic split: tasks are ordered by `sha256(splitSeed|taskId)` and the
 * first `ceil(fraction * n)` become the locked holdout. The holdout hash must
 * remain stable across repeated runs.
 */
export function splitHoldout(
  world: MemoryBenchmarkWorld,
  holdoutFraction = 0.4,
  splitSeed = 13
): HoldoutSplit {
  const ordered = [...world.tasks].sort((a, b) => {
    const ha = createHash('sha256').update(`${splitSeed}|${a.taskId}`).digest('hex');
    const hb = createHash('sha256').update(`${splitSeed}|${b.taskId}`).digest('hex');
    return ha.localeCompare(hb) || a.taskId.localeCompare(b.taskId);
  });
  const holdoutCount = Math.max(1, Math.ceil(ordered.length * holdoutFraction));
  const holdout = ordered.slice(0, holdoutCount);
  const training = ordered.slice(holdoutCount);
  const holdoutIds = holdout.map((t) => t.taskId).sort();
  const holdoutHash = createHash('sha256').update(holdoutIds.join('\n')).digest('hex');
  return { training, holdout, holdoutIds, holdoutHash };
}

// ============================================================
// LEGACY ROUTER BRIDGE
// ============================================================

function withBenchProviders<T>(world: MemoryBenchmarkWorld, fn: () => T): T {
  for (const c of world.candidates) {
    registerProvider(c.provider, {
      id: c.provider,
      name: `Bench ${c.provider}`,
      baseUrl: 'http://bench.invalid/v1',
      apiKeyEnv: '',
      apiKey: 'bench-key-not-real',
      models: [c.model],
      costPerK: { input: c.costPer1kInputUsd, output: c.costPer1kOutputUsd },
      format: 'openai',
      type: 'api',
      priority: 10,
      maxTokens: 8192,
    });
  }
  invalidateProfileCache();
  resetDiversityState();
  try {
    return fn();
  } finally {
    for (const c of world.candidates) deregisterProvider(c.provider);
    invalidateProfileCache();
    resetDiversityState();
  }
}

function legacyChoose(world: MemoryBenchmarkWorld, task: MemoryWorldTask): string | null {
  const legacyKeys = world.candidates.map((c) => c.legacyKey);
  const decision = routeQuery(task.prompt, legacyKeys);
  const match = world.candidates.find((c) => c.legacyKey === decision.primary_model);
  if (match) return match.candidateId;
  const sorted = [...world.candidates].sort((a, b) => a.candidateId.localeCompare(b.candidateId));
  return sorted[0]?.candidateId ?? null;
}

// ============================================================
// EPISODE CONSTRUCTION
// ============================================================

function toChallengerCandidate(c: MemoryWorldCandidate): MemoryChallengerCandidate {
  return {
    candidateId: c.candidateId,
    provider: c.provider,
    model: c.model,
    modelVersion: c.modelVersion,
    available: true,
    maxContextTokens: 128_000,
    supportsTools: true,
    supportsMultimodal: false,
    supportsStreaming: false,
    costPer1kInputUsd: c.costPer1kInputUsd,
    costPer1kOutputUsd: c.costPer1kOutputUsd,
    latencyMsHint: c.latencyMs,
  };
}

function buildEpisode(
  world: MemoryBenchmarkWorld,
  task: MemoryWorldTask,
  signature: TaskSignature,
  cand: MemoryWorldCandidate,
  outcome: LatentOutcome,
  requestId: string,
  timestampMs: number
): Episode {
  const ts = new Date(timestampMs).toISOString();
  const eligible = world.candidates
    .filter((c) => taskCostUsd(c, task) <= task.budgetUsd)
    .map((c) => c.candidateId);
  const candidateSet = eligible.includes(cand.candidateId) ? eligible : [...eligible, cand.candidateId];
  const request: RequestRecord = {
    schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
    requestId,
    idempotencyKey: `${requestId}:idem`,
    taskSignature: signature,
    candidateSet,
    selectedCandidate: cand.candidateId,
    decisionPolicyVersion: 'memory-benchmark-v1',
    routerVersion: '2.18.0',
    timestamp: ts,
  };
  const attempt: AttemptRecord = {
    schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
    attemptId: `${requestId}:a1`,
    requestId,
    attemptIndex: 1,
    candidateId: cand.candidateId,
    provider: cand.provider,
    model: cand.model,
    modelVersion: cand.modelVersion,
    fallbackUsed: false,
    transportOutcome: outcome.transportOutcome,
    responseUsability: outcome.responseUsability,
    verification: outcome.verification,
    latencyMs: outcome.latencyMs,
    actualCost: outcome.actualCostUsd,
    timestamp: ts,
    completedAt: ts,
  };
  return { request, attempts: [attempt] };
}

// ============================================================
// TRAINING
// ============================================================

export const STRUCTURED_ONLY_THRESHOLDS: Partial<ChallengerConstraints> = {
  lexicalThreshold: 2,
  fuzzyThreshold: 2,
};

export function trainMemoryEpisodes(
  world: MemoryBenchmarkWorld,
  training: MemoryWorldTask[],
  policy: 'structured_memory' | 'hybrid_memory',
  repeatSeed: number,
  constraints: ChallengerConstraints,
  explorationRate: number
): Episode[] {
  const episodes: Episode[] = [];
  const candidates = world.candidates.map(toChallengerCandidate);
  const byId = new Map(world.candidates.map((c) => [c.candidateId, c]));
  const challengerConstraints =
    policy === 'structured_memory'
      ? { ...constraints, ...STRUCTURED_ONLY_THRESHOLDS }
      : constraints;

  for (let i = 0; i < training.length; i++) {
    const task = training[i];
    const signature = deriveTaskSignature({
      prompt: task.prompt,
      streaming: false,
      toolNames: task.tools,
      hasTools: task.tools.length > 0,
    });
    const eligibleIds = world.candidates
      .filter((c) => taskCostUsd(c, task) <= task.budgetUsd)
      .map((c) => c.candidateId);
    if (eligibleIds.length === 0) continue;

    const eligibleCandidates = candidates.filter((c) => eligibleIds.includes(c.candidateId));
    const decision = selectWithMemoryChallenger({
      taskSignature: signature,
      candidates: eligibleCandidates,
      episodes,
      constraints: challengerConstraints,
      nowMs: NOW_MS,
    });

    // Training exploration: a deterministic fraction of training tasks picks
    // candidates round-robin so the memory is not starved by early backoffs.
    // This is training-time only; holdout evaluation is greedy.
    const explore = ((i * 2654435761) % 1000) / 1000 < explorationRate;
    let chosenId: string | null = null;
    if (explore) {
      chosenId = eligibleIds[i % eligibleIds.length];
    } else if (decision.selectedCandidate) {
      chosenId = decision.selectedCandidate;
    } else {
      chosenId = legacyChoose(world, task) ?? eligibleIds[0];
    }
    if (!chosenId) continue;
    if (!eligibleIds.includes(chosenId)) chosenId = eligibleIds[0];

    const cand = byId.get(chosenId)!;
    const outcome = latentOutcome(task, cand, repeatSeed, 'train');
    episodes.push(
      buildEpisode(
        world,
        task,
        signature,
        cand,
        outcome,
        `train-${task.taskId}-${i}`,
        NOW_MS - (training.length - i) * 60_000
      )
    );
  }
  return episodes;
}

// ============================================================
// EVALUATION
// ============================================================

export interface MemoryPolicyMetrics {
  synthetic: true;
  policy: MemoryBenchmarkPolicy;
  tasks: number;
  verifiedSuccesses: number;
  verifiedSuccessRate: number;
  meanVerifiedScore: number;
  transportSuccessRate: number;
  usabilityRate: number;
  totalCostUsd: number;
  meanCostUsd: number;
  costPerVerifiedSuccessUsd: number | null;
  backoffCount: number;
  selectionCounts: Record<string, number>;
}

export interface PolicyEvaluation {
  metrics: MemoryPolicyMetrics;
  choices: Array<{
    taskId: string;
    candidateId: string | null;
    verifiedSuccess: boolean;
    backoff: boolean;
  }>;
}

function aggregateMetrics(
  policy: MemoryBenchmarkPolicy,
  choices: PolicyEvaluation['choices'],
  scoreSum: number,
  costSum: number
): MemoryPolicyMetrics {
  const tasks = choices.length;
  const successes = choices.filter((c) => c.verifiedSuccess).length;
  const selectionCounts: Record<string, number> = {};
  for (const c of choices) {
    if (c.candidateId) selectionCounts[c.candidateId] = (selectionCounts[c.candidateId] ?? 0) + 1;
  }
  return {
    synthetic: true,
    policy,
    tasks,
    verifiedSuccesses: successes,
    verifiedSuccessRate: tasks > 0 ? successes / tasks : 0,
    meanVerifiedScore: tasks > 0 ? scoreSum / tasks : 0,
    transportSuccessRate: 0, // filled by caller
    usabilityRate: 0,
    totalCostUsd: costSum,
    meanCostUsd: tasks > 0 ? costSum / tasks : 0,
    costPerVerifiedSuccessUsd: successes > 0 ? costSum / successes : null,
    backoffCount: choices.filter((c) => c.backoff).length,
    selectionCounts,
  };
}

function chooseGlobalBaseline(
  world: MemoryBenchmarkWorld,
  training: MemoryWorldTask[],
  repeatSeed: number
): string | null {
  let best: { id: string; successRate: number; costPerSuccess: number } | null = null;
  for (const cand of world.candidates) {
    let successes = 0;
    let cost = 0;
    for (const task of training) {
      if (taskCostUsd(cand, task) > task.budgetUsd) continue;
      const o = latentOutcome(task, cand, repeatSeed, 'train');
      if (o.verification?.outcome === 'success') successes++;
      cost += o.actualCostUsd;
    }
    const successRate = training.length > 0 ? successes / training.length : 0;
    const costPerSuccess = successes > 0 ? cost / successes : Number.POSITIVE_INFINITY;
    if (
      !best ||
      successRate > best.successRate ||
      (successRate === best.successRate && costPerSuccess < best.costPerSuccess) ||
      (successRate === best.successRate && costPerSuccess === best.costPerSuccess && cand.candidateId < best.id)
    ) {
      best = { id: cand.candidateId, successRate, costPerSuccess };
    }
  }
  return best?.id ?? null;
}

export interface SingleRunOptions {
  repeatSeed: number;
  constraints?: ChallengerConstraints;
  explorationRate?: number;
  holdoutFraction?: number;
  splitSeed?: number;
  /** Include the training episodes used by the hybrid memory policy (diagnostics). */
  includeEpisodes?: boolean;
}

export interface SingleRunResult {
  repeatSeed: number;
  holdoutIds: string[];
  holdoutHash: string;
  evaluations: Record<MemoryBenchmarkPolicy, PolicyEvaluation>;
  /** Present only when `includeEpisodes` was requested. */
  hybridEpisodes?: Episode[];
}

function evaluatePolicy(
  world: MemoryBenchmarkWorld,
  holdout: MemoryWorldTask[],
  policy: MemoryBenchmarkPolicy,
  trainedEpisodes: Episode[],
  globalCandidateId: string | null,
  opts: SingleRunOptions
): PolicyEvaluation {
  const byId = new Map(world.candidates.map((c) => [c.candidateId, c]));
  const candidates = world.candidates.map(toChallengerCandidate);
  const constraints = opts.constraints ?? {};
  const constraintsForPolicy =
    policy === 'structured_memory' ? { ...constraints, ...STRUCTURED_ONLY_THRESHOLDS } : constraints;

  const choices: PolicyEvaluation['choices'] = [];
  let scoreSum = 0;
  let costSum = 0;
  let transportSuccesses = 0;
  let transportAttempts = 0;
  let usableResponses = 0;

  for (const task of holdout) {
    const signature = deriveTaskSignature({
      prompt: task.prompt,
      streaming: false,
      toolNames: task.tools,
      hasTools: task.tools.length > 0,
    });
    const eligibleIds = world.candidates
      .filter((c) => taskCostUsd(c, task) <= task.budgetUsd)
      .map((c) => c.candidateId);

    let chosenId: string | null = null;
    let backoff = false;

    if (eligibleIds.length > 0) {
      switch (policy) {
        case 'legacy':
          chosenId = legacyChoose(world, task);
          break;
        case 'global_baseline':
          chosenId = globalCandidateId && eligibleIds.includes(globalCandidateId)
            ? globalCandidateId
            : eligibleIds[0];
          break;
        case 'structured_memory':
        case 'hybrid_memory': {
          const decision = selectWithMemoryChallenger({
            taskSignature: signature,
            candidates: candidates.filter((c) => eligibleIds.includes(c.candidateId)),
            episodes: trainedEpisodes,
            constraints: constraintsForPolicy,
            nowMs: NOW_MS,
          });
          if (decision.selectedCandidate) {
            chosenId = decision.selectedCandidate;
          } else {
            backoff = true;
            chosenId = legacyChoose(world, task) ?? eligibleIds[0];
          }
          break;
        }
        case 'oracle': {
          let best: string | null = null;
          let bestP = -1;
          for (const id of eligibleIds) {
            const p = expectedVerifiedSuccess(byId.get(id)!, task);
            if (p > bestP || (p === bestP && best != null && id < best)) {
              bestP = p;
              best = id;
            }
          }
          chosenId = best;
          break;
        }
      }
    }
    if (!chosenId) {
      choices.push({ taskId: task.taskId, candidateId: null, verifiedSuccess: false, backoff: true });
      continue;
    }

    const cand = byId.get(chosenId)!;
    const outcome = latentOutcome(task, cand, opts.repeatSeed, 'holdout');
    const verifiedSuccess = outcome.verification?.outcome === 'success';
    scoreSum += outcome.verification?.verifierScore ?? 0;
    costSum += outcome.actualCostUsd;
    if (outcome.transportOutcome === 'success') transportSuccesses++;
    transportAttempts++;
    if (outcome.responseUsability === 'usable') usableResponses++;

    choices.push({ taskId: task.taskId, candidateId: chosenId, verifiedSuccess, backoff });
  }

  const metrics = aggregateMetrics(policy, choices, scoreSum, costSum);
  metrics.transportSuccessRate = transportAttempts > 0 ? transportSuccesses / transportAttempts : 0;
  metrics.usabilityRate = transportSuccesses > 0 ? usableResponses / transportSuccesses : 0;
  return { metrics, choices };
}

/**
 * Run one repeat over the locked holdout. Training memories are built only
 * from `training` tasks; the holdout is never used to build memory.
 */
export function runMemoryBenchmark(
  world: MemoryBenchmarkWorld,
  opts: SingleRunOptions
): SingleRunResult {
  const split = splitHoldout(world, opts.holdoutFraction ?? 0.4, opts.splitSeed ?? 13);
  const constraints = opts.constraints ?? {};
  const explorationRate = opts.explorationRate ?? 0.5;
  const globalId = chooseGlobalBaseline(world, split.training, opts.repeatSeed);

  return withBenchProviders(world, () => {
    const structuredEpisodes = trainMemoryEpisodes(
      world,
      split.training,
      'structured_memory',
      opts.repeatSeed,
      constraints,
      explorationRate
    );
    const hybridEpisodes = trainMemoryEpisodes(
      world,
      split.training,
      'hybrid_memory',
      opts.repeatSeed,
      constraints,
      explorationRate
    );

    const evaluations = {} as Record<MemoryBenchmarkPolicy, PolicyEvaluation>;
    evaluations.legacy = evaluatePolicy(world, split.holdout, 'legacy', [], globalId, opts);
    evaluations.global_baseline = evaluatePolicy(world, split.holdout, 'global_baseline', [], globalId, opts);
    evaluations.structured_memory = evaluatePolicy(
      world,
      split.holdout,
      'structured_memory',
      structuredEpisodes,
      globalId,
      opts
    );
    evaluations.hybrid_memory = evaluatePolicy(
      world,
      split.holdout,
      'hybrid_memory',
      hybridEpisodes,
      globalId,
      opts
    );
    evaluations.oracle = evaluatePolicy(world, split.holdout, 'oracle', [], globalId, opts);

    return {
      repeatSeed: opts.repeatSeed,
      holdoutIds: split.holdoutIds,
      holdoutHash: split.holdoutHash,
      evaluations,
      ...(opts.includeEpisodes ? { hybridEpisodes } : {}),
    };
  });
}

// ============================================================
// REPEATED RUNS + AGGREGATION
// ============================================================

export interface MeanCI {
  mean: number | null;
  ci95: [number | null, number | null];
  min: number | null;
  max: number | null;
}

function meanCI(values: Array<number | null>): MeanCI {
  const xs = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (xs.length === 0) return { mean: null, ci95: [null, null], min: null, max: null };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance =
    xs.length > 1 ? xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (xs.length - 1) : 0;
  const half = 1.96 * Math.sqrt(variance / xs.length);
  return {
    mean,
    ci95: [mean - half, mean + half],
    min: Math.min(...xs),
    max: Math.max(...xs),
  };
}

export interface PolicyAggregate {
  policy: MemoryBenchmarkPolicy;
  runs: number;
  verifiedSuccessRate: MeanCI;
  meanVerifiedScore: MeanCI;
  transportSuccessRate: MeanCI;
  usabilityRate: MeanCI;
  meanCostUsd: MeanCI;
  costPerVerifiedSuccessUsd: MeanCI;
  backoffCountMean: number;
  selectionCounts: Record<string, number>;
}

export interface RolloutGates {
  minHoldoutTasks: number;
  minHybridVerifiedSuccessRate: number;
  minLiftOverLegacy: number;
  minLiftOverGlobalBaseline: number;
  maxCostPerVerifiedSuccessRatioVsLegacy: number;
  maxOracleGap: number;
}

export const DEFAULT_ROLLOUT_GATES: RolloutGates = {
  minHoldoutTasks: 20,
  minHybridVerifiedSuccessRate: 0.5,
  minLiftOverLegacy: 0.05,
  minLiftOverGlobalBaseline: 0.0,
  maxCostPerVerifiedSuccessRatioVsLegacy: 1.25,
  maxOracleGap: 0.35,
};

export interface RolloutGateCriterion {
  name: string;
  actual: number | string | null;
  threshold: number | string | null;
  passed: boolean;
  note?: string;
}

export interface RolloutGateResult {
  passed: boolean;
  verdict: 'pass' | 'fail' | 'insufficient_evidence';
  criteria: RolloutGateCriterion[];
  /** Offline gates allow starting a canary ONLY; they never activate adaptive routing directly. */
  canaryAllowed: boolean;
  activationAllowed: boolean;
  rollbackPlan: string;
}

export interface MemoryBenchmarkSuiteOptions {
  worldSeed?: number;
  candidateCount?: number;
  taskCount?: number;
  holdoutFraction?: number;
  repeats?: number;
  repeatSeedBase?: number;
  splitSeed?: number;
  constraints?: ChallengerConstraints;
  explorationRate?: number;
  gates?: RolloutGates;
}

export interface MemoryBenchmarkSuiteResult {
  schemaVersion: typeof MEMORY_BENCHMARK_SUITE_SCHEMA_VERSION;
  synthetic: true;
  config: {
    worldSeed: number;
    candidateCount: number;
    taskCount: number;
    holdoutFraction: number;
    repeats: number;
    repeatSeedBase: number;
    splitSeed: number;
  };
  holdoutIds: string[];
  holdoutHash: string;
  policies: PolicyAggregate[];
  byPolicy: Record<MemoryBenchmarkPolicy, PolicyAggregate>;
  gates: RolloutGateResult;
}

const ROLLBACK_PLAN =
  'Set A3M_DECISION_ENGINE=legacy (default) and A3M_MEMORY_ENABLED=0; no routing state is mutated by memory modes. ' +
  'Shadow/memory modes only record decisions and always return the legacy decision.';

export function evaluateRolloutGates(
  suite: Pick<MemoryBenchmarkSuiteResult, 'holdoutIds' | 'byPolicy'>,
  gates: RolloutGates = DEFAULT_ROLLOUT_GATES
): RolloutGateResult {
  const hybrid = suite.byPolicy.hybrid_memory;
  const legacy = suite.byPolicy.legacy;
  const global = suite.byPolicy.global_baseline;
  const oracle = suite.byPolicy.oracle;

  const criteria: RolloutGateCriterion[] = [];
  const holdoutCount = suite.holdoutIds.length;
  criteria.push({
    name: 'holdout_size',
    actual: holdoutCount,
    threshold: gates.minHoldoutTasks,
    passed: holdoutCount >= gates.minHoldoutTasks,
  });

  const hRate = hybrid?.verifiedSuccessRate.mean ?? null;
  criteria.push({
    name: 'hybrid_verified_success_rate',
    actual: hRate,
    threshold: gates.minHybridVerifiedSuccessRate,
    passed: hRate != null && hRate >= gates.minHybridVerifiedSuccessRate,
  });

  const legacyRate = legacy?.verifiedSuccessRate.mean ?? null;
  const liftLegacy = hRate != null && legacyRate != null ? hRate - legacyRate : null;
  criteria.push({
    name: 'lift_over_legacy',
    actual: liftLegacy,
    threshold: gates.minLiftOverLegacy,
    passed: liftLegacy != null && liftLegacy >= gates.minLiftOverLegacy,
  });

  const globalRate = global?.verifiedSuccessRate.mean ?? null;
  const liftGlobal = hRate != null && globalRate != null ? hRate - globalRate : null;
  criteria.push({
    name: 'lift_over_global_baseline',
    actual: liftGlobal,
    threshold: gates.minLiftOverGlobalBaseline,
    passed: liftGlobal != null && liftGlobal >= gates.minLiftOverGlobalBaseline,
  });

  const hCost = hybrid?.costPerVerifiedSuccessUsd.mean ?? null;
  const lCost = legacy?.costPerVerifiedSuccessUsd.mean ?? null;
  const costRatio = hCost != null && lCost != null && lCost > 0 ? hCost / lCost : null;
  criteria.push({
    name: 'cost_per_verified_success_ratio_vs_legacy',
    actual: costRatio,
    threshold: gates.maxCostPerVerifiedSuccessRatioVsLegacy,
    passed: costRatio != null && costRatio <= gates.maxCostPerVerifiedSuccessRatioVsLegacy,
  });

  const oracleRate = oracle?.verifiedSuccessRate.mean ?? null;
  const oracleGap = oracleRate != null && hRate != null ? oracleRate - hRate : null;
  criteria.push({
    name: 'oracle_gap',
    actual: oracleGap,
    threshold: gates.maxOracleGap,
    passed: oracleGap != null && oracleGap <= gates.maxOracleGap,
  });

  const insufficient = holdoutCount < gates.minHoldoutTasks || hRate == null;
  const passed = !insufficient && criteria.every((c) => c.passed);
  return {
    passed,
    verdict: insufficient ? 'insufficient_evidence' : passed ? 'pass' : 'fail',
    criteria,
    canaryAllowed: passed,
    // Offline gates can never directly activate production routing: a canary
    // with propensity logging and rollback verification is still required.
    activationAllowed: false,
    rollbackPlan: ROLLBACK_PLAN,
  };
}

/** Run `repeats` repeated evaluations over the SAME locked holdout. */
export function runMemoryBenchmarkSuite(
  opts: MemoryBenchmarkSuiteOptions = {}
): MemoryBenchmarkSuiteResult {
  const world = createMemoryBenchmarkWorld({
    seed: opts.worldSeed ?? 7,
    candidateCount: opts.candidateCount ?? 4,
    taskCount: opts.taskCount ?? 400,
  });
  const repeats = Math.max(1, opts.repeats ?? 20);
  const repeatSeedBase = opts.repeatSeedBase ?? 1000;
  const holdoutFraction = opts.holdoutFraction ?? 0.4;
  const splitSeed = opts.splitSeed ?? 13;

  const runs: SingleRunResult[] = [];
  for (let r = 0; r < repeats; r++) {
    runs.push(
      runMemoryBenchmark(world, {
        repeatSeed: repeatSeedBase + r,
        constraints: opts.constraints,
        explorationRate: opts.explorationRate,
        holdoutFraction,
        splitSeed,
      })
    );
  }

  const holdoutIds = runs[0].holdoutIds;
  const holdoutHash = runs[0].holdoutHash;

  const byPolicy = {} as Record<MemoryBenchmarkPolicy, PolicyAggregate>;
  for (const policy of MEMORY_BENCHMARK_POLICIES) {
    const metrics = runs.map((r) => r.evaluations[policy].metrics);
    const selectionCounts: Record<string, number> = {};
    for (const m of metrics) {
      for (const [id, n] of Object.entries(m.selectionCounts)) {
        selectionCounts[id] = (selectionCounts[id] ?? 0) + n;
      }
    }
    byPolicy[policy] = {
      policy,
      runs: repeats,
      verifiedSuccessRate: meanCI(metrics.map((m) => m.verifiedSuccessRate)),
      meanVerifiedScore: meanCI(metrics.map((m) => m.meanVerifiedScore)),
      transportSuccessRate: meanCI(metrics.map((m) => m.transportSuccessRate)),
      usabilityRate: meanCI(metrics.map((m) => m.usabilityRate)),
      meanCostUsd: meanCI(metrics.map((m) => m.meanCostUsd)),
      costPerVerifiedSuccessUsd: meanCI(metrics.map((m) => m.costPerVerifiedSuccessUsd)),
      backoffCountMean: metrics.reduce((a, m) => a + m.backoffCount, 0) / metrics.length,
      selectionCounts,
    };
  }

  const gates = evaluateRolloutGates(
    { holdoutIds, byPolicy },
    opts.gates ?? DEFAULT_ROLLOUT_GATES
  );

  return {
    schemaVersion: MEMORY_BENCHMARK_SUITE_SCHEMA_VERSION,
    synthetic: true,
    config: {
      worldSeed: opts.worldSeed ?? 7,
      candidateCount: opts.candidateCount ?? 4,
      taskCount: opts.taskCount ?? 200,
      holdoutFraction,
      repeats,
      repeatSeedBase,
      splitSeed,
    },
    holdoutIds,
    holdoutHash,
    policies: MEMORY_BENCHMARK_POLICIES.map((p) => byPolicy[p]),
    byPolicy,
    gates,
  };
}

/** Human-readable summary for the CLI. */
export function formatMemoryBenchmarkReport(suite: MemoryBenchmarkSuiteResult): string {
  const lines: string[] = [];
  lines.push(`A3M V4 memory benchmark (${suite.schemaVersion}) — SYNTHETIC WORLD`);
  lines.push(`Holdout: ${suite.holdoutIds.length} tasks, hash ${suite.holdoutHash.slice(0, 16)}…`);
  lines.push(`Repeats: ${suite.config.repeats}`);
  lines.push('');
  lines.push('policy              successRate [95% CI]         cost/verifiedSuccess   backoff');
  for (const p of suite.policies) {
    const r = p.verifiedSuccessRate;
    const c = p.costPerVerifiedSuccessUsd;
    const f = (n: number | null) => (n == null ? 'n/a' : n.toFixed(4));
    lines.push(
      `${p.policy.padEnd(19)} ${f(r.mean)} [${f(r.ci95[0])}, ${f(r.ci95[1])}]   ` +
        `${f(c.mean)}                 ${p.backoffCountMean.toFixed(1)}`
    );
  }
  lines.push('');
  lines.push(`Gate verdict: ${suite.gates.verdict} (passed=${suite.gates.passed})`);
  for (const c of suite.gates.criteria) {
    lines.push(
      `  ${c.passed ? 'PASS' : 'FAIL'} ${c.name}: actual=${c.actual} threshold=${c.threshold}`
    );
  }
  lines.push(`Canary allowed: ${suite.gates.canaryAllowed}; activation allowed: ${suite.gates.activationAllowed}`);
  lines.push(`Rollback: ${suite.gates.rollbackPlan}`);
  return lines.join('\n');
}

// ============================================================
// WALK-FORWARD EVALUATION OVER REAL DURABLE MEMORY EPISODES
// ============================================================

export const OBSERVED_MEMORY_EVAL_SCHEMA_VERSION = 'observed-memory-eval-v1';

export interface ObservedMemoryEvaluationOptions {
  holdoutFraction?: number;
  constraints?: ChallengerConstraints;
  nowMs?: number;
  maxAgeMs?: number;
}

export interface ObservedPolicyMetrics {
  policy: 'structured_memory' | 'hybrid_memory';
  tasks: number;
  /** Policy selected the same candidate that was actually recorded (or backed off to legacy). */
  observedSelections: number;
  /** Policy selected a different candidate than recorded: outcome is UNKNOWN, not failure. */
  unobservedSelections: number;
  backoffCount: number;
  /** Tasks that had a verifier verdict (success or failure). */
  verifiedTasks: number;
  verifiedSuccesses: number;
  verifiedSuccessRate: number | null;
  observedCoverage: number;
  selectionCounts: Record<string, number>;
}

export interface ObservedMemoryEvaluation {
  schemaVersion: typeof OBSERVED_MEMORY_EVAL_SCHEMA_VERSION;
  source: 'durable_episodes';
  /**
   * Real recorded episodes only contain outcomes for the candidate that was
   * actually selected (selection bias). Unselected candidates' outcomes are
   * unknown and are never treated as failures.
   */
  counterfactualAvailable: false;
  totalEpisodes: number;
  trainEpisodes: number;
  holdoutEpisodes: number;
  holdoutIds: string[];
  holdoutHash: string;
  recordedBaseline: {
    tasks: number;
    verifiedTasks: number;
    verifiedSuccesses: number;
    verifiedSuccessRate: number | null;
  };
  policies: ObservedPolicyMetrics[];
  byPolicy: Record<'structured_memory' | 'hybrid_memory', ObservedPolicyMetrics>;
  notes: string[];
}

function recordedCandidateOf(ep: Episode): string | null {
  return ep.request.selectedCandidate ?? ep.attempts[0]?.candidateId ?? null;
}

/** A task's verified outcome from its recorded attempts, or null if none was verified. */
function recordedVerifiedOutcome(ep: Episode): boolean | null {
  const verifiedAttempts = ep.attempts.filter(
    (a) => a.verification && a.verification.outcome !== 'unverified'
  );
  if (verifiedAttempts.length === 0) return null;
  const last = verifiedAttempts[verifiedAttempts.length - 1];
  return last.verification!.outcome === 'success';
}

/**
 * Chronological walk-forward evaluation over durable episodes:
 * - train = earlier episodes, holdout = latest `holdoutFraction` (locked hash);
 * - memory policies are evaluated on holdout signatures using ONLY training memory;
 * - a policy selection equal to the recorded candidate (or a backoff to legacy)
 *   inherits the recorded verified outcome;
 * - a selection of a DIFFERENT candidate is reported as `unobservedSelections`
 *   because its outcome was never observed. It is never counted as a failure.
 *
 * This validates integration and measures observed coverage/quality; it cannot
 * establish counterfactual quality.
 */
export function evaluateObservedMemoryEpisodes(
  episodes: Episode[],
  opts: ObservedMemoryEvaluationOptions = {}
): ObservedMemoryEvaluation {
  const sorted = [...episodes].sort(
    (a, b) =>
      a.request.timestamp.localeCompare(b.request.timestamp) ||
      a.request.requestId.localeCompare(b.request.requestId)
  );
  const holdoutFraction = opts.holdoutFraction ?? 0.4;
  const holdoutCount =
    sorted.length === 0 ? 0 : Math.max(1, Math.ceil(sorted.length * holdoutFraction));
  const train = sorted.slice(0, sorted.length - holdoutCount);
  const holdout = sorted.slice(sorted.length - holdoutCount);
  const holdoutIds = holdout.map((e) => e.request.requestId);
  const holdoutHash = createHash('sha256').update([...holdoutIds].sort().join('\n')).digest('hex');

  // Recorded baseline (the actual policy that produced the episodes, legacy today).
  const baselineOutcomes = holdout.map((e) => recordedVerifiedOutcome(e));
  const baselineVerified = baselineOutcomes.filter((o): o is boolean => o !== null);

  const policyNames: Array<'structured_memory' | 'hybrid_memory'> = [
    'structured_memory',
    'hybrid_memory',
  ];
  const policies: ObservedPolicyMetrics[] = [];

  for (const policy of policyNames) {
    let observed = 0;
    let unobserved = 0;
    let backoff = 0;
    let verifiedTasks = 0;
    let verifiedSuccesses = 0;
    const selectionCounts: Record<string, number> = {};

    for (const ep of holdout) {
      const recordedCandidate = recordedCandidateOf(ep);
      const recordedOutcome = recordedVerifiedOutcome(ep);
      const signature = ep.request.taskSignature;
      const eligible = ep.request.candidateSet;

      // Build challenger candidates from the recorded candidate set. We do not
      // know catalog costs here, so cost comes from recorded episodes only.
      const candidates: MemoryChallengerCandidate[] = eligible.map((id) => {
        const parsed = parseCandidateIdentity(id);
        return {
          candidateId: id,
          provider: parsed?.provider ?? 'unknown',
          model: parsed?.model ?? id,
          modelVersion: parsed?.modelVersion ?? 'unknown',
          available: true,
          supportsTools: true,
          supportsMultimodal: signature.modality !== 'text',
          supportsStreaming: true,
        };
      });

      const decision = selectWithMemoryChallenger({
        taskSignature: signature,
        candidates,
        episodes: train,
        constraints: {
          ...(opts.constraints ?? {}),
          ...(policy === 'structured_memory' ? STRUCTURED_ONLY_THRESHOLDS : {}),
        },
        nowMs: opts.nowMs ?? NOW_MS,
      });

      const chosen = decision.selectedCandidate;
      let inheritedOutcome: boolean | null;
      if (chosen == null) {
        // Backoff to legacy: the recorded outcome IS the outcome.
        backoff++;
        inheritedOutcome = recordedOutcome;
        observed++;
      } else if (chosen === recordedCandidate) {
        inheritedOutcome = recordedOutcome;
        observed++;
        selectionCounts[chosen] = (selectionCounts[chosen] ?? 0) + 1;
      } else {
        // Different candidate was never tried on this task: outcome unknown.
        unobserved++;
        inheritedOutcome = null;
        selectionCounts[chosen] = (selectionCounts[chosen] ?? 0) + 1;
      }

      if (inheritedOutcome !== null) {
        verifiedTasks++;
        if (inheritedOutcome) verifiedSuccesses++;
      }
    }

    policies.push({
      policy,
      tasks: holdout.length,
      observedSelections: observed,
      unobservedSelections: unobserved,
      backoffCount: backoff,
      verifiedTasks,
      verifiedSuccesses,
      verifiedSuccessRate: verifiedTasks > 0 ? verifiedSuccesses / verifiedTasks : null,
      observedCoverage: holdout.length > 0 ? observed / holdout.length : 0,
      selectionCounts,
    });
  }

  const byPolicy = {
    structured_memory: policies.find((p) => p.policy === 'structured_memory')!,
    hybrid_memory: policies.find((p) => p.policy === 'hybrid_memory')!,
  };

  return {
    schemaVersion: OBSERVED_MEMORY_EVAL_SCHEMA_VERSION,
    source: 'durable_episodes',
    counterfactualAvailable: false,
    totalEpisodes: sorted.length,
    trainEpisodes: train.length,
    holdoutEpisodes: holdout.length,
    holdoutIds,
    holdoutHash,
    recordedBaseline: {
      tasks: holdout.length,
      verifiedTasks: baselineVerified.length,
      verifiedSuccesses: baselineVerified.filter(Boolean).length,
      verifiedSuccessRate:
        baselineVerified.length > 0
          ? baselineVerified.filter(Boolean).length / baselineVerified.length
          : null,
    },
    policies,
    byPolicy,
    notes: [
      'Real episodes only contain outcomes for the candidate that was actually selected.',
      'Unobserved counterfactual selections are reported separately and never counted as failures.',
      'This cannot establish counterfactual model quality; use all-candidate offline evaluation or a controlled canary with propensity logging.',
    ],
  };
}

/** Human-readable summary of a real-memory observed evaluation. */
export function formatObservedMemoryReport(evalResult: ObservedMemoryEvaluation): string {
  const lines: string[] = [];
  lines.push(`A3M V4 observed-memory evaluation (${evalResult.schemaVersion})`);
  lines.push(
    `Episodes: ${evalResult.totalEpisodes} (train ${evalResult.trainEpisodes}, holdout ${evalResult.holdoutEpisodes}, hash ${evalResult.holdoutHash.slice(0, 16)}…)`
  );
  lines.push('counterfactualAvailable: false (selection bias is reported, not hidden)');
  lines.push(
    `recorded baseline: verifiedSuccessRate=${fmtNullable(evalResult.recordedBaseline.verifiedSuccessRate)} (${evalResult.recordedBaseline.verifiedSuccesses}/${evalResult.recordedBaseline.verifiedTasks})`
  );
  lines.push('');
  lines.push('policy              coverage  observed  unobserved  backoff  verifiedSuccessRate');
  for (const p of evalResult.policies) {
    lines.push(
      `${p.policy.padEnd(19)} ${fmtNullable(p.observedCoverage)}    ${p.observedSelections}         ${p.unobservedSelections}           ${p.backoffCount}       ${fmtNullable(p.verifiedSuccessRate)}`
    );
  }
  lines.push('');
  for (const n of evalResult.notes) lines.push(`- ${n}`);
  return lines.join('\n');
}

function fmtNullable(n: number | null): string {
  return n == null ? 'n/a' : n.toFixed(4);
}
