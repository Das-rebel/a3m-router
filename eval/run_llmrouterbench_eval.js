#!/usr/bin/env node
/**
 * LLMRouterBench offline evaluation CLI (docs/BENCHMARK_STRATEGY_V1.md).
 *
 * Reads the privacy-safe outcome table and task signatures produced by
 * scripts/llmrouterbench_outcome_table.mjs, runs a complete-coverage slice
 * summary and the all-candidate tournament (reusing modelTournament).
 *
 * No model calls are made; all outcomes come from the recorded table.
 *
 * Usage:
 *   node eval/run_llmrouterbench_eval.js \
 *     --outcomes <outcomes.jsonl> --tasks <tasks.jsonl> \
 *     [--dataset aime] [--split hybrid] [--models a,b] [--repeats 1] \
 *     [--out <result.json>] [--pretty]
 */
const fs = require('fs');
const path = require('path');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(
    'Usage: node eval/run_llmrouterbench_eval.js --outcomes <outcomes.jsonl> --tasks <tasks.jsonl> [--dataset aime] [--split hybrid] [--models a,b] [--repeats 1] [--split-seed N] [--bootstrap-samples N] [--out <result.json>] [--pretty]'
  );
  process.exit(0);
}

const outcomesPath = argValue('--outcomes');
const tasksPath = argValue('--tasks');
const dataset = argValue('--dataset') || 'aime';
const split = argValue('--split') || 'hybrid';
const modelsArg = argValue('--models');
const models = modelsArg ? modelsArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
const repeats = Number.parseInt(argValue('--repeats') || '1', 10) || 1;
const splitSeedArg = argValue('--split-seed');
const splitSeed = splitSeedArg ? Number.parseInt(splitSeedArg, 10) : undefined;
const bootstrapArg = argValue('--bootstrap-samples');
const bootstrapSamples = bootstrapArg ? Number.parseInt(bootstrapArg, 10) : undefined;
const outPath = argValue('--out');
const pretty = process.argv.includes('--pretty');

if (!outcomesPath || !tasksPath) {
  console.error('Missing required --outcomes <outcomes.jsonl> and --tasks <tasks.jsonl>');
  process.exit(2);
}

const {
  summarizeLlmRouterBenchSlice,
  formatLlmRouterBenchSummary,
  runLlmRouterBenchTournament,
} = require('../dist/benchmark/llmRouterBenchAdapter.js');
const { formatTournamentReport } = require('../dist/benchmark/modelTournament.js');

function readJsonl(file, filter) {
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const obj = JSON.parse(line);
    if (!filter || filter(obj)) out.push(obj);
  }
  return out;
}

const rows = readJsonl(outcomesPath, (r) => r.dataset === dataset && r.split === split);
const tasks = readJsonl(tasksPath, (t) => t.dataset === dataset && t.split === split);
if (rows.length === 0 || tasks.length === 0) {
  console.error(`No data for slice ${dataset}/${split} in ${outcomesPath} / ${tasksPath}`);
  process.exit(2);
}

(async () => {
  const summary = summarizeLlmRouterBenchSlice(rows, { dataset, split, models });
  console.log(formatLlmRouterBenchSummary(summary));

  const res = await runLlmRouterBenchTournament({
    rows,
    tasks,
    dataset,
    split,
    models,
    repeats,
    ...(splitSeed !== undefined ? { splitSeed } : {}),
    ...(bootstrapSamples !== undefined ? { bootstrapSamples } : {}),
  });
  console.log('\n' + formatTournamentReport(res.tournament));

  const result = {
    schemaVersion: 'llmrouterbench-eval-result-v1',
    dataset,
    split,
    repeats,
    summary,
    tournament: res.tournament,
  };
  const outFile = outPath || path.join(__dirname, 'results', 'llmrouterbench_latest.json');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(result, null, pretty ? 2 : 0) + '\n');
  console.log(`\nResults file: ${outFile}`);
  process.exit(0);
})().catch((err) => {
  console.error('LLMRouterBench evaluation failed:', err?.message || err);
  process.exit(1);
});
