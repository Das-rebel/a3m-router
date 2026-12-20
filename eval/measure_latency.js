#!/usr/bin/env node
/**
 * measure_latency.js — routing decision latency benchmark.
 *
 * Measures ONLY the routing decision cost (the work done before a provider is
 * called), never a provider call itself: no network, no API keys, no live
 * providers. Two paths are timed over the committed benchmark dataset
 * (eval/benchmark_dataset.jsonl):
 *
 *   auto      — the heuristic router: advancedRouter.routeQuery()
 *   jev-auto  — the ML decision head: src/routing/jev/jevRouter.ts jevRoute()
 *               (falls back to the heuristic router below MIN_CONFIDENCE, so
 *               its numbers include that fallback where it triggers)
 *
 * Methodology: WARMUP_ROUNDS full passes over the dataset are discarded to
 * warm module caches, then MEASURED_ROUNDS passes are timed with
 * process.hrtime.bigint(). Median / p95 / mean are computed per call in
 * milliseconds and written to benchmark-results-latency.json at the repo root.
 *
 * Reproducibility: `npm run eval:latency` regenerates the artifact. Timing
 * values are machine- and run-specific measurements, not guarantees — quote
 * them with the qualifiers recorded in the artifact (node version, iteration
 * count, dataset). Structural fields (iteration counts, dataset size, pinned
 * models) are identical across runs; timing values vary by scheduler noise.
 *
 * Usage: node eval/measure_latency.js [--rounds N] [--warmup N] [--quiet]
 */
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');

// Lazy requires so --help works without a built dist.
let routeQuery, jevRoute;
function loadRouter() {
  if (routeQuery) return;
  ({ routeQuery } = require(path.join(REPO_ROOT, 'dist', 'index.js')));
  ({ jevRoute } = require(path.join(REPO_ROOT, 'dist', 'routing', 'jev', 'jevRouter.js')));
}

// Fixed candidate pool passed to both routers so both paths score the same
// roster. The routers drop entries that are absent from the provider
// catalogue or not eligible on this machine; the effective pool is recorded
// in the artifact via `effective_models`.
const PINNED_MODELS = [
  'google/gemini-flash-latest',
  'anthropic/claude-3.5-haiku',
  'mistral/mistral-small-latest',
  'openrouter/free',
  'ollama/qwen2.5:3b',
  'ollama/qwen2.5-coder:1.5b',
];

const WARMUP_ROUNDS = 3;
const MEASURED_ROUNDS = 14; // x 16 dataset prompts = 224 timed calls per path

function readArgs(argv) {
  const args = { rounds: MEASURED_ROUNDS, warmup: WARMUP_ROUNDS, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--rounds') args.rounds = parseInt(argv[++i], 10);
    else if (argv[i] === '--warmup') args.warmup = parseInt(argv[++i], 10);
    else if (argv[i] === '--quiet') args.quiet = true;
    else if (argv[i] === '--help') {
      process.stdout.write('Usage: node eval/measure_latency.js [--rounds N] [--warmup N] [--quiet]\n');
      process.exit(0);
    }
  }
  if (!Number.isFinite(args.rounds) || args.rounds < 1) throw new Error('--rounds must be a positive integer');
  if (!Number.isFinite(args.warmup) || args.warmup < 0) throw new Error('--warmup must be a non-negative integer');
  return args;
}

function readDataset() {
  const file = path.join(REPO_ROOT, 'eval', 'benchmark_dataset.jsonl');
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function stats(samplesNs) {
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const sum = samplesNs.reduce((acc, n) => acc + n, 0);
  const round4 = (ms) => Number(ms.toFixed(4));
  return {
    median_ms: round4(sorted[Math.floor(sorted.length / 2)] / 1e6),
    p95_ms: round4(percentile(sorted, 95) / 1e6),
    mean_ms: round4((sum / samplesNs.length) / 1e6),
    min_ms: round4(sorted[0] / 1e6),
    max_ms: round4(sorted[sorted.length - 1] / 1e6),
  };
}

function timeCalls(decide, prompts) {
  const samples = [];
  for (let r = 0; r < prompts.length; r++) {
    const t0 = process.hrtime.bigint();
    decide(prompts[r]);
    samples.push(Number(process.hrtime.bigint() - t0));
  }
  return samples;
}

function main() {
  const args = readArgs(process.argv.slice(2));
  loadRouter();
  const prompts = readDataset().map((item) => item.prompt);
  if (prompts.length === 0) throw new Error('eval/benchmark_dataset.jsonl is empty');

  // Warm-up passes (discarded): stabilises module caches, profile caches and
  // JIT before any sample is recorded.
  for (let r = 0; r < args.warmup; r++) {
    for (const p of prompts) {
      routeQuery(p, PINNED_MODELS);
      jevRoute(p, PINNED_MODELS);
    }
  }

  const autoSamples = [];
  const jevSamples = [];
  for (let r = 0; r < args.rounds; r++) {
    autoSamples.push(...timeCalls((p) => routeQuery(p, PINNED_MODELS), prompts));
    jevSamples.push(...timeCalls((p) => jevRoute(p, PINNED_MODELS), prompts));
  }

  // Effective pool: models the routers actually kept from PINNED_MODELS.
  // Derived from a decision's reasoning/primary rather than internals.
  const probe = jevRoute(prompts[0], PINNED_MODELS);
  const effective = PINNED_MODELS.filter((m) => (probe.fallback_models || []).includes(m) || probe.primary_model === m);
  if (probe.jev && probe.jev.answers[0] && probe.jev.answers[0].top) {
    for (const t of probe.jev.answers[0].top) {
      if (!effective.includes(t.option)) effective.push(t.option);
    }
  }

  const artifact = {
    timestamp: new Date().toISOString(),
    version: require(path.join(REPO_ROOT, 'package.json')).version,
    benchmark: 'routing-decision-latency',
    description:
      'Median/p95/mean latency of the routing decision only (advancedRouter.routeQuery and ' +
      'jevRouter.jevRoute), measured locally with process.hrtime.bigint(). No network access, ' +
      'no provider calls, no API keys. Timing values are measurements of the machine that ran ' +
      'this script, not performance guarantees — regenerate with `npm run eval:latency`.',
    node_version: process.version,
    platform: `${process.platform} ${process.arch}`,
    dataset: 'eval/benchmark_dataset.jsonl',
    dataset_size: prompts.length,
    iterations: autoSamples.length,
    warmup_iterations: args.warmup * prompts.length,
    pinned_models: PINNED_MODELS,
    effective_models: effective,
    results: {
      auto: stats(autoSamples),
      'jev-auto': stats(jevSamples),
    },
  };

  const out = path.join(REPO_ROOT, 'benchmark-results-latency.json');
  fs.writeFileSync(out, `${JSON.stringify(artifact, null, 2)}\n`);
  if (!args.quiet) {
    for (const [name, s] of Object.entries(artifact.results)) {
      process.stdout.write(
        `${name}: median ${s.median_ms} ms / p95 ${s.p95_ms} ms / mean ${s.mean_ms} ms ` +
        `(${artifact.iterations} calls, warmup ${artifact.warmup_iterations})\n`
      );
    }
    process.stdout.write(`wrote ${path.relative(REPO_ROOT, out)}\n`);
  }
}

main();
