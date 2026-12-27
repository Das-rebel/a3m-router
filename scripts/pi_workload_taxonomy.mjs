#!/usr/bin/env node
/**
 * Pi historical workload taxonomy (A3M PWE-1, Experiment A).
 *
 * Classifies each active-branch user message into a task family and reports
 * AGGREGATE metrics per family: turns, tokens, Pi-reported cost, tool calls,
 * tool errors, stop reasons, models and projects.
 *
 * Privacy: classification happens locally; prompts/responses are never
 * printed or written. Only family aggregates and sanitised model/tool names
 * are emitted.
 *
 * Branch handling: only the active branch (ancestor chain of the last JSONL
 * row) is counted, so abandoned branches do not inflate the workload.
 *
 * Usage:
 *   node scripts/pi_workload_taxonomy.mjs [--dir <sessions-dir>] [--out <file.json>] [--pretty]
 *   npm run pi:taxonomy
 */

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { homedir } from "node:os";

const SCHEMA_VERSION = "pi-taxonomy-v1";
const NAME_RE = /^[A-Za-z0-9_.:@/-]{1,120}$/;

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: node scripts/pi_workload_taxonomy.mjs [--dir <sessions-dir>] [--out <file.json>] [--pretty]"
  );
  process.exit(0);
}
const root = argValue("--dir") || join(homedir(), ".pi", "agent", "sessions");
const outPath = argValue("--out");
const pretty = args.includes("--pretty");

function safeName(value, fallback = "unknown") {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v || v.length > 120) return fallback;
  return NAME_RE.test(v) ? v : fallback;
}

function bump(obj, key) {
  obj[key] = (obj[key] || 0) + 1;
}

function asNumber(v) {
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}

/**
 * Task families (priority order is the tie-break). Each regex counts once
 * toward that family's score; the highest score wins, 0 -> `other`.
 */
export const TAXONOMY_RULES = [
  {
    name: "bug_diagnosis",
    patterns: [
      /\b(bug|bugs|error|errors|exception|traceback|crash|crashes|crashed|failing|failure|failures|debug|debugging|diagnose|regression|broken)\b/i,
      /\bwhy (does|is|did|are)\b.{0,80}\b(fail|fails|failing|broken|wrong|error)\b/i,
    ],
  },
  {
    name: "testing_ci",
    patterns: [
      /\b(vitest|jest|pytest|unit tests?|integration tests?|test suite|test files?|coverage|github actions|workflow|ci)\b/i,
      /\b(assert|assertion|expect|mock|mocks)\b/i,
    ],
  },
  {
    name: "implementation",
    patterns: [
      /\b(implement|add|build|create|refactor|wire|integrate|write|modify|update|patch|code|function|class|component|endpoint|module|export|import)\b/i,
    ],
  },
  {
    name: "repo_exploration",
    patterns: [
      /\b(repo|repository|codebase|inspect|explore|where is|find|search|grep|locate|list files|tree|symbol|callers|how does this)\b/i,
    ],
  },
  {
    name: "architecture_design",
    patterns: [
      /\b(architecture|architectural|design|plan|trade-?offs?|schema|contract|interface|structure|adr|decision record)\b/i,
    ],
  },
  {
    name: "documentation",
    patterns: [
      /\b(docs?|readme|documentation|changelog|write-up|writeup|report|comment|explain)\b/i,
    ],
  },
  {
    name: "research_analysis",
    patterns: [
      /\b(research|analy[sz]e|analysis|compare|comparison|evaluate|evaluation|investigate|benchmark|paper|study|dataset|survey)\b/i,
    ],
  },
  {
    name: "operations_scripting",
    patterns: [
      /\b(deploy|install|docker|kubernetes|k8s|cron|launchd|bash|shell|script|ssh|server|droplet|release|publish|git push|permissions?|systemd|nginx)\b/i,
    ],
  },
];

