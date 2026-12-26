#!/usr/bin/env node
/**
 * V4 Phase 5: offline memory benchmark CLI.
 *
 * Compares legacy routing, a global-model baseline, the structured-memory
 * challenger and the hybrid-memory challenger on a LOCKED HOLDOUT with
 * repeated runs and independently verified synthetic outcomes.
 *
 * Modes:
 * - default: synthetic comparison world (legacy / global baseline / structured /
 *   hybrid / oracle) on a locked holdout.
 * - observed memory evaluation: `node eval/run_memory_eval.js --memory-dir <dir>`
 *   (or A3M_MEMORY_EVAL_DIR=<dir>). Loads durable episodes from A3M memory and
 *   runs a chronological walk-forward evaluation. Counterfactual selections are
 *   reported as unobserved, NEVER as failures.
 *
 * Env overrides:
 *   A3M_MEMORY_EVAL_REPEATS (default 10)
 *   A3M_MEMORY_EVAL_TASKS   (default 400)
 *   A3M_MEMORY_EVAL_SEED    (default 7)
 *
 * Exits 1 unless the rollout gate verdict is `pass`. Note that passing the
 * offline gate only allows a controlled canary; it never directly activates
 * adaptive routing.
 */
const fs = require('fs');
const path = require('path');
const {
  runMemoryBenchmarkSuite,
  formatMemoryBenchmarkReport,
  evaluateObservedMemoryEpisodes,
  formatObservedMemoryReport,
} = require('../dist/benchmark/memoryBenchmark.js');
const { createMemoryStore } = require('../dist/learning/durableMemory.js');

function intEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ---- observed memory mode (real durable episodes) ----
function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}
const memoryDir = argValue('--memory-dir') || process.env.A3M_MEMORY_EVAL_DIR;
if (memoryDir) {
  const store = createMemoryStore({ dir: memoryDir, prefer: 'auto' });
  const episodes = store.episodes();
  store.close();
  if (episodes.length === 0) {
    console.error(`No durable episodes found in ${memoryDir}`);
    process.exit(2);
  }
  const observed = evaluateObservedMemoryEpisodes(episodes, { holdoutFraction: 0.4 });
  console.log(formatObservedMemoryReport(observed));
  const outPath = path.join(__dirname, 'results', 'memory_observed_latest.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(observed, null, 2));
  console.log(`\nResults file: ${outPath}`);
  // Observed evaluation is diagnostic: exit 0 unless no data (handled above).
  process.exit(0);
}

// ---- synthetic controlled comparison ----
const repeats = intEnv('A3M_MEMORY_EVAL_REPEATS', 10);
const taskCount = intEnv('A3M_MEMORY_EVAL_TASKS', 400);
const worldSeed = intEnv('A3M_MEMORY_EVAL_SEED', 7);

const suite = runMemoryBenchmarkSuite({
  worldSeed,
  candidateCount: 4,
  taskCount,
  holdoutFraction: 0.4,
  repeats,
});

console.log(formatMemoryBenchmarkReport(suite));

const outPath = path.join(__dirname, 'results', 'memory_latest.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(suite, null, 2));
console.log(`\nResults file: ${outPath}`);

if (suite.gates.verdict !== 'pass') {
  console.error(`\nMemory eval gate NOT passed: ${suite.gates.verdict}`);
  process.exit(1);
}
console.log('\nMemory eval gate PASSED (canary only; activation still requires canary + rollback verification)');
