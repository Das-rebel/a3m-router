#!/usr/bin/env node
/**
 * RouterArena reproducibility envelope CLI.
 *
 * Reads a RouterArena manifest (output of benchmarks/routerarena/build_manifest.py),
 * validates it against the live A3M MODEL_PROFILES and writes the shared
 * BenchmarkRun envelope (BenchmarkSourceManifest + CandidatePoolManifest +
 * BenchmarkRun) from docs/BENCHMARK_STRATEGY_V1.md 4.4.
 *
 * No model inference is performed. Requires `npm run build` first.
 *
 * Usage:
 *   node scripts/routerarena_benchmark_run.mjs --manifest <manifest.json> \
 *      --out <benchmark-run.json> --split <split> --dataset-hash <sha256> \
 *      [--a3m-commit <sha>] [--run-id <id>] [--created-at <iso>] \
 *      [--selector-commit <sha>] [--envelope-commit <sha>]  *      [--seed N] [--repeats N] [--status planned|running|completed|failed]
 *
 * Notes:
 * - A3M candidate profiles/prices come from the current HOME's A3M provider
 *   config (for RouterArena selection-only runs, HOME points at the isolated
 *   selection-only A3M home whose prices are pinned to RouterArena's YAML).
 * - `--a3m-commit` defaults to `git -C <repo root> rev-parse HEAD`.
 */

import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: node scripts/routerarena_benchmark_run.mjs --manifest <manifest.json> --out <benchmark-run.json> --split <split> --dataset-hash <sha256> [--a3m-commit <sha>] [--run-id <id>] [--created-at <iso>] [--seed N] [--repeats N] [--status planned|running|completed|failed]"
  );
  process.exit(0);
}

function fail(message, code = 2) {
  console.error(message);
  process.exit(code);
}

const manifestPath = argValue("--manifest");
const outPath = argValue("--out");
const split = argValue("--split");
const datasetHash = argValue("--dataset-hash");
if (!manifestPath) fail("Missing --manifest <routerarena-a3m-manifest.json>");
if (!outPath) fail("Missing --out <benchmark-run.json>");
if (!split) fail("Missing --split <split>");
if (!datasetHash) fail("Missing --dataset-hash <sha256>");

let a3mCommit = argValue("--a3m-commit");
if (!a3mCommit) {
  try {
    a3mCommit = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
  } catch {
    fail("Missing --a3m-commit <sha> and could not read git HEAD");
  }
}

const createdAt = argValue("--created-at") || new Date().toISOString();
const runId =
  argValue("--run-id") || `routerarena-${split}-${createdAt.replace(/[:.]/g, "-")}`;
const seed = Number.parseInt(argValue("--seed") || "0", 10);
const repeats = Number.parseInt(argValue("--repeats") || "1", 10);
const status = argValue("--status") || "planned";

const moduleUrl = pathToFileURL(join(REPO_ROOT, "dist", "benchmark", "routerArenaRun.js")).href;
let buildRouterArenaBenchmarkRun;
try {
  ({ buildRouterArenaBenchmarkRun } = await import(moduleUrl));
} catch (err) {
  console.error("Cannot load dist/benchmark/routerArenaRun.js. Run `npm run build` first.");
  console.error(err?.message || err);
  process.exit(1);
}

let manifest;
try {
  manifest = JSON.parse(await readFile(manifestPath, "utf8"));
} catch (err) {
  fail(`Cannot read manifest ${manifestPath}: ${err?.message || err}`);
}

let envelope;
try {
  envelope = buildRouterArenaBenchmarkRun({
    manifest,
    a3mCommit,
    selectorCommit: argValue("--selector-commit"),
    envelopeCommit: argValue("--envelope-commit") || a3mCommit,
    split,
    datasetHash,
    runId,
    createdAt,
    seed: Number.isFinite(seed) ? seed : 0,
    repeats: Number.isFinite(repeats) && repeats >= 1 ? repeats : 1,
    status,
    sourceCommit: argValue("--source-commit"),
    sourceUrl: argValue("--source-url"),
    benchmarkName: argValue("--benchmark-name"),
    release: argValue("--release"),
    officialEvaluatorVersion: argValue("--evaluator-version"),
    systemPromptHash: argValue("--system-prompt-hash"),
    taskHarness: argValue("--task-harness"),
    notes: argValue("--notes"),
  });
} catch (err) {
  fail(`RouterArena BenchmarkRun construction failed: ${err?.message || err}`, 1);
}

await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify(envelope.run, null, 2) + "\n", "utf8");

console.log(
  JSON.stringify(
    {
      written: outPath,
      runId: envelope.run.runId,
      split: envelope.run.benchmarkSource.split,
      a3mCommit: envelope.run.a3mCommit,
      selectorCommit: envelope.run.selectorCommit ?? null,
      envelopeCommit: envelope.run.envelopeCommit ?? null,
      routerPolicyVersion: envelope.run.routerPolicyVersion,
      adapterVersion: envelope.run.adapterVersion,
      seed: envelope.run.seed,
      repeats: envelope.run.repeats,
      status: envelope.run.status,
      candidates: envelope.candidatePool.candidates.map((c) => c.candidateId),
      sourceManifestHash: envelope.source.manifestHash,
      poolHash: envelope.candidatePool.poolHash,
    },
    null,
    2
  )
);
