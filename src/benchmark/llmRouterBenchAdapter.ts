/**
 * LLMRouterBench offline outcome-table adapter (PWE / docs/BENCHMARK_STRATEGY_V1.md §2).
 *
 * Consumes the privacy-safe outcome table produced by
 * scripts/llmrouterbench_outcome_table.mjs:
 * - outcome rows: dataset, split, model, taskIndex, score, costUsd,
 *   promptTokens, completionTokens, hasPrediction (never prompt/prediction text);
 * - task rows: dataset, split, taskIndex, derived TaskSignature.
 *
 * Provides:
 * 1. slice selection with identical candidate coverage across all tasks
 *    (models missing any task are dropped and reported, never imputed);
 * 2. dataset-specific score -> verification conversion: binary score 1 = success,
 *    0 = failure; partial scores (0 < score < 1) and missing scores stay
 *    `unverified` (never silently rounded to success/failure);
 * 3. a measured slice summary (average accuracy, random-expected accuracy,
 *    best-single-model baseline, oracle gap, cost and cost per successful task,
 *    model-pool coverage);
 * 4. a BenchmarkRun envelope built on the shared contracts;
 * 5. a `runModelTournament` bridge reusing src/benchmark/modelTournament.ts.
 *
 * The adapter never sees prompts, so it can never train on them; task signatures
 * are sourced from the extractor's derived features.
 */

import {
  canonicalJson,
  createBenchmarkSourceManifest,
  createCandidatePoolManifest,
  validateBenchmarkRun,
  type BenchmarkRun,
  type BenchmarkSourceManifest,
  type CandidatePoolManifest,
  type TaskOutcome,
  type TaskOutcomeStatus,
} from './benchmarkContracts';
import {
  runModelTournament,
  type ModelTournamentResult,
  type TournamentCandidate,
  type TournamentExecutor,
  type TournamentGates,
  type TournamentTask,
} from './modelTournament';
import type { TaskSignature } from '../learning/taskSignature';
import type { AttemptVerification } from '../learning/episodeStore';
import type { ChallengerConstraints } from '../learning/memoryChallenger';
import { candidateIdentity } from '../identity/candidateIdentity';
import { createHash } from 'node:crypto';

export const LLMROUTERBENCH_BENCHMARK_ID = 'llmrouterbench';
export const LLMROUTERBENCH_ADAPTER_VERSION = 'llmrouterbench-outcome-adapter-v1';
export const LLMROUTERBENCH_SOURCE_URL = 'https://github.com/ynulihao/LLMRouterBench';
export const LLMROUTERBENCH_REPOSITORY_LICENSE = 'MIT';
export const LLMROUTERBENCH_DATASET_LICENSE = 'per-dataset terms (see upstream dataset cards)';
export const LLMROUTERBENCH_VERIFIER_ID = 'llmrouterbench-official-scorer';
export const LLMROUTERBENCH_VERIFIER_VERSION = 'bench-release';

export interface LlmRouterBenchOutcomeRow {
  schemaVersion?: string;
  dataset: string;
  split: string;
  model: string;
  taskIndex: number;
  score: number | null;
  costUsd: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  hasPrediction?: boolean;
  /**
   * When this model's run was recorded (ISO-8601), derived from the benchmark
   * result filename. Used to derive the historical-model baseline; carries no
   * prompt or prediction content.
   */
  runTimestamp?: string | null;
}

