#!/usr/bin/env node
/**
 * V4 Phase 5: offline memory benchmark CLI.
 *
 * Compares legacy routing, a global-model baseline, the structured-memory
 * challenger and the hybrid-memory challenger on a LOCKED HOLDOUT with
 * repeated runs and independently verified synthetic outcomes.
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
} = require('../dist/benchmark/memoryBenchmark.js');

function intEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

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
