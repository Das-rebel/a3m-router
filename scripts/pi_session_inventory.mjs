#!/usr/bin/env node
/**
 * Read-only Pi session inventory (A3M PWE-1 deliverable 1).
 *
 * Scans Pi's JSONL session tree (default ~/.pi/agent/sessions) and reports
 * AGGREGATE metadata only. It never prints or writes prompts, responses,
 * tool arguments, shell output, file contents or credentials.
 *
 * Usage:
 *   node scripts/pi_session_inventory.mjs [--dir <sessions-dir>] [--out <file.json>] [--pretty]
 *   npm run pi:inventory
 *
 * Branch handling:
 *   Pi stores a tree (entries have `id`/`parentId`). The last row of each file
 *   is the active leaf; following `parentId` back to the root gives the active
 *   branch. Totals are reported both for the active branch and for ALL
 *   persisted rows (which include abandoned branches), because counting every
 *   branch as a separate task would inflate benchmark numbers.
 *
 * Out-of-band usage:
 *   `type:"usage"` rows (e.g. context-prune summarizer calls) are reported
 *   separately and NOT folded into assistant turns, so they cannot double count.
 */

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { homedir } from "node:os";

const SCHEMA_VERSION = "pi-session-inventory-v1";
const NAME_RE = /^[A-Za-z0-9_.:@/-]{1,120}$/;

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: node scripts/pi_session_inventory.mjs [--dir <sessions-dir>] [--out <file.json>] [--pretty]"
  );
  process.exit(0);
}
const root = argValue("--dir") || join(homedir(), ".pi", "agent", "sessions");
const outPath = argValue("--out");
const pretty = args.includes("--pretty");

/** Sanitise any name that ends up as an aggregate key (never emit free text). */
function safeName(value, fallback = "(malformed)") {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v || v.length > 120) return fallback;
  return NAME_RE.test(v) ? v : fallback;
}

function bump(obj, key) {
  obj[key] = (obj[key] || 0) + 1;
}

function freshBucket() {
  return {
    messageRoles: {},
    providersModels: {},
    toolCalls: {},
    stopReasons: {},
    toolErrors: 0,
    bashToolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedCost: 0,
    projects: {},
    sessions: 0,
  };
}

function addMessage(bucket, msg) {
  const role = typeof msg?.role === "string" ? msg.role : "unknown";
  bump(bucket.messageRoles, role);

  if (role === "assistant") {
    const provider = safeName(msg.provider, "unknown");
    const model = safeName(msg.model, "unknown");
    bump(bucket.providersModels, `${provider}/${model}`);

    const usage = msg.usage || {};
    bucket.inputTokens += Number(usage.input) || 0;
    bucket.outputTokens += Number(usage.output) || 0;
    bucket.cacheReadTokens += Number(usage.cacheRead) || 0;
    bucket.cacheWriteTokens += Number(usage.cacheWrite) || 0;
    bucket.reportedCost += Number(usage?.cost?.total) || 0;

    bump(bucket.stopReasons, safeName(msg.stopReason, "unknown"));

    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && block.type === "toolCall") {
          const name = safeName(block.name, "(malformed)");
          bump(bucket.toolCalls, name);
          if (name === "bash") bucket.bashToolCalls++;
        }
      }
    }
  }

  if (role === "toolResult" && msg.isError) {
    bucket.toolErrors++;
  }
}

function asNumber(v) {
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}

const totals = {
  sessionFiles: 0,
  malformedLines: 0,
  rowTypes: {},
  activeBranch: freshBucket(),
  allPersistedRows: freshBucket(),
  outOfBandUsage: {
    rows: 0,
    byKind: {},
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedCost: 0,
  },
};

async function walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(path);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;

    let raw;
    try {
      raw = await readFile(path, "utf8");
    } catch {
      continue;
    }
    totals.sessionFiles++;

    const rows = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        totals.malformedLines++;
        continue;
      }
      rows.push(row);
    }
    if (rows.length === 0) continue;

    // Active branch: walk from the last row (active leaf) through parentId.
    const byId = new Map();
    for (const r of rows) if (r && typeof r.id === "string") byId.set(r.id, r);
    const activeIds = new Set();
    let cursor = rows[rows.length - 1]?.id;
    while (cursor && byId.has(cursor) && !activeIds.has(cursor)) {
      activeIds.add(cursor);
      cursor = byId.get(cursor).parentId;
    }

    // Project label from the session header (cwd basename), privacy-safe.
    let project = "unknown";
    for (const r of rows) {
      if (r?.type === "session" && typeof r.cwd === "string" && r.cwd) {
        project = safeName(basename(r.cwd), "unknown");
        break;
      }
    }
    bump(totals.activeBranch.projects, project);
    bump(totals.allPersistedRows.projects, project);
    totals.activeBranch.sessions++;
    totals.allPersistedRows.sessions++;

    for (const row of rows) {
      const type = safeName(row?.type, "unknown");
      bump(totals.rowTypes, type);

      if (row?.type === "usage") {
        totals.outOfBandUsage.rows++;
        bump(totals.outOfBandUsage.byKind, safeName(row.kind, "unknown"));
        const u = row.usage || {};
        totals.outOfBandUsage.inputTokens += asNumber(u.input);
        totals.outOfBandUsage.outputTokens += asNumber(u.output);
        totals.outOfBandUsage.cacheReadTokens += asNumber(u.cacheRead);
        totals.outOfBandUsage.cacheWriteTokens += asNumber(u.cacheWrite);
        totals.outOfBandUsage.reportedCost += asNumber(u?.cost?.total);
        continue;
      }

      if (row?.type !== "message") continue;
      addMessage(totals.allPersistedRows, row.message);
      if (activeIds.has(row.id)) {
        addMessage(totals.activeBranch, row.message);
      }
    }
  }
}