export interface LlmRouterBenchTaskRow {
  schemaVersion?: string;
  dataset: string;
  split: string;
  taskIndex: number;
  taskSignature: TaskSignature;
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/**
 * Sanitise a model name into a safe id fragment.
 *
 * Implemented with explicit character scanning (no regular expressions) so that
 * pathological inputs — e.g. long runs of underscores — cannot trigger
 * super-linear matching. Behaviour is equivalent to:
 *   trim() -> replace(/[^A-Za-z0-9_.:-]+/g, '_') -> strip leading/trailing '_'
 */
export function sanitizeLlmRouterBenchModelName(model: string): string {
  const raw = String(model ?? '').trim();
  let out = '';
  let pendingSeparator = false;
  for (const ch of raw) {
    const isSafe =
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= 'a' && ch <= 'z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '_' ||
      ch === '.' ||
      ch === ':' ||
      ch === '-';
    if (isSafe) {
      if (pendingSeparator) {
        out += '_';
        pendingSeparator = false;
      }
      out += ch;
    } else {
      pendingSeparator = true;
    }
  }
  if (pendingSeparator) out += '_';

  let start = 0;
  let end = out.length;
  while (start < end && out.charCodeAt(start) === 0x5f) start++;
  while (end > start && out.charCodeAt(end - 1) === 0x5f) end--;
  return out.slice(start, end);
}

/**
 * Combine several slices into one heterogeneous pool.
 *
 * Tasks are re-indexed so that task indices from different slices cannot
 * collide, and the dataset/split labels are rewritten to the combined labels.
 * Task signatures (and therefore fingerprints) are preserved, so evidence
 * retrieval can still tell the source slices apart.
 */
export function combineLlmRouterBenchSlices(
  rows: LlmRouterBenchOutcomeRow[],
  tasks: LlmRouterBenchTaskRow[],
  slices: { dataset: string; split: string }[],
  labels: { dataset: string; split: string }
): { rows: LlmRouterBenchOutcomeRow[]; tasks: LlmRouterBenchTaskRow[] } {
  const combinedRows: LlmRouterBenchOutcomeRow[] = [];
  const combinedTasks: LlmRouterBenchTaskRow[] = [];
  // Original task index -> combined task index, per source slice.
  const remap = new Map<string, number>();
  const taskIndexByKey = new Map<string, number>();
  let nextIndex = 0;
  for (const slice of slices) {
    const key = `${slice.dataset}:${slice.split}`;
    for (const task of tasks) {
      if (`${task.dataset}:${task.split}` !== key) continue;
      const taskKey = `${key}:${task.taskIndex}`;
      let combinedIndex = taskIndexByKey.get(taskKey);
      if (combinedIndex === undefined) {
        combinedIndex = nextIndex++;
        taskIndexByKey.set(taskKey, combinedIndex);
        remap.set(taskKey, combinedIndex);
      }
      combinedTasks.push({
        ...task,
        dataset: labels.dataset,
        split: labels.split,
        taskIndex: combinedIndex,
      } as LlmRouterBenchTaskRow);
    }
    for (const row of rows) {
      if (`${row.dataset}:${row.split}` !== key) continue;
      const taskKey = `${key}:${row.taskIndex}`;
      const combinedIndex = taskIndexByKey.get(taskKey);
      if (combinedIndex === undefined) continue;
      combinedRows.push({
        ...row,
        dataset: labels.dataset,
        split: labels.split,
        taskIndex: combinedIndex,
      });
    }
  }
  return { rows: combinedRows, tasks: combinedTasks };
}

/** Canonical candidate id for an LLMRouterBench model name. */
export function candidateIdForLlmRouterBenchModel(model: string): string {
  const cleaned = sanitizeLlmRouterBenchModelName(model);
  return candidateIdentity('llmrouterbench', cleaned || 'unknown', 'unknown');
}

// ============================================================
// SLICE SELECTION (identical candidate coverage)
// ============================================================

export interface LlmRouterBenchSliceSelection {
  dataset: string;
  split: string;
  taskIndices: number[];
  /** Models that have a row for every task index in the slice. */
  completeModels: string[];
  /** Models dropped for missing tasks (never imputed). */
  droppedModels: Array<{ model: string; missingTasks: number; missingTaskIndices: number[] }>;
}

export function selectLlmRouterBenchSlice(
  rows: LlmRouterBenchOutcomeRow[],
  opts: { dataset: string; split: string; models?: string[] }
): LlmRouterBenchSliceSelection {
  const inSlice = (rows || []).filter((r) => r.dataset === opts.dataset && r.split === opts.split);
  const taskSet = new Set<number>();
  const byModel = new Map<string, Set<number>>();
  for (const r of inSlice) {
    if (typeof r.taskIndex !== 'number' || !Number.isFinite(r.taskIndex)) continue;
    const idx = Math.trunc(r.taskIndex);
    taskSet.add(idx);
    if (!byModel.has(r.model)) byModel.set(r.model, new Set());
    byModel.get(r.model)!.add(idx);
  }
  const taskIndices = [...taskSet].sort((a, b) => a - b);
  const requestedModels =
    opts.models && opts.models.length > 0
      ? [...new Set(opts.models)].sort()
      : [...byModel.keys()].sort();

  const completeModels: string[] = [];
  const droppedModels: Array<{ model: string; missingTasks: number; missingTaskIndices: number[] }> = [];
  for (const model of requestedModels) {
    const seen = byModel.get(model);
    if (!seen) {
      droppedModels.push({ model, missingTasks: taskIndices.length, missingTaskIndices: [...taskIndices] });
      continue;
    }
    const missing = taskIndices.filter((i) => !seen.has(i));
    if (missing.length === 0) completeModels.push(model);
    else droppedModels.push({ model, missingTasks: missing.length, missingTaskIndices: missing });
  }

  return {
    dataset: opts.dataset,
    split: opts.split,
    taskIndices,
    completeModels,
    droppedModels,
  };
}

// ============================================================
// SCORE -> VERIFICATION
// ============================================================

/**
 * Convert an LLMRouterBench score into A3M verification evidence.
 *
 * Supported binary semantics: score === 1 -> verified success; score === 0 ->
 * verified failure. Partial scores (0 < score < 1) and missing scores return
 * `unverified` (the raw partial score is kept in verifierScore but the task is
 * NOT counted as success or failure). Returns null for a missing score.
 */
export function scoreToVerification(
  score: number | null,
  ctx: { dataset: string; split: string; taskIndex: number }
): AttemptVerification | null {
  if (score === null || score === undefined || !Number.isFinite(score)) return null;
  let outcome: 'success' | 'failure' | 'unverified';
  if (score === 1) outcome = 'success';
  else if (score === 0) outcome = 'failure';
  else outcome = 'unverified';
  return {
    outcome,
    verifierId: LLMROUTERBENCH_VERIFIER_ID,
    verifierVersion: LLMROUTERBENCH_VERIFIER_VERSION,
    verifierKind: 'exact',
    verifierScore: Math.min(1, Math.max(0, score)),
    verifierReliability: 1,
    evidenceStatus: 'independently_verified',
    evidenceProvenance: `llmrouterbench://bench-release/${ctx.dataset}/${ctx.split}`,
    evidenceReferences: [`task:${ctx.taskIndex}`],
  };
}

/**
 * Historical-model baseline derived from run timestamps.
 *
 * LLMRouterBench records each model's run with a timestamp, so the table has a
 * real temporal dimension even though it is offline. For every task this picks
 * the model that had **already solved the task in an earlier run** than the
 * slice's evaluation moment (the latest recorded run).
 *
 * This is a time-ordered reference, not a production history baseline: it
 * answers "who solved this task first, historically", and it is deliberately
 * not the oracle (which picks the best model per task regardless of time).
 * Tasks first solved by the evaluation run itself have no historical solver
 * and are left unmapped.
 */
export interface LlmRouterBenchHistoricalBaseline {
  /** taskId -> candidateId of the earliest verified solver before the cutoff. */
  candidateIdByTaskId: Map<string, string>;
  /** Evaluation moment: the latest run timestamp in the slice (ISO-8601). */
  cutoffIso: string | null;
  /** Tasks that had no verified solver before the cutoff. */
  unmappedTaskIds: string[];
  /** Models that contributed at least one historical solver. */
  contributingModels: string[];
}

export function buildLlmRouterBenchHistoricalBaseline(
  rows: LlmRouterBenchOutcomeRow[],
  options: {
    dataset: string;
    split: string;
    /** Restrict to these models (the tournament candidate pool). */
    models?: string[];
  }
): LlmRouterBenchHistoricalBaseline {
  const modelFilter = options.models ? new Set(options.models) : null;
  const scoped = rows.filter(
    (r) =>
      r.dataset === options.dataset &&
      r.split === options.split &&
      (!modelFilter || modelFilter.has(r.model))
  );

  let cutoffMs = Number.NEGATIVE_INFINITY;
  for (const r of scoped) {
    const ms = r.runTimestamp ? Date.parse(r.runTimestamp) : Number.NaN;
    if (Number.isFinite(ms) && ms > cutoffMs) cutoffMs = ms;
  }
  const cutoffIso = Number.isFinite(cutoffMs) ? new Date(cutoffMs).toISOString() : null;

  // Earliest verified solver per task, considering only runs before the cutoff.
  const best: Map<string, { candidateId: string; model: string; tsMs: number }> = new Map();
  for (const r of scoped) {
    const verification = scoreToVerification(r.score, {
      dataset: options.dataset,
      split: options.split,
      taskIndex: r.taskIndex,
    });
    if (!verification || verification.outcome !== 'success') continue;
    const tsMs = r.runTimestamp ? Date.parse(r.runTimestamp) : Number.NaN;
    // Runs without a timestamp cannot be ordered historically, so they are not
    // eligible as historical solvers.
    if (!Number.isFinite(tsMs)) continue;
    if (cutoffIso && tsMs >= Date.parse(cutoffIso)) continue;
    const taskId = `${r.dataset}:${r.split}:${r.taskIndex}`;
    const candidateId = candidateIdForLlmRouterBenchModel(r.model);
    const current = best.get(taskId);
    if (
      !current ||
      tsMs < current.tsMs ||
      (tsMs === current.tsMs && candidateId < current.candidateId)
    ) {
      best.set(taskId, { candidateId, model: r.model, tsMs });
    }
  }

  const candidateIdByTaskId = new Map<string, string>();
  for (const [taskId, entry] of best) candidateIdByTaskId.set(taskId, entry.candidateId);

  const unmappedTaskIds: string[] = [];
  const taskIds = new Set<string>();
  for (const r of scoped) taskIds.add(`${r.dataset}:${r.split}:${r.taskIndex}`);
  for (const taskId of [...taskIds].sort()) {
    if (!candidateIdByTaskId.has(taskId)) unmappedTaskIds.push(taskId);
  }

  const contributingModels = [
    ...new Set([...best.values()].map((entry) => entry.model)),
  ].sort();

  return { candidateIdByTaskId, cutoffIso, unmappedTaskIds, contributingModels };
}

/** Convert an outcome row into the shared TaskOutcome schema. */
export function outcomeRowToTaskOutcome(
  row: LlmRouterBenchOutcomeRow,
  timestamp: string
): TaskOutcome {
  const candidateId = candidateIdForLlmRouterBenchModel(row.model);
  let outcome: TaskOutcomeStatus;
  if (row.score === null || row.score === undefined) outcome = 'unverified';
  else if (row.score === 1) outcome = 'verified_success';
  else if (row.score === 0) outcome = 'verified_failure';
  else outcome = 'unverified';
  return {
    schemaVersion: 'task-outcome-v1',
    benchmarkId: LLMROUTERBENCH_BENCHMARK_ID,
    taskId: `${row.dataset}:${row.split}:${row.taskIndex}`,
    candidateId,
    repeat: 0,
    outcome,
    verifier: {
      id: LLMROUTERBENCH_VERIFIER_ID,
      version: LLMROUTERBENCH_VERIFIER_VERSION,
      kind: 'exact',
      ...(row.score != null ? { score: Math.min(1, Math.max(0, row.score)) } : {}),
      reliability: 1,
      evidenceStatus: 'independently_verified',
      evidenceProvenance: `llmrouterbench://bench-release/${row.dataset}/${row.split}`,
      evidenceReferences: [`task:${row.taskIndex}`],
    },
    ...(row.costUsd != null ? { costUsd: row.costUsd } : {}),
    timestamp,
  };
}

// ============================================================
// SLICE SUMMARY
// ============================================================

export interface LlmRouterBenchModelSummary {
  model: string;
  candidateId: string;
  trials: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  partial: number;
  unverified: number;
  accuracy: number | null;
  meanScore: number | null;
  costTotalUsd: number;
  costPerVerifiedSuccessUsd: number | null;
}

export interface LlmRouterBenchSliceSummary {
  schemaVersion: 'llmrouterbench-slice-summary-v1';
  dataset: string;
  split: string;
  taskCount: number;
  completeModels: string[];
  droppedModels: LlmRouterBenchSliceSelection['droppedModels'];
  coverage: {
    tasks: number;
    completeModels: number;
    droppedModels: number;
    outcomeRows: number;
  };
  scoreTypes: { zero: number; one: number; partial: number; other: number; missing: number };
  perModel: LlmRouterBenchModelSummary[];
  baselines: {
    /** Expected accuracy of uniform random selection among complete models. */
    randomExpectedAccuracy: number | null;
    bestSingleModel: LlmRouterBenchModelSummary | null;
    /** Mean over tasks of 'at least one complete model scored 1'. */
    oracleAccuracy: number | null;
    oracleGap: number | null;
  };
  scoreSemantics: string;
}

export function summarizeLlmRouterBenchSlice(
  rows: LlmRouterBenchOutcomeRow[],
  opts: { dataset: string; split: string; models?: string[] }
): LlmRouterBenchSliceSummary {
  const selection = selectLlmRouterBenchSlice(rows, opts);
  const inSlice = (rows || []).filter((r) => r.dataset === opts.dataset && r.split === opts.split);
  const rowByModelTask = new Map<string, LlmRouterBenchOutcomeRow>();
  for (const r of inSlice) rowByModelTask.set(`${r.model}|${r.taskIndex}`, r);

  const scoreTypes = { zero: 0, one: 0, partial: 0, other: 0, missing: 0 };
  for (const model of selection.completeModels) {
    for (const idx of selection.taskIndices) {
      const r = rowByModelTask.get(`${model}|${idx}`);
      const score = r?.score ?? null;
      if (score === null) scoreTypes.missing++;
      else if (score === 0) scoreTypes.zero++;
      else if (score === 1) scoreTypes.one++;
      else if (score > 0 && score < 1) scoreTypes.partial++;
      else scoreTypes.other++;
    }
  }

  const perModel: LlmRouterBenchModelSummary[] = selection.completeModels.map((model) => {
    let successes = 0;
    let failures = 0;
    let partial = 0;
    let unverified = 0;
    let scoreSum = 0;
    let scoreN = 0;
    let cost = 0;
    for (const idx of selection.taskIndices) {
      const r = rowByModelTask.get(`${model}|${idx}`);
      const score = r?.score ?? null;
      if (typeof r?.costUsd === 'number' && Number.isFinite(r.costUsd)) cost += r.costUsd;
      if (score === null) {
        unverified++;
      } else {
        scoreSum += score;
        scoreN++;
        if (score === 1) successes++;
        else if (score === 0) failures++;
        else partial++;
      }
    }
    const denom = successes + failures;
    return {
      model,
      candidateId: candidateIdForLlmRouterBenchModel(model),
      trials: selection.taskIndices.length,
      verifiedSuccesses: successes,
      verifiedFailures: failures,
      partial,
      unverified,
      accuracy: denom > 0 ? successes / denom : null,
      meanScore: scoreN > 0 ? scoreSum / scoreN : null,
      costTotalUsd: cost,
      costPerVerifiedSuccessUsd: successes > 0 ? cost / successes : null,
    };
  });

  // Random-expected accuracy: mean over tasks of mean binary outcome across
  // complete models that have a verified outcome on that task.
  const taskMeans: number[] = [];
  for (const idx of selection.taskIndices) {
    const outs: number[] = [];
    for (const model of selection.completeModels) {
      const score = rowByModelTask.get(`${model}|${idx}`)?.score ?? null;
      if (score === 1) outs.push(1);
      else if (score === 0) outs.push(0);
    }
    if (outs.length > 0) taskMeans.push(outs.reduce((a, b) => a + b, 0) / outs.length);
  }
  const randomExpectedAccuracy =
    taskMeans.length > 0 ? taskMeans.reduce((a, b) => a + b, 0) / taskMeans.length : null;

  // Oracle: per task, 1 if any complete model scored 1, else 0 if any scored 0.
  const oracleRows: number[] = [];
  for (const idx of selection.taskIndices) {
    let anySuccess = false;
    let anyVerified = false;
    for (const model of selection.completeModels) {
      const score = rowByModelTask.get(`${model}|${idx}`)?.score ?? null;
      if (score === 1) {
        anySuccess = true;
        anyVerified = true;
      } else if (score === 0) anyVerified = true;
    }
    if (anyVerified) oracleRows.push(anySuccess ? 1 : 0);
  }
  const oracleAccuracy =
    oracleRows.length > 0 ? oracleRows.reduce((a, b) => a + b, 0) / oracleRows.length : null;

  let bestSingleModel: LlmRouterBenchModelSummary | null = null;
  for (const m of perModel) {
    if (m.accuracy === null) continue;
    if (
      !bestSingleModel ||
      m.accuracy > (bestSingleModel.accuracy ?? -1) ||
      (m.accuracy === bestSingleModel.accuracy &&
        (m.costPerVerifiedSuccessUsd ?? Number.POSITIVE_INFINITY) <
          (bestSingleModel.costPerVerifiedSuccessUsd ?? Number.POSITIVE_INFINITY)) ||
      (m.accuracy === bestSingleModel.accuracy &&
        m.costPerVerifiedSuccessUsd === bestSingleModel.costPerVerifiedSuccessUsd &&
        m.model < bestSingleModel.model)
    ) {
      bestSingleModel = m;
    }
  }
  const oracleGap =
    oracleAccuracy != null && bestSingleModel?.accuracy != null
      ? oracleAccuracy - bestSingleModel.accuracy
      : null;

  return {
    schemaVersion: 'llmrouterbench-slice-summary-v1',
    dataset: selection.dataset,
    split: selection.split,
    taskCount: selection.taskIndices.length,
    completeModels: selection.completeModels,
    droppedModels: selection.droppedModels,
    coverage: {
      tasks: selection.taskIndices.length,
      completeModels: selection.completeModels.length,
      droppedModels: selection.droppedModels.length,
      outcomeRows: inSlice.length,
    },
    scoreTypes,
    perModel,
    baselines: {
      randomExpectedAccuracy,
      bestSingleModel,
      oracleAccuracy,
      oracleGap,
    },
    scoreSemantics:
      'score === 1 -> verified_success; score === 0 -> verified_failure; 0 < score < 1 and missing scores -> unverified (never rounded)',
  };
}

// ============================================================
// REPRODUCIBILITY ENVELOPE
// ============================================================

export interface BuildLlmRouterBenchEnvelopeInput {
  rows: LlmRouterBenchOutcomeRow[];
  tasks?: LlmRouterBenchTaskRow[];
  dataset: string;
  split: string;
  models?: string[];
  a3mCommit: string;
  runId: string;
  createdAt: string;
  seed?: number;
  repeats?: number;
  sourceCommit?: string;
  release?: string;
  benchmarkName?: string;
  sourceUrl?: string;
  notes?: string;
}

export interface LlmRouterBenchEnvelope {
  source: BenchmarkSourceManifest;
  candidatePool: CandidatePoolManifest;
  run: BenchmarkRun;
  selection: LlmRouterBenchSliceSelection;
  datasetHash: string;
}

export function buildLlmRouterBenchEnvelope(
  input: BuildLlmRouterBenchEnvelopeInput
): LlmRouterBenchEnvelope {
  for (const [field, value] of Object.entries({
    a3mCommit: input.a3mCommit,
    runId: input.runId,
    createdAt: input.createdAt,
    dataset: input.dataset,
    split: input.split,
  })) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`LLMRouterBench envelope: ${field} must be a non-empty string`);
    }
  }

  const selection = selectLlmRouterBenchSlice(input.rows, {
    dataset: input.dataset,
    split: input.split,
    models: input.models,
  });
  if (selection.taskIndices.length === 0) {
    throw new Error('LLMRouterBench envelope: slice has no tasks');
  }
  if (selection.completeModels.length === 0) {
    throw new Error('LLMRouterBench envelope: slice has no model with complete coverage');
  }

  const selectedRows = (input.rows || [])
    .filter((r) => r.dataset === input.dataset && r.split === input.split)
    .filter((r) => selection.completeModels.includes(r.model))
    .sort((a, b) => a.model.localeCompare(b.model) || a.taskIndex - b.taskIndex)
    .map((r) => ({
      model: r.model,
      taskIndex: r.taskIndex,
      score: r.score,
      costUsd: r.costUsd,
      promptTokens: r.promptTokens ?? null,
      completionTokens: r.completionTokens ?? null,
    }));
  const datasetHash = sha256(canonicalJson(selectedRows));
  const release = input.release ?? 'bench-release';

  const source = createBenchmarkSourceManifest({
    benchmarkId: LLMROUTERBENCH_BENCHMARK_ID,
    benchmarkName: input.benchmarkName ?? 'LLMRouterBench',
    release,
    sourceUrl: input.sourceUrl ?? LLMROUTERBENCH_SOURCE_URL,
    sourceCommit: input.sourceCommit,
    split: `${input.dataset}/${input.split}`,
    datasetHash,
    repositoryLicense: LLMROUTERBENCH_REPOSITORY_LICENSE,
    datasetLicense: LLMROUTERBENCH_DATASET_LICENSE,
    retrievedAt: input.createdAt,
    evaluationOnly: true,
    notes:
      'External benchmark: evaluation-only; do not use LLMRouterBench rows to train, fit or calibrate A3M routing. ' +
      'Score semantics: 1 = verified success, 0 = verified failure, partial/missing = unverified. ' +
      'The LLMRouterBench repository is MIT; individual datasets retain their own upstream terms.',
  });

  const poolId = `llmrouterbench:${sha256(
    `${input.dataset}|${input.split}|${selection.completeModels.join(',')}`
  ).slice(0, 16)}`;
  const pool = createCandidatePoolManifest({
    poolId,
    createdAt: input.createdAt,
    candidates: selection.completeModels.map((model) => ({
      candidateId: candidateIdForLlmRouterBenchModel(model),
      provider: 'llmrouterbench',
      model,
      modelVersion: 'unknown',
      available: true,
      // LLMRouterBench records per-response cost in USD; it does not publish
      // per-token prices in this release, so no price is invented here.
      price: null,
    })),
  });

  const run: BenchmarkRun = {
    schemaVersion: 'benchmark-run-v1',
    runId: input.runId,
    createdAt: input.createdAt,
    a3mCommit: input.a3mCommit,
    routerPolicyVersion: 'offline-outcome-evaluation',
    adapterVersion: LLMROUTERBENCH_ADAPTER_VERSION,
    benchmarkSource: source,
    candidatePool: pool,
    priceManifest: null,
    seed: input.seed ?? 0,
    repeats: input.repeats ?? 1,
    systemPromptHash: null,
    taskHarness: `LLMRouterBench/${release}`,
    toolDefinitions: [],
    contextLimits: null,
    runtime: { nodeVersion: process.version, platform: `${process.platform}-${process.arch}` },
    verifier: {
      id: LLMROUTERBENCH_VERIFIER_ID,
      version: LLMROUTERBENCH_VERIFIER_VERSION,
      kind: 'exact',
    },
    status: 'planned',
    notes: input.notes,
  };
  const errors = validateBenchmarkRun(run);
  if (errors.length > 0) throw new Error(`Invalid LLMRouterBench BenchmarkRun: ${errors.join(', ')}`);

  return { source, candidatePool: pool, run, selection, datasetHash };
}

