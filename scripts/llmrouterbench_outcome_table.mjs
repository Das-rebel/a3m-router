#!/usr/bin/env node
/**
 * LLMRouterBench outcome-table extractor (A3M PWE / benchmark infra).
 *
 * Streams the LLMRouterBench release tarball (or reads an already-extracted
 * directory) and emits a PRIVACY-SAFE outcome table:
 * - one outcome row per (dataset, split, model, task index) with ONLY
 *   score, costUsd, promptTokens, completionTokens, hasPrediction;
 * - one task row per (dataset, split, task index) with a derived TaskSignature
 *   (SHA-256 prompt fingerprint + buckets), never the prompt itself;
 * - a summary with candidate coverage per dataset/split.
 *
 * Privacy: prompt, prediction, raw_output, origin_query and ground_truth are
 * parsed in memory only and are never written or printed.
 *
 * Usage:
 *   node scripts/llmrouterbench_outcome_table.mjs \
 *     (--tarball <bench-release.tar.gz> | --dir <extracted-root>) \
 *     [--out <outcomes.jsonl>] [--tasks-out <tasks.jsonl>] \
 *     [--summary <summary.json>] [--dataset <name>] [--pretty]
 */

import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from "node:fs";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_VERSION = "llmrouterbench-outcome-table-v1";
const OUTCOME_ROW_SCHEMA = "llmrouterbench-outcome-v1";
const TASK_ROW_SCHEMA = "llmrouterbench-task-v1";

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: node scripts/llmrouterbench_outcome_table.mjs (--tarball <bench-release.tar.gz> | --dir <extracted-root>) [--out <outcomes.jsonl>] [--tasks-out <tasks.jsonl>] [--summary <summary.json>] [--dataset <name>] [--pretty]"
  );
  process.exit(0);
}

const tarball = argValue("--tarball");
const dir = argValue("--dir");
const outPath = argValue("--out");
const tasksOutPath = argValue("--tasks-out");
const summaryPath = argValue("--summary");
// --dataset accepts a comma-separated list so one streaming pass over the
// release tarball can emit several slices at once.
const datasetFilterArg = argValue("--dataset");
const datasetFilter =
  datasetFilterArg && datasetFilterArg.length > 0
    ? new Set(datasetFilterArg.split(",").map((d) => d.trim()).filter((d) => d.length > 0))
    : null;
const pretty = args.includes("--pretty");

if (!tarball && !dir) {
  console.error("Provide --tarball <bench-release.tar.gz> or --dir <extracted-root>");
  process.exit(2);
}

const { deriveTaskSignature } = await import(
  pathToFileURL(join(REPO_ROOT, "dist", "learning", "taskSignature.js")).href
).catch((err) => {
  console.error("Cannot load dist/learning/taskSignature.js. Run `npm run build` first.");
  console.error(err?.message || err);
  process.exit(1);
});

function safeName(value, fallback = "unknown") {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v || v.length > 120) return fallback;
  return /^[A-Za-z0-9_.:@/-]+$/.test(v) ? v : fallback;
}

function asFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function readCString(buf, start, end) {
  const slice = buf.subarray(start, end);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero === -1 ? slice.length : zero).toString("utf8");
}

function isZeroBlock(buf) {
  for (let i = 0; i < buf.length; i++) if (buf[i] !== 0) return false;
  return true;
}

/**
 * Minimal streaming tar reader.
 * Supports ustar prefix, GNU longname ('L') and PAX path overrides.
 */