export function classifyTask(text) {
  const s = typeof text === "string" ? text : "";
  let best = null;
  let bestScore = 0;
  for (const family of TAXONOMY_RULES) {
    let score = 0;
    for (const re of family.patterns) {
      if (re.test(s)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      best = family.name;
    }
  }
  return best || "other";
}

function userText(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

const CONTROL_MESSAGE_RE =
  /^(continue|contnue|cont\.?|proceed|go on|next|yes|no|ok|okay|done|retry|recheck|test|test it|say ok|say hi|hi|hello|\d+)[\s.!?]*$/i;

function freshFamily(name) {
  return {
    name,
    userMessages: 0,
    controlMessages: 0,
    assistantTurns: 0,
    sessions: new Set(),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    reportedCost: 0,
    toolCalls: {},
    toolCallTotal: 0,
    toolErrors: 0,
    stopReasons: {},
    models: {},
    projects: {},
  };
}

const families = new Map();
function family(name) {
  if (!families.has(name)) families.set(name, freshFamily(name));
  return families.get(name);
}

const totals = {
  sessionFiles: 0,
  malformedLines: 0,
  activeUserMessages: 0,
  activeControlMessages: 0,
  activeAssistantTurns: 0,
  activeToolResults: 0,
  activeToolErrors: 0,
  activeInputTokens: 0,
  activeOutputTokens: 0,
  activeReportedCost: 0,
  otherUserMessages: 0,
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

    // Active branch in root -> leaf order.
    const byId = new Map();
    for (const r of rows) if (r && typeof r.id === "string") byId.set(r.id, r);
    const chain = [];
    let cursor = rows[rows.length - 1]?.id;
    const seen = new Set();
    while (cursor && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      chain.push(byId.get(cursor));
      cursor = byId.get(cursor).parentId;
    }
    chain.reverse();

    let project = "unknown";
    for (const r of rows) {
      if (r?.type === "session" && typeof r.cwd === "string" && r.cwd) {
        project = safeName(basename(r.cwd), "unknown");
        break;
      }
    }

    let currentFamily = "other";
    for (const row of chain) {
      if (row?.type !== "message") continue;
      const msg = row.message || {};
      const role = msg.role || "unknown";

      if (role === "user") {
        const text = userText(msg);
        const trimmed = text.trim();
        // Short control replies ("continue", "yes", "ok", ...) continue the
        // current task family instead of starting a new one.
        if (trimmed.length <= 24 && CONTROL_MESSAGE_RE.test(trimmed)) {
          const ctrlFamily = family(currentFamily);
          ctrlFamily.controlMessages++;
          totals.activeControlMessages++;
          continue;
        }
        let fam = classifyTask(text);
        // Short follow-ups ("check", "reply", "use the browser", "rethink"...)
        // without a family keyword continue the current task instead of
        // being treated as a new unrelated task.
        if (fam === "other" && trimmed.length < 80 && currentFamily !== "other") {
          fam = currentFamily;
        }
        currentFamily = fam;
        const f = family(currentFamily);
        f.userMessages++;
        f.sessions.add(path);
        bump(f.projects, project);
        totals.activeUserMessages++;
        if (currentFamily === "other") totals.otherUserMessages++;
        continue;
      }

      if (role === "assistant") {
        const f = family(currentFamily);
        f.assistantTurns++;
        const usage = msg.usage || {};
        const input = asNumber(usage.input);
        const output = asNumber(usage.output);
        const cacheRead = asNumber(usage.cacheRead);
        const cacheWrite = asNumber(usage.cacheWrite);
        const reasoning = asNumber(usage.reasoning);
        const cost = asNumber(usage?.cost?.total);
        f.inputTokens += input;
        f.outputTokens += output;
        f.cacheReadTokens += cacheRead;
        f.cacheWriteTokens += cacheWrite;
        f.reasoningTokens += reasoning;
        f.reportedCost += cost;
        totals.activeAssistantTurns++;
        totals.activeInputTokens += input;
        totals.activeOutputTokens += output;
        totals.activeReportedCost += cost;

        bump(f.stopReasons, safeName(msg.stopReason, "unknown"));
        bump(f.models, `${safeName(msg.provider)}/${safeName(msg.model)}`);
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block && block.type === "toolCall") {
              const tool = safeName(block.name, "(malformed)");
              bump(f.toolCalls, tool);
              f.toolCallTotal++;
            }
          }
        }
        continue;
      }

      if (role === "toolResult") {
        totals.activeToolResults++;
        if (msg.isError) {
          totals.activeToolErrors++;
          family(currentFamily).toolErrors++;
        }
      }
    }
  }
}

function ranked(map, limit = 12) {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

await walk(root);

const outFamilies = [...families.values()]
  .map((f) => ({
    name: f.name,
    userMessages: f.userMessages,
    controlMessages: f.controlMessages,
    assistantTurns: f.assistantTurns,
    sessions: f.sessions.size,
    inputTokens: f.inputTokens,
    outputTokens: f.outputTokens,
    cacheReadTokens: f.cacheReadTokens,
    cacheWriteTokens: f.cacheWriteTokens,
    reasoningTokens: f.reasoningTokens,
    reportedCost: f.reportedCost,
    costPerAssistantTurn: f.assistantTurns > 0 ? f.reportedCost / f.assistantTurns : 0,
    toolCallTotal: f.toolCallTotal,
    toolCalls: f.toolCalls,
    topToolCalls: ranked(f.toolCalls, 10),
    toolErrors: f.toolErrors,
    stopReasons: f.stopReasons,
    models: f.models,
    topModels: ranked(f.models, 10),
    projects: f.projects,
  }))
  .sort((a, b) => b.assistantTurns - a.assistantTurns || a.name.localeCompare(b.name));

const result = {
  schemaVersion: SCHEMA_VERSION,
  source: root.replace(homedir(), "~"),
  privacy:
    "local classification only; prompts, responses, tool arguments and shell output are never printed or written",
  generatedAt: new Date().toISOString(),
  classificationRules: TAXONOMY_RULES.map((f) => ({
    name: f.name,
    patterns: f.patterns.map((r) => r.source),
  })),
  totals: {
    ...totals,
    classifiedShare:
      totals.activeUserMessages > 0
        ? (totals.activeUserMessages - totals.otherUserMessages) / totals.activeUserMessages
        : 0,
  },
  families: outFamilies,
};

const json = JSON.stringify(result, null, pretty ? 2 : 0);
if (outPath) {
  await writeFile(outPath, json + "\n", "utf8");
  console.log(`Written: ${outPath}`);
}

console.log(`Pi workload taxonomy (${result.schemaVersion}) from ${result.source}`);
console.log(
  `Sessions=${result.totals.sessionFiles}, userMessages=${result.totals.activeUserMessages}, assistantTurns=${result.totals.activeAssistantTurns}, reportedCost=$${result.totals.activeReportedCost.toFixed(2)}, classifiedShare=${(result.totals.classifiedShare * 100).toFixed(1)}%`
);
console.log("");
console.log("family                userMsgs  turns   cost$    cost/turn  toolCalls  toolErr  top model");
for (const f of outFamilies) {
  console.log(
    `${f.name.padEnd(20)} ${String(f.userMessages).padStart(8)}  ${String(f.assistantTurns).padStart(6)}  ${f.reportedCost.toFixed(2).padStart(7)}  ${f.costPerAssistantTurn.toFixed(4).padStart(9)}  ${String(f.toolCallTotal).padStart(9)}  ${String(f.toolErrors).padStart(7)}  ${f.topModels[0]?.key || "-"}`
  );
}