// ============================================================
// TOURNAMENT BRIDGE (reuses src/benchmark/modelTournament.ts)
// ============================================================

export interface RunLlmRouterBenchTournamentInput {
  rows: LlmRouterBenchOutcomeRow[];
  tasks: LlmRouterBenchTaskRow[];
  dataset: string;
  split: string;
  /**
   * Additional slices to combine with the primary slice into one heterogeneous
   * pool. A single slice of one dataset is homogeneous: every task shares a
   * structural key, so evidence retrieval cannot discriminate between tasks and
   * a task-conditioned router has nothing to condition on. Combining slices
   * restores the heterogeneity that production traffic has.
   */
  combineSlices?: { dataset: string; split: string }[];
  models?: string[];
  a3mCommit?: string;
  runId?: string;
  createdAt?: string;
  repeats?: number;
  seed?: number;
  constraints?: ChallengerConstraints;
  holdoutFraction?: number;
  splitSeed?: number;
  gates?: TournamentGates;
  nowMs?: number;
  legacySelector?: (task: TournamentTask) => string | null;
  /** Include training episodes in the tournament result (diagnostics). */
  includeTrainingEpisodes?: boolean;
}

export interface LlmRouterBenchTournamentResult {
  summary: LlmRouterBenchSliceSummary;
  tournament: ModelTournamentResult;
  /** Time-ordered historical-model baseline used by the gate. */
  historicalBaseline: {
    cutoffIso: string | null;
    mappedTasks: number;
    unmappedTasks: number;
    contributingModels: string[];
  };
}