async function* tarEntries(tarGzPath) {
  const stream = createReadStream(tarGzPath).pipe(createGunzip());
  let state = "header"; // header | data | padding
  let headerBuf = Buffer.alloc(0);
  let remaining = 0;
  let padding = 0;
  let current = null;
  let dataChunks = [];
  let pendingPath = null;

  for await (const chunk of stream) {
    let offset = 0;
    while (offset < chunk.length) {
      if (state === "header") {
        const need = 512 - headerBuf.length;
        const take = Math.min(need, chunk.length - offset);
        headerBuf = Buffer.concat([headerBuf, chunk.subarray(offset, offset + take)]);
        offset += take;
        if (headerBuf.length < 512) continue;

        const h = headerBuf;
        headerBuf = Buffer.alloc(0);
        if (isZeroBlock(h)) continue;

        const name = readCString(h, 0, 100);
        const prefix = readCString(h, 345, 500);
        const size = parseInt(readCString(h, 124, 136).trim(), 8) || 0;
        const typeflag = String.fromCharCode(h[156]);
        let fullName = prefix ? `${prefix}/${name}` : name;
        if (pendingPath) {
          fullName = pendingPath;
          pendingPath = null;
        }
        current = { name: fullName, size, typeflag };
        remaining = size;
        padding = (512 - (size % 512)) % 512;
        dataChunks = [];
        state = remaining > 0 ? "data" : "padding";
        if (size === 0) padding = 0;
        if (state === "padding" && padding === 0) state = "header";
      } else if (state === "data") {
        const take = Math.min(remaining, chunk.length - offset);
        dataChunks.push(chunk.subarray(offset, offset + take));
        offset += take;
        remaining -= take;
        if (remaining === 0) {
          const data = Buffer.concat(dataChunks, current.size);
          dataChunks = [];
          if (current.typeflag === "L") {
            pendingPath = data.toString("utf8").replace(/\0+$/s, "");
          } else if (current.typeflag === "x" || current.typeflag === "g") {
            const m = /\n?\d+ path=([^\n]+)\n/.exec(data.toString("utf8"));
            if (m) pendingPath = m[1];
          } else if (current.typeflag === "0" || current.typeflag === "\0") {
            yield { name: current.name, size: current.size, data };
          }
          state = "padding";
        }
      } else {
        // padding
        const take = Math.min(padding, chunk.length - offset);
        offset += take;
        padding -= take;
        if (padding === 0) state = "header";
      }
    }
  }
}

async function* walkDirFiles(root) {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(current, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && e.name.endsWith(".json")) yield full;
    }
  }
}

// ---- aggregation ----
const rows = [];
const tasks = new Map(); // key dataset|split|index -> {dataset, split, taskIndex, signature}
const datasetStats = new Map(); // key dataset|split -> {taskIndices:Set, models:Map<model, Set<index>>, scoreTypes, costTotal}
const modelStats = new Map(); // model -> {rows, costTotal, scoreSum, scoreN, datasets:Set}
let filesParsed = 0;
let filesSkipped = 0;
let recordsSeen = 0;
let malformedFiles = 0;

function ensureDataset(dataset, split) {
  const key = `${dataset}|${split}`;
  if (!datasetStats.has(key)) {
    datasetStats.set(key, {
      dataset,
      split,
      taskIndices: new Set(),
      models: new Map(),
      scoreTypes: { zero: 0, one: 0, partial: 0, other: 0, missing: 0 },
      costTotal: 0,
    });
  }
  return datasetStats.get(key);
}

/**
 * Extract the run timestamp from a benchmark result filename.
 *
 * LLMRouterBench names each result file `<dataset>-<split>-<model>-<YYYYMMDD>_<HHMMSS>.json`,
 * so the timestamp is the moment that model's run was recorded. It is used to
 * build a historical-model baseline (which model had already solved a task
 * before a later run) and carries no prompt or prediction content.
 */
function runTimestampFromFileName(relName) {
  const base = relName.split("/").pop() || "";
  const m = base.match(/(\d{8})[_-](\d{6})/);
  if (!m) return null;
  const iso = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4, 6)}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function processFile(relName, parsed) {
  const dataset = safeName(parsed.dataset_name, "unknown");
  const split = safeName(parsed.split, "unknown");
  const model = safeName(parsed.model_name, "unknown");
  if (datasetFilter && !datasetFilter.has(dataset)) {
    filesSkipped++;
    return;
  }
  const records = Array.isArray(parsed.records) ? parsed.records : [];
  if (records.length === 0) return;
  const runTimestamp = runTimestampFromFileName(relName);

  const ds = ensureDataset(dataset, split);
  if (!ds.models.has(model)) ds.models.set(model, new Set());
  const modelTasks = ds.models.get(model);

  if (!modelStats.has(model)) {
    modelStats.set(model, { rows: 0, costTotal: 0, scoreSum: 0, scoreN: 0, datasets: new Set() });
  }
  const ms = modelStats.get(model);
  ms.datasets.add(`${dataset}|${split}`);

  for (const r of records) {
    recordsSeen++;
    const idxNum = typeof r?.index === "number" ? r.index : Number(r?.index);
    if (!Number.isFinite(idxNum)) continue;
    const taskIndex = Math.trunc(idxNum);

    const score = asFiniteNumber(r?.score);
    const cost = asFiniteNumber(r?.cost);
    const promptTokens = asFiniteNumber(r?.prompt_tokens);
    const completionTokens = asFiniteNumber(r?.completion_tokens);
    const hasPrediction =
      typeof r?.prediction === "string"
        ? r.prediction.trim().length > 0
        : r?.prediction != null;

    const taskKey = `${dataset}|${split}|${taskIndex}`;
    ds.taskIndices.add(taskIndex);
    modelTasks.add(taskIndex);

    if (score === null) ds.scoreTypes.missing++;
    else if (score === 0) ds.scoreTypes.zero++;
    else if (score === 1) ds.scoreTypes.one++;
    else if (score > 0 && score < 1) ds.scoreTypes.partial++;
    else ds.scoreTypes.other++;

    if (cost !== null) {
      ds.costTotal += cost;
      ms.costTotal += cost;
    }
    if (score !== null) {
      ms.scoreSum += score;
      ms.scoreN++;
    }
    ms.rows++;

    rows.push({
      schemaVersion: OUTCOME_ROW_SCHEMA,
      dataset,
      split,
      model,
      taskIndex,
      score,
      costUsd: cost,
      promptTokens,
      completionTokens,
      hasPrediction,
      runTimestamp,
    });

    // Derive the task signature once per task, in memory, from the formatted
    // prompt (fallback: origin_query). Never persisted.
    if (!tasks.has(taskKey)) {
      const text =
        typeof r?.prompt === "string" && r.prompt.length > 0
          ? r.prompt
          : typeof r?.origin_query === "string"
            ? r.origin_query
            : "";
      const sig = deriveTaskSignature({ prompt: text, streaming: false });
      tasks.set(taskKey, {
        schemaVersion: TASK_ROW_SCHEMA,
        dataset,
        split,
        taskIndex,
        taskSignature: sig,
      });
    }
  }
  filesParsed++;
}

