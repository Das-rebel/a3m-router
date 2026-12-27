#!/usr/bin/env node
/**
 * Build a model-tournament bundle from a privacy-safe Pi replay corpus
 * (output of scripts/pi_replay_corpus.mjs).
 *
 * Read-only planning tool: never calls a model and never writes repository or
 * prompt content. Outputs (optional):
 * - tasks JSONL (TournamentTask[])
 * - candidates JSON (TournamentCandidate[])
 * - plan JSON (planModelTournament: matrix size, locked holdout, cost estimate)
 *
 * Usage:
 *   node scripts/pi_corpus_to_tournament.mjs --corpus <corpus.jsonl> \
 *      [--candidates <candidates.json>] [--groups reproducible,partially_reproducible] \
 *      [--repeats 3] [--max-tasks N] \
 *      [--out-tasks <tasks.jsonl>] [--out-candidates <candidates.json>] \
 *      [--out-plan <plan.json>] [--pretty]
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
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
    "Usage: node scripts/pi_corpus_to_tournament.mjs --corpus <corpus.jsonl> [--candidates <candidates.json>] [--groups reproducible] [--repeats 3] [--max-tasks N] [--out-tasks <tasks.jsonl>] [--out-candidates <candidates.json>] [--out-plan <plan.json>] [--pretty]"
  );
  process.exit(0);
}

const corpusPath = argValue("--corpus");
if (!corpusPath) {
  console.error("Missing required --corpus <corpus.jsonl> (output of scripts/pi_replay_corpus.mjs)");
  process.exit(2);
}

const pretty = args.includes("--pretty");
const groupsArg = argValue("--groups");
const groups = groupsArg ? groupsArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
const repeats = Number.parseInt(argValue("--repeats") || "1", 10) || 1;
const maxTasks = Number.parseInt(argValue("--max-tasks") || "", 10);
const candidatesPath = argValue("--candidates");
const outTasks = argValue("--out-tasks");
const outCandidates = argValue("--out-candidates");
const outPlan = argValue("--out-plan");

const { bundleTournamentFromCorpus } = await import(
  pathToFileURL(join(REPO_ROOT, "dist", "benchmark", "corpusTournament.js")).href
).catch((err) => {
  console.error("Cannot load dist/benchmark/corpusTournament.js. Run `npm run build` first.\n" + (err?.message || err));
  process.exit(1);
});

const corpusRaw = await readFile(corpusPath, "utf8");
const records = [];
let malformed = 0;
for (const line of corpusRaw.split(/\r?\n/)) {
  if (!line.trim()) continue;
  try {
    records.push(JSON.parse(line));
  } catch {
    malformed++;
  }
}

let candidates;
if (candidatesPath) {
  const parsed = JSON.parse(await readFile(candidatesPath, "utf8"));
  candidates = Array.isArray(parsed) ? parsed : parsed?.candidates;
}

const bundle = bundleTournamentFromCorpus(records, {
  groups,
  candidates,
  repeats,
  maxTasks: Number.isFinite(maxTasks) && maxTasks > 0 ? maxTasks : undefined,
});

async function writeOut(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

if (outTasks) await writeOut(outTasks, bundle.tasks.map((t) => JSON.stringify(t)).join("\n") + "\n");
if (outCandidates) await writeOut(outCandidates, JSON.stringify(bundle.candidates, null, pretty ? 2 : 0) + "\n");
if (outPlan) await writeOut(outPlan, JSON.stringify(bundle.plan, null, pretty ? 2 : 0) + "\n");

console.log(
  JSON.stringify(
    {
      schemaVersion: bundle.schemaVersion,
      corpusRecords: records.length,
      malformedCorpusLines: malformed,
      groups: bundle.groups,
      tasks: bundle.tasks.length,
      candidates: bundle.candidates.length,
      plan: {
        totalRuns: bundle.plan.totalRuns,
        trainingTasks: bundle.plan.trainingTasks,
        holdoutTasks: bundle.plan.holdoutTasks,
        holdoutHash: bundle.plan.holdoutHash,
        estimatedCostUsd: bundle.plan.estimatedCostUsd,
        estimatedCostNote: bundle.plan.estimatedCostNote,
      },
      tasksWithHistoricalModel: bundle.tasks.filter((t) => t.historicalCandidateId).length,
      notes: bundle.notes,
    },
    null,
    pretty ? 2 : 0
  )
);