/**
 * Run the all-candidate tournament over an LLMRouterBench slice.
 *
 * Every complete-coverage model is evaluated on every task, so the
 * performance-cost comparison is valid across the whole candidate pool.
 */
export async function runLlmRouterBenchTournament(
  input: RunLlmRouterBenchTournamentInput
): Promise<LlmRouterBenchTournamentResult> {
  // Optional heterogeneous pool: several slices combined into one.
  const combined =
    input.combineSlices && input.combineSlices.length > 0
      ? combineLlmRouterBenchSlices(input.rows, input.tasks || [], [
          { dataset: input.dataset, split: input.split },
          ...input.combineSlices,
        ], { dataset: input.dataset, split: input.split })
      : null;
  const effectiveRows = combined ? combined.rows : input.rows;
  const effectiveTasks = combined ? combined.tasks : input.tasks || [];

  const summary = summarizeLlmRouterBenchSlice(effectiveRows, {
    dataset: input.dataset,
    split: input.split,
    models: input.models,
  });
  const selection = selectLlmRouterBenchSlice(effectiveRows, {
    dataset: input.dataset,
    split: input.split,
    models: input.models,
  });

  const taskRowMap = new Map<string, LlmRouterBenchTaskRow>();
  for (const t of effectiveTasks) {
    if (t.dataset === input.dataset && t.split === input.split) {
      taskRowMap.set(`${t.taskIndex}`, t);
    }
  }
  const rowMap = new Map<string, LlmRouterBenchOutcomeRow>();
  for (const r of effectiveRows) {
    if (r.dataset === input.dataset && r.split === input.split) {
      rowMap.set(`${r.model}|${r.taskIndex}`, r);
    }
  }

  const timestamp = input.createdAt ?? new Date(input.nowMs ?? Date.now()).toISOString();
  const historicalBaseline = buildLlmRouterBenchHistoricalBaseline(effectiveRows, {
    dataset: input.dataset,
    split: input.split,
    models: selection.completeModels,
  });
  const tournamentTasks: TournamentTask[] = [];
  for (const idx of selection.taskIndices) {
    const taskRow = taskRowMap.get(`${idx}`);
    if (!taskRow) {
      throw new Error(
        `LLMRouterBench tournament: missing task signature for ${input.dataset}/${input.split} task ${idx}`
      );
    }
    tournamentTasks.push({
      taskId: `${input.dataset}:${input.split}:${idx}`,
      workflowId: `${input.dataset}:${input.split}`,
      repoCommit: null,
      taskSignature: taskRow.taskSignature,
      acceptanceKinds: [],
      historicalCandidateId:
        historicalBaseline.candidateIdByTaskId.get(`${input.dataset}:${input.split}:${idx}`) ?? null,
      timestamp,
    });
  }

  const tournamentCandidates: TournamentCandidate[] = selection.completeModels.map((model) => ({
    candidateId: candidateIdForLlmRouterBenchModel(model),
    provider: 'llmrouterbench',
    model,
    modelVersion: 'unknown',
    available: true,
    supportsTools: true,
    supportsMultimodal: false,
    supportsStreaming: false,
  }));

  const modelByCandidateId = new Map(
    selection.completeModels.map((model) => [candidateIdForLlmRouterBenchModel(model), model])
  );

  const executor: TournamentExecutor = (task, candidate, repeat) => {
    const taskIndex = Number(task.taskId.split(':').pop());
    const model = modelByCandidateId.get(candidate.candidateId) ?? candidate.model;
    const row = rowMap.get(`${model}|${taskIndex}`);
    if (!row) {
      return {
        taskId: task.taskId,
        candidateId: candidate.candidateId,
        repeat,
        transportOutcome: 'unknown',
        failureClassification: 'missing_outcome',
      };
    }
    const verification = scoreToVerification(row.score, {
      dataset: input.dataset,
      split: input.split,
      taskIndex,
    });
    return {
      taskId: task.taskId,
      candidateId: candidate.candidateId,
      repeat,
      transportOutcome: 'success',
      responseUsability: row.hasPrediction === false ? 'empty' : 'usable',
      ...(verification ? { verification } : {}),
      ...(row.costUsd != null ? { actualCostUsd: row.costUsd } : {}),
    };
  };

  const tournament = await runModelTournament({
    tasks: tournamentTasks,
    candidates: tournamentCandidates,
    repeats: Math.max(1, input.repeats ?? 1),
    executor,
    holdoutFraction: input.holdoutFraction ?? 0.4,
    splitSeed: input.splitSeed ?? 13,
    constraints: input.constraints,
    nowMs: input.nowMs,
    nowIso: timestamp,
    legacySelector: input.legacySelector,
    gates: input.gates,
    includeTrainingEpisodes: input.includeTrainingEpisodes ?? false,
  });

  return {
    summary,
    tournament,
    historicalBaseline: {
      cutoffIso: historicalBaseline.cutoffIso,
      mappedTasks: historicalBaseline.candidateIdByTaskId.size,
      unmappedTasks: historicalBaseline.unmappedTaskIds.length,
      contributingModels: historicalBaseline.contributingModels,
    },
  };
}

