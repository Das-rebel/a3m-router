#!/usr/bin/env node
/**
 * PWE-1 deliverable 7: incremental feedback loop from Pi CLI sessions into A3M
 * durable memory.
 *
 * Thin wrapper around scripts/pi_history_adapter.mjs:
 * - requires an explicit --memory-dir (or A3M_MEMORY_DIR) so it never writes to
 *   the user's default memory by accident; the first full-history import can be
 *   large;
 * - stores a watermark at <memory-dir>/pi-feedback-watermark.json
 *   (size + mtime per session file) so unchanged sessions are skipped;
 * - re-running after the watermark is lost is still idempotent because request /
 *   attempt / event ids are deterministic;
 * - reports durable memory totals after the import.
 *
 * Privacy: no prompt, response, thinking, tool argument/result, shell output or
 * error message is ever stored.
 *
 * Usage:
 *   node scripts/pi_feedback_import.mjs --memory-dir <dir> \
 *      [--dir <pi-sessions>] [--backend auto|sqlite|jsonl] [--watermark <file>] \
 *      [--limit-sessions N] [--limit-turns N] [--force] [--summary <file>] \
 *      [--json] [--pretty]
 *   npm run pi:import -- --memory-dir ~/.a3m-router/memory
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCHEMA_VERSION = "pi-feedback-import-v1";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADAPTER = join(REPO_ROOT, "scripts", "pi_history_adapter.mjs");

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: node scripts/pi_feedback_import.mjs --memory-dir <dir> [--dir <pi-sessions>] [--backend auto|sqlite|jsonl] [--watermark <file>] [--limit-sessions N] [--limit-turns N] [--force] [--summary <file>] [--json] [--pretty]"
  );
  process.exit(0);
}

const pretty = args.includes("--pretty");
const jsonOut = args.includes("--json");
const force = args.includes("--force");
const memoryDir = argValue("--memory-dir") || process.env.A3M_MEMORY_DIR;
const sessionsDir = argValue("--dir");
const backend = argValue("--backend") || process.env.A3M_MEMORY_BACKEND || "auto";
const watermarkPath =
  argValue("--watermark") || (memoryDir ? join(memoryDir, "pi-feedback-watermark.json") : undefined);
const limitSessions = argValue("--limit-sessions");
const limitTurns = argValue("--limit-turns");
const summaryPath = argValue("--summary");

if (!memoryDir) {
  console.error(
    "Refusing to run without an explicit memory directory.\n" +
      "Pass --memory-dir <dir> (or set A3M_MEMORY_DIR). Example:\n" +
      "  npm run pi:import -- --memory-dir ~/.a3m-router/memory"
  );
  process.exit(2);
}

mkdirSync(memoryDir, { recursive: true });
const tmpDir = mkdtempSync(join(tmpdir(), "pi-feedback-"));
const adapterSummaryPath = join(tmpDir, "adapter-summary.json");

const adapterArgs = [
  ADAPTER,
  "--memory-dir",
  memoryDir,
  "--backend",
  backend,
  "--watermark",
  watermarkPath,
  "--summary",
  adapterSummaryPath,
  "--pretty",
];
if (sessionsDir) adapterArgs.push("--dir", sessionsDir);
if (limitSessions) adapterArgs.push("--limit-sessions", limitSessions);
if (limitTurns) adapterArgs.push("--limit-turns", limitTurns);
if (force) adapterArgs.push("--force");

let adapterSummary;
try {
  execFileSync(process.execPath, adapterArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  adapterSummary = JSON.parse(readFileSync(adapterSummaryPath, "utf8"));
} catch (err) {
  const stderr = err?.stderr ? String(err.stderr) : "";
  console.error(`Pi feedback import failed: ${err?.message || err}`);
  if (stderr) console.error(stderr.slice(0, 2000));
  rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
}
rmSync(tmpDir, { recursive: true, force: true });

// Report durable memory totals after the import.
let durableTotals;
try {
  const durable = await import(
    pathToFileURL(join(REPO_ROOT, "dist", "learning", "durableMemory.js")).href
  );
  const store = durable.createMemoryStore({
    dir: memoryDir,
    prefer: backend === "sqlite" || backend === "jsonl" ? backend : "auto",
  });
  durableTotals = {
    requests: store.countRequests(),
    attempts: store.countAttempts(),
    events: store.all().length,
    storeKind: store.kind,
  };
  store.close();
} catch (err) {
  console.error(
    `Import finished but could not read durable memory totals: ${err?.message || err}`
  );
  process.exit(1);
}

const result = {
  schemaVersion: SCHEMA_VERSION,
  generatedAt: new Date().toISOString(),
  memoryDir,
  backend,
  watermarkPath,
  adapter: {
    source: adapterSummary.source,
    sessionsProcessed: adapterSummary.sessionsScanned,
    sessionsSkippedUnchanged: adapterSummary.sessionsSkippedUnchanged,
    workflows: adapterSummary.workflows,
    turnsImported: adapterSummary.turns,
    turnsWithVerification: adapterSummary.turnsWithVerification,
    verificationOutcomes: adapterSummary.verificationOutcomes,
    transportOutcomes: adapterSummary.transportOutcomes,
    usability: adapterSummary.usability,
    toolCallsTotal: adapterSummary.toolCallsTotal,
    toolErrorsTotal: adapterSummary.toolErrorsTotal,
    reportedCost: adapterSummary.reportedCost,
    workflowOutcome: adapterSummary.workflowOutcome,
    workflowOutcomeNote: adapterSummary.workflowOutcomeNote,
    privacy: adapterSummary.privacy,
  },
  durableMemory: durableTotals,
};

const text = JSON.stringify(result, null, pretty ? 2 : 0);
if (summaryPath) {
  mkdirSync(dirname(summaryPath), { recursive: true });
  writeFileSync(summaryPath, text + "\n", "utf8");
}

if (jsonOut) {
  console.log(text);
} else {
  console.log(`Pi feedback import -> ${memoryDir}`);
  console.log(
    `Sessions processed: ${result.adapter.sessionsProcessed}, skipped unchanged: ${result.adapter.sessionsSkippedUnchanged}`
  );
  console.log(
    `Turns imported: ${result.adapter.turnsImported}, turns with deterministic verification: ${result.adapter.turnsWithVerification}`
  );
  console.log(
    `Durable memory totals: requests=${durableTotals.requests}, attempts=${durableTotals.attempts}, events=${durableTotals.events} (${durableTotals.storeKind})`
  );
  console.log(`Watermark: ${watermarkPath}`);
}
process.exit(0);
