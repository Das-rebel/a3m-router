#!/usr/bin/env node
/**
 * V4 memory evaluation diagnostics.
 *
 * Explains why the memory-driven challenger underperforms the global-model
 * baseline in the synthetic benchmark. Read-only: never tunes thresholds and
 * never modifies the locked holdout.
 *
 * Env overrides:
 *   A3M_MEMORY_DIAG_REPEATS (default 10)
 *   A3M_MEMORY_DIAG_TASKS   (default 400)
 *   A3M_MEMORY_DIAG_SEED    (default 7)
 *
 * Writes:
 *   eval/results/memory_diagnostics.json
 *   eval/results/memory_diagnostics.md
 */
const fs = require('fs');
const path = require('path');
const {
  diagnoseMemoryBenchmark,
  formatMemoryDiagnosticsReport,
} = require('../dist/benchmark/memoryDiagnostics.js');

function intEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const repeats = intEnv('A3M_MEMORY_DIAG_REPEATS', 10);
const taskCount = intEnv('A3M_MEMORY_DIAG_TASKS', 400);
const worldSeed = intEnv('A3M_MEMORY_DIAG_SEED', 7);

const diag = diagnoseMemoryBenchmark({
  worldSeed,
  candidateCount: 4,
  taskCount,
  holdoutFraction: 0.4,
  repeats,
  repeatSeedBase: 1000,
  splitSeed: 13,
  explorationRate: 0.5,
});

const md = formatMemoryDiagnosticsReport(diag);
const outDir = path.join(__dirname, 'results');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'memory_diagnostics.json'), JSON.stringify(diag, null, 2));
fs.writeFileSync(path.join(outDir, 'memory_diagnostics.md'), md + '\n');
console.log(md);
console.log(`\nWritten: ${path.join(outDir, 'memory_diagnostics.json')}`);
console.log(`Written: ${path.join(outDir, 'memory_diagnostics.md')}`);