function ranked(map, limit = 25) {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

await walk(root);

const result = {
  schemaVersion: SCHEMA_VERSION,
  source: root.replace(homedir(), "~"),
  privacy:
    "aggregate metadata only; prompts, responses, tool arguments, shell output and file contents are never printed or written",
  generatedAt: new Date().toISOString(),
  sessionFiles: totals.sessionFiles,
  malformedLines: totals.malformedLines,
  rowTypes: totals.rowTypes,
  activeBranch: {
    note: "ancestor chain from each session's active leaf (last JSONL row)",
    sessions: totals.activeBranch.sessions,
    messageRoles: totals.activeBranch.messageRoles,
    providersModels: totals.activeBranch.providersModels,
    topProvidersModels: ranked(totals.activeBranch.providersModels, 20),
    toolCalls: totals.activeBranch.toolCalls,
    topToolCalls: ranked(totals.activeBranch.toolCalls, 20),
    stopReasons: totals.activeBranch.stopReasons,
    toolErrors: totals.activeBranch.toolErrors,
    bashToolCalls: totals.activeBranch.bashToolCalls,
    inputTokens: totals.activeBranch.inputTokens,
    outputTokens: totals.activeBranch.outputTokens,
    cacheReadTokens: totals.activeBranch.cacheReadTokens,
    cacheWriteTokens: totals.activeBranch.cacheWriteTokens,
    reportedCost: totals.activeBranch.reportedCost,
    projects: totals.activeBranch.projects,
  },
  allPersistedRows: {
    note: "includes abandoned branches; not a count of completed tasks",
    sessions: totals.allPersistedRows.sessions,
    messageRoles: totals.allPersistedRows.messageRoles,
    providersModels: totals.allPersistedRows.providersModels,
    topProvidersModels: ranked(totals.allPersistedRows.providersModels, 20),
    toolCalls: totals.allPersistedRows.toolCalls,
    stopReasons: totals.allPersistedRows.stopReasons,
    toolErrors: totals.allPersistedRows.toolErrors,
    bashToolCalls: totals.allPersistedRows.bashToolCalls,
    inputTokens: totals.allPersistedRows.inputTokens,
    outputTokens: totals.allPersistedRows.outputTokens,
    cacheReadTokens: totals.allPersistedRows.cacheReadTokens,
    cacheWriteTokens: totals.allPersistedRows.cacheWriteTokens,
    reportedCost: totals.allPersistedRows.reportedCost,
  },
  outOfBandUsage: totals.outOfBandUsage,
};

const json = JSON.stringify(result, null, pretty ? 2 : 0);
if (outPath) {
  await writeFile(outPath, json + "\n", "utf8");
  console.log(`Written: ${outPath}`);
}

// Compact human summary (no prompt content).
const ab = result.activeBranch;
console.log(`Pi session inventory (${result.schemaVersion}) from ${result.source}`);
console.log(`Session files: ${result.sessionFiles}, malformed lines: ${result.malformedLines}`);
console.log(
  `Active branch: ${ab.sessions} sessions, assistant turns=${ab.messageRoles.assistant || 0}, user messages=${ab.messageRoles.user || 0}, tool results=${ab.messageRoles.toolResult || 0}`
);
console.log(
  `Tokens (active branch): input=${ab.inputTokens}, output=${ab.outputTokens}, cacheRead=${ab.cacheReadTokens}, cacheWrite=${ab.cacheWriteTokens}; Pi-reported cost=$${ab.reportedCost.toFixed(2)}`
);
console.log(
  `Tool calls (active branch): ${Object.values(ab.toolCalls).reduce((a, b) => a + b, 0)}; tool errors: ${ab.toolErrors}; bash tool calls: ${ab.bashToolCalls}`
);
console.log(
  `Out-of-band usage rows: ${result.outOfBandUsage.rows} (cost $${result.outOfBandUsage.reportedCost.toFixed(2)})`
);
console.log("Top models (active branch):");
for (const { key, count } of ab.topProvidersModels.slice(0, 12)) {
  console.log(`  ${count.toString().padStart(6)}  ${key}`);
}
console.log("Top tools (active branch):");
for (const { key, count } of ab.topToolCalls.slice(0, 12)) {
  console.log(`  ${count.toString().padStart(6)}  ${key}`);
}
console.log("Stop reasons (active branch):", JSON.stringify(ab.stopReasons));
