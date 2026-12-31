#!/usr/bin/env node
/**
 * Offline LLMRouterBench benchmark runner for A3M.
 *
 * Runs the existing LLMRouterBench adapter over every adequately covered slice
 * of the extracted privacy-safe outcome table and writes a JSON + Markdown
 * scorecard. No model inference is run.
 *
 * Slice selection: a slice is evaluated when it has at least
 * --min-complete-models models with complete task coverage and at least
 * --min-tasks tasks. Every skipped slice is listed with the reason.
 *
 * Honesty labels:
 *   - status: executed, mode: offline-outcome-table
 *   - officialScored: false (we are not the official LLMRouterBench evaluator)
 *   - The release tarball exposes only evaluation splits. The tournament's
 *     60/40 split therefore reuses evaluation outcomes for training; those
 *     numbers are labelled exploratory and are NOT an official benchmark score.
 *   - `baselines.bestSingleModel` (max accuracy over the whole slice) is a
 *     diagnostic reference only: it is selected using the test outcomes.
 *   - Oracle is a diagnostic upper bound only.
 *
 * Usage:
 *   node scripts/run_llmrouterbench_benchmark.mjs \
 *     --outcomes artifacts/benchmarks/llmrouterbench/outcomes.jsonl \
 *     --tasks artifacts/benchmarks/llmrouterbench/tasks.jsonl \
 *     --out artifacts/benchmarks/llmrouterbench-report.json \
 *     --md artifacts/benchmarks/llmrouterbench-report.md \
 *     --bootstrap-samples 10000
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  summarizeLlmRouterBenchSlice,
  runLlmRouterBenchTournament,
} from '../dist/benchmark/llmRouterBenchAdapter.js';

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const outcomesPath = argValue(
  '--outcomes',
  'artifacts/benchmarks/llmrouterbench/outcomes.jsonl'
);
const tasksPath = argValue('--tasks', 'artifacts/benchmarks/llmrouterbench/tasks.jsonl');
const outPath = argValue('--out', 'artifacts/benchmarks/llmrouterbench-report.json');
const mdPath = argValue('--md', 'artifacts/benchmarks/llmrouterbench-report.md');
const minCompleteModels = Number.parseInt(
  argValue('--min-complete-models', '20'),
  10
);
const minTasks = Number.parseInt(argValue('--min-tasks', '50'), 10);
const bootstrapSamples = Number.parseInt(argValue('--bootstrap-samples', '10000'), 10);
const splitSeed = Number.parseInt(argValue('--split-seed', '13'), 10);
const repeats = Number.parseInt(argValue('--repeats', '1'), 10);

if (!existsSync(outcomesPath) || !existsSync(tasksPath)) {
  console.error(`Missing outcomes/tasks file: ${outcomesPath} / ${tasksPath}`);
  process.exit(1);
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function readJsonl(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

const outcomesAll = readJsonl(outcomesPath);
const tasksAll = readJsonl(tasksPath);

// Group by dataset + split
const groups = new Map();
for (const r of outcomesAll) {
  const key = `${r.dataset}\u0000${r.split}`;
  if (!groups.has(key)) groups.set(key, { dataset: r.dataset, split: r.split, rows: [], tasks: [] });
  groups.get(key).rows.push(r);
}
for (const t of tasksAll) {
  const key = `${t.dataset}\u0000${t.split}`;
  if (!groups.has(key)) groups.set(key, { dataset: t.dataset, split: t.split, rows: [], tasks: [] });
  groups.get(key).tasks.push(t);
}

function effectiveNumberOfModels(selectionCounts) {
  const values = Object.values(selectionCounts);
  const total = values.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  let entropy = 0;
  for (const v of values) {
    const p = v / total;
    if (p > 0) entropy -= p * Math.log(p);
  }
  return Math.exp(entropy);
}

function concentration(selectionCounts) {
  const entries = Object.entries(selectionCounts).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((sum, [, v]) => sum + v, 0);
  const top = entries[0];
  return {
    distinctModels: entries.length,
    topModel: top ? top[0] : null,
    topModelShare: top && total > 0 ? top[1] / total : null,
    effectiveNumberOfModels: effectiveNumberOfModels(selectionCounts),
    selectionCounts: Object.fromEntries(entries),
  };
}

const slicesOut = [];
const skipped = [];
const errors = [];

for (const group of [...groups.values()].sort((a, b) =>
  a.dataset === b.dataset ? a.split.localeCompare(b.split) : a.dataset.localeCompare(b.dataset)
)) {
  const { dataset, split, rows, tasks } = group;
  const summary = summarizeLlmRouterBenchSlice(rows, { dataset, split });
  const completeModels = summary.coverage.completeModels;
  const taskCount = summary.taskCount;

  if (completeModels < minCompleteModels || taskCount < minTasks) {
    skipped.push({
      dataset,
      split,
      tasks: taskCount,
      completeModels,
      reason: `fewer than ${minCompleteModels} complete models or fewer than ${minTasks} tasks`,
    });
    continue;
  }

  try {
    const t0 = Date.now();
    const tournamentResult = await runLlmRouterBenchTournament({
      rows,
      tasks,
      dataset,
      split,
      repeats,
      splitSeed,
      bootstrapSamples,
    });
    const elapsedMs = Date.now() - t0;

    const policies = {};
    for (const [name, m] of Object.entries(tournamentResult.tournament.byPolicy)) {
      policies[name] = {
        available: m.available,
        trials: m.trials,
        observedTrials: m.observedTrials,
        unobservedTrials: m.unobservedTrials,
        verifiedSuccesses: m.verifiedSuccesses,
        verifiedFailures: m.verifiedFailures,
        verifiedSuccessRate: m.verifiedSuccessRate,
        totalCostUsd: m.totalCostUsd,
        costPerVerifiedSuccessUsd: m.costPerVerifiedSuccessUsd,
        backoffTrials: m.backoffTrials,
        fallbackRate: m.fallbackRate ?? null,
        uniqueSelectedTasks: m.uniqueSelectedTasks ?? null,
        selectionCoverage: m.selectionCoverage ?? null,
        selectedVerifiedSuccessRate: m.selectedVerifiedSuccessRate ?? null,
        selectedCostPerVerifiedSuccessUsd: m.selectedCostPerVerifiedSuccessUsd ?? null,
        comparisonVsGlobalBaseline: m.comparisonVsGlobalBaseline ?? null,
        comparisonVsHistoricalModel: m.comparisonVsHistoricalModel ?? null,
        comparisonVsRandomEligible: m.comparisonVsRandomEligible ?? null,
        comparisonVsCheapestEligible: m.comparisonVsCheapestEligible ?? null,
        comparisonVsLegacyFullWorkload: m.comparisonVsLegacyFullWorkload ?? null,
        selectionConcentration: concentration(m.selectionCounts || {}),
        selectedSelectionConcentration: concentration(m.selectedSelectionCounts || {}),
      };
    }

    // A3M's deployable candidate: the hybrid memory policy with fallback (total impact).
    const a3m = policies.hybrid_memory || null;
    const a3mFull = policies.memory_plus_fallback || a3m;
    const randomPolicy = policies.random_eligible || null;
    const cheapestPolicy = policies.cheapest_eligible || null;
    const globalPolicy = policies.global_baseline || null;

    const a3mSelectedRate = a3m?.selectedVerifiedSuccessRate ?? null;
    const a3mFullRate = a3mFull?.verifiedSuccessRate ?? a3m?.verifiedSuccessRate ?? null;
    const liftOverRandom =
      a3m?.comparisonVsRandomEligible?.lift ??
      (a3mSelectedRate != null && randomPolicy?.verifiedSuccessRate != null
        ? a3mSelectedRate - randomPolicy.verifiedSuccessRate
        : null);
    const liftOverBestFixed = a3m?.comparisonVsGlobalBaseline?.lift ?? null;

    slicesOut.push({
      dataset,
      split,
      status: 'executed',
      mode: 'offline-outcome-table',
      officialScored: false,
      exploratory: true,
      tasks: taskCount,
      completeModels,
      droppedModels: summary.droppedModels,
      missingResults: summary.droppedModels,
      elapsedMs,
      baselines: {
        randomExpectedAccuracy: summary.baselines.randomExpectedAccuracy,
        bestSingleModel: summary.baselines.bestSingleModel, // diagnostic only: uses slice outcomes
        oracleAccuracy: summary.baselines.oracleAccuracy,
        oracleGap: summary.baselines.oracleGap,
      },
      scoreTypes: summary.scoreTypes,
      policies,
      a3m: {
        policy: 'hybrid_memory',
        // Selected-only rate: the tasks the memory policy decided itself.
        selectedVerifiedSuccessRate: a3mSelectedRate,
        selectionCoverage: a3m?.selectionCoverage ?? null,
        // Full-workload rate of the memory policy including fallbacks. On this
        // offline table the fallback is the historical model (legacy_a3m is
        // unavailable), so this is NOT a realistic legacy-fallback estimate.
        fullWorkloadVerifiedSuccessRate: a3mFullRate,
        costPerVerifiedSuccessUsd: a3m?.selectedCostPerVerifiedSuccessUsd ?? a3m?.costPerVerifiedSuccessUsd ?? null,
        liftOverRandom,
        liftOverBestFixed,
        gapToOracle:
          a3mSelectedRate != null && summary.baselines.oracleAccuracy != null
            ? summary.baselines.oracleAccuracy - a3mSelectedRate
            : null,
        concentration: a3m?.selectedSelectionConcentration ?? a3m?.selectionConcentration ?? null,
      },
    });

    console.log(
      `${dataset}/${split}: tasks=${taskCount} models=${completeModels} ` +
        `random=${summary.baselines.randomExpectedAccuracy?.toFixed(4)} ` +
        `bestFixed=${summary.baselines.bestSingleModel?.accuracy?.toFixed(4)} ` +
        `oracle=${summary.baselines.oracleAccuracy?.toFixed(4)} ` +
        `A3M(memory selected)=${a3mSelectedRate?.toFixed(4) ?? 'n/a'} ` +
        `liftVsGlobal=${liftOverBestFixed == null ? 'n/a' : liftOverBestFixed.toFixed(4)} ` +
        `(${elapsedMs} ms)`
    );
  } catch (err) {
    errors.push({ dataset, split, error: err instanceof Error ? err.message : String(err) });
    console.error(`${dataset}/${split}: ERROR ${err}`);
  }
}

const report = {
  schemaVersion: 'a3m-llmrouterbench-benchmark-v1',
  generatedAt: new Date().toISOString(),
  status: 'executed',
  mode: 'offline-outcome-table',
  officialScored: false,
  source: {
    benchmark: 'LLMRouterBench (NPULH/LLMRouterBench)',
    outcomesFile: outcomesPath,
    tasksFile: tasksPath,
    outcomesSha256: sha256(readFileSync(outcomesPath)),
    tasksSha256: sha256(readFileSync(tasksPath)),
  },
  settings: {
    minCompleteModels,
    minTasks,
    bootstrapSamples,
    splitSeed,
    repeats,
    splitNote:
      'The LLMRouterBench release exposes only evaluation splits. The tournament 60/40 split reuses evaluation outcomes for training; those results are exploratory and are not an official benchmark score.',
  },
  totals: {
    slicesTotal: groups.size,
    slicesEvaluated: slicesOut.length,
    slicesSkipped: skipped.length,
    slicesFailed: errors.length,
  },
  policiesExplained: {
    random_eligible: 'stateless: deterministic seeded random pick among the candidate pool',
    cheapest_eligible: 'stateless: lowest mean observed cost on the training split',
    global_baseline: 'best fixed model chosen on the training split only',
    legacy_a3m: 'unavailable: LLMRouterBench model ids are not A3M provider/model ids and no legacy selector was supplied',
    hybrid_memory: 'A3M memory challenger (selected-only, exploratory: split reuses evaluation outcomes)',
    memory_plus_fallback: 'A3M memory policy including fallbacks (total policy impact)',
    historical_model: 'earliest verified solver per task from run timestamps (diagnostic)',
    oracle: 'per-task diagnostic upper bound, never deployable',
  },
  slices: slicesOut,
  skipped,
  errors,
};

// sanity check deterministic serialisation
JSON.parse(JSON.stringify(report));
writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');

function fmt(n, digits = 4) {
  return n == null ? 'n/a' : Number(n).toFixed(digits);
}

const lines = [];
lines.push('# LLMRouterBench offline routing scorecard (A3M)');
lines.push('');
lines.push(`Generated: ${report.generatedAt}`);
lines.push('');
lines.push('Status: **executed**, mode: **offline outcome table** (no model inference), official scored: **no** (A3M is not the official LLMRouterBench evaluator).');
lines.push('');
lines.push(`- Slices total: ${report.totals.slicesTotal}, evaluated: ${report.totals.slicesEvaluated}, skipped: ${report.totals.slicesSkipped}, failed: ${report.totals.slicesFailed}`);
lines.push(`- Evaluation set: every slice with >= ${minCompleteModels} complete models and >= ${minTasks} tasks`);
lines.push(`- Bootstrap resamples: ${bootstrapSamples}; split seed: ${splitSeed}; repeats: ${repeats}`);
lines.push(`- Source outcomes SHA-256: ${report.source.outcomesSha256}`);
lines.push(`- Source tasks SHA-256: ${report.source.tasksSha256}`);
lines.push('');
lines.push('## Important limitations');
lines.push('');
lines.push('- The LLMRouterBench release contains only evaluation splits. The tournament 60/40 split therefore reuses evaluation outcomes for training (best fixed model selection and memory episodes). Those numbers are **exploratory** and are **not** an official LLMRouterBench score.');
lines.push('- `baselines.bestSingleModel` (max accuracy over the whole slice) is a diagnostic reference only: it is selected using the test outcomes. The tournament `global_baseline` is selected on the training split only.');
lines.push('- `oracle` is a per-task diagnostic upper bound and is never deployable.');
lines.push('- `legacy_a3m` is unavailable in this offline table: LLMRouterBench model ids are not A3M provider/model ids and no legacy selector was supplied.');
lines.push('- Because `legacy_a3m` is unavailable, the memory policy falls back to the historical model on backoff, and `historical_model` is a time-restricted per-task oracle that reaches ~1.0 by construction. `A3M memory+fallback` is therefore NOT a realistic legacy-fallback estimate; use the selected-only column and coverage for the memory policy.');
lines.push('- `A3M memory (selected-only)` is measured only on holdout tasks where the policy itself chose the candidate; `n/a` means zero selections (full backoff), not zero success.');
lines.push('- Official published router baselines (RouteLLM, FrugalGPT, EmbedLLM, RouterDC, etc.) are not included in the release artifacts, so they were not run.');
lines.push('- Cost is the LLMRouterBench recorded `cost_usd` per model call summed across a trajectory; cost per verified success is `total cost / verified successes`.');
lines.push('');
lines.push('## Per-slice results (A3M memory challenger vs baselines)');
lines.push('');
lines.push('| Dataset / split | Tasks | Complete models | Random expected | Cheapest eligible | Best fixed (train-split) | Best single (diagnostic) | Oracle | A3M memory (selected-only) | A3M coverage | A3M memory+fallback | Lift vs random | Lift vs best fixed | Gap to oracle | A3M distinct picks | Effective # models |');
lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const sl of strips(slicesOut)) {
  lines.push(sl);
}
lines.push('');
if (skipped.length > 0) {
  lines.push('## Skipped slices');
  lines.push('');
  lines.push('| Dataset / split | Tasks | Complete models | Reason |');
  lines.push('|---|---:|---:|---|');
  for (const s of skipped) {
    lines.push(`| ${s.dataset}/${s.split} | ${s.tasks} | ${s.completeModels} | ${s.reason} |`);
  }
}
if (errors.length > 0) {
  lines.push('');
  lines.push('## Failed slices');
  lines.push('');
  for (const e of errors) lines.push(`- ${e.dataset}/${e.split}: ${e.error}`);
}
lines.push('');
writeFileSync(mdPath, lines.join('\n'), 'utf8');

function strips(list) {
  return list.map((s) => {
    const p = s.policies;
    const mem = p.hybrid_memory;
    const full = p.memory_plus_fallback;
    const random = p.random_eligible;
    const cheapest = p.cheapest_eligible;
    const global = p.global_baseline;
    const oracle = p.oracle;
    return `| ${s.dataset}/${s.split} | ${s.tasks} | ${s.completeModels} | ${fmt(s.baselines.randomExpectedAccuracy)} | ${fmt(cheapest?.verifiedSuccessRate)} | ${fmt(global?.verifiedSuccessRate)} | ${fmt(s.baselines.bestSingleModel?.accuracy)} | ${fmt(s.baselines.oracleAccuracy)} | ${fmt(s.a3m.selectedVerifiedSuccessRate)} | ${fmt(s.a3m.selectionCoverage, 2)} | ${fmt(s.a3m.fullWorkloadVerifiedSuccessRate)} | ${fmt(s.a3m.liftOverRandom)} | ${fmt(s.a3m.liftOverBestFixed)} | ${fmt(s.a3m.gapToOracle)} | ${s.a3m.concentration?.distinctModels ?? 0} | ${fmt(s.a3m.concentration?.effectiveNumberOfModels, 2)} |`;
  });
}

console.log(`\nWrote ${outPath} and ${mdPath}`);