/** Compact report formatter for a slice summary. */
export function formatLlmRouterBenchSummary(summary: LlmRouterBenchSliceSummary): string {
  const f = (n: number | null) => (n == null ? 'n/a' : n.toFixed(4));
  const lines: string[] = [];
  lines.push(`LLMRouterBench slice ${summary.dataset}/${summary.split}`);
  lines.push(
    `tasks=${summary.taskCount}, completeModels=${summary.coverage.completeModels}, droppedModels=${summary.coverage.droppedModels}, outcomeRows=${summary.coverage.outcomeRows}`
  );
  if (summary.droppedModels.length > 0) {
    lines.push(
      `dropped: ${summary.droppedModels.map((d) => `${d.model}(missing ${d.missingTasks})`).join(', ')}`
    );
  }
  lines.push(`scoreTypes: ${JSON.stringify(summary.scoreTypes)}`);
  lines.push(
    `baselines: randomExpectedAccuracy=${f(summary.baselines.randomExpectedAccuracy)}, bestSingle=${summary.baselines.bestSingleModel?.model ?? 'n/a'} accuracy=${f(summary.baselines.bestSingleModel?.accuracy ?? null)}, oracleAccuracy=${f(summary.baselines.oracleAccuracy)}, oracleGap=${f(summary.baselines.oracleGap)}`
  );
  lines.push('');
  lines.push('| Model | Accuracy | Mean score | Cost USD | Cost/success | Trials |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const m of summary.perModel) {
    lines.push(
      `| ${m.model} | ${f(m.accuracy)} | ${f(m.meanScore)} | ${m.costTotalUsd.toFixed(4)} | ${f(m.costPerVerifiedSuccessUsd)} | ${m.trials} |`
    );
  }
  return lines.join('\n');
}