if (tarball) {
  for await (const entry of tarEntries(tarball)) {
    const name = entry.name;
    if (!name.endsWith(".json")) continue;
    if (!/(^|\/)bench-release\//.test(name)) continue;
    let parsed;
    try {
      parsed = JSON.parse(entry.data.toString("utf8"));
    } catch {
      malformedFiles++;
      continue;
    }
    processFile(name, parsed);
  }
} else if (dir) {
  const root = resolve(dir);
  for await (const file of walkDirFiles(root)) {
    let parsed;
    try {
      const raw = await readFile(file, "utf8");
      parsed = JSON.parse(raw);
    } catch {
      malformedFiles++;
      continue;
    }
    processFile(file.slice(root.length), parsed);
  }
}

// ---- write outputs ----
const writeJsonl = async (path, items) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, items.map((x) => JSON.stringify(x)).join("\n") + (items.length ? "\n" : ""), "utf8");
};

if (outPath) await writeJsonl(outPath, rows);
if (tasksOutPath) await writeJsonl(tasksOutPath, [...tasks.values()]);

const datasetsSummary = {};
for (const [key, ds] of [...datasetStats.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const taskCount = ds.taskIndices.size;
  const completeModels = [];
  const incompleteModels = {};
  for (const [model, indices] of [...ds.models.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (indices.size === taskCount) completeModels.push(model);
    else incompleteModels[model] = taskCount - indices.size;
  }
  datasetsSummary[key] = {
    dataset: ds.dataset,
    split: ds.split,
    tasks: taskCount,
    models: ds.models.size,
    completeModels,
    incompleteModels,
    scoreTypes: ds.scoreTypes,
    costTotal: Number(ds.costTotal.toFixed(6)),
  };
}

const modelSummary = {};
for (const [model, ms] of [...modelStats.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  modelSummary[model] = {
    rows: ms.rows,
    datasets: ms.datasets.size,
    costTotal: Number(ms.costTotal.toFixed(6)),
    meanScore: ms.scoreN > 0 ? Number((ms.scoreSum / ms.scoreN).toFixed(6)) : null,
  };
}

const summary = {
  schemaVersion: SCHEMA_VERSION,
  source: tarball
    ? tarball
    : dir,
  privacy:
    "outcome table contains only dataset/split/model/taskIndex/score/cost/token counts; prompts, predictions, raw outputs, origin_query and ground_truth are never written or printed",
  filesParsed,
  filesSkipped,
  malformedFiles,
  recordsSeen,
  outcomeRows: rows.length,
  tasks: tasks.size,
  datasets: new Set([...datasetStats.values()].map((d) => d.dataset)).size,
  models: modelStats.size,
  datasetsSummary,
  modelSummary,
};

if (summaryPath) {
  await mkdir(dirname(summaryPath), { recursive: true });
  await writeFile(summaryPath, JSON.stringify(summary, null, pretty ? 2 : 0) + "\n", "utf8");
}

console.log(
  JSON.stringify(
    {
      schemaVersion: SCHEMA_VERSION,
      filesParsed,
      malformedFiles,
      recordsSeen,
      outcomeRows: rows.length,
      tasks: tasks.size,
      datasets: summary.datasets,
      models: summary.models,
      outputs: {
        outcomes: outPath || null,
        tasks: tasksOutPath || null,
        summary: summaryPath || null,
      },
    },
    null,
    pretty ? 2 : 0
  )
);
