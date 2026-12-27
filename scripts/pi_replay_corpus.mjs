#!/usr/bin/env node
/**
 * Reproducible Pi replay corpus builder (A3M PWE-1 deliverable 4).
 *
 * Scans Pi session trees, reconstructs each session's ACTIVE branch, segments
 * it into tasks (a substantive user message + following assistant/tool turns),
 * and records privacy-safe provenance per task:
 *
 * - task signature (derived features + SHA-256 fingerprint; never the prompt),
 * - project basename and repository snapshot (git toplevel basename + commit at
 *   task time via `git rev-list -1 --before=<timestamp> HEAD`),
 * - observed acceptance-command kinds derived in memory from bash tool-call
 *   commands (tests / build / lint / typecheck) and whether those commands
 *   errored,
 * - turn/tool counts, models, stop reasons.
 *
 * It NEVER prints or writes: prompt text, command text, command output, file
 * contents, tool arguments, tool results, thinking blocks or credentials.
 *
 * Reproducibility groups (provenance candidates, not proof of clean replay):
 * - reproducible: repository commit known AND an acceptance-command kind observed
 * - partially_reproducible: one of the two
 * - observational: neither
 *
 * Explicit approval is still required before any replay uses actual prompts or
 * repository contents; this tool does not emit them.
 *
 * Usage:
 *   node scripts/pi_replay_corpus.mjs [--dir <sessions>] [--out <corpus.jsonl>]
 *        [--summary <summary.json>] [--limit-sessions N] [--pretty]
 */

import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { createWriteStream, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join, basename } from "node:path";
import { homedir } from "node:os";

const SCHEMA_VERSION = "pi-replay-corpus-v1";
const SUMMARY_SCHEMA_VERSION = "pi-replay-corpus-summary-v1";
const NAME_RE = /^[A-Za-z0-9_.:@/-]{1,120}$/;

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: node scripts/pi_replay_corpus.mjs [--dir <sessions>] [--out <corpus.jsonl>] [--summary <summary.json>] [--limit-sessions N] [--pretty]"
  );
  process.exit(0);
}

const homeDir = argValue("--home") || homedir();
const sessionsRoot = argValue("--dir") || join(homeDir, ".pi", "agent", "sessions");
const outPath = argValue("--out");
const summaryPath = argValue("--summary");
const limitSessions = Number.parseInt(argValue("--limit-sessions") || "", 10);
const pretty = args.includes("--pretty");

const {
  deriveTaskSignature,
} = await import(
  new URL("../dist/learning/taskSignature.js", import.meta.url).href
);

const HOME_RE = new RegExp(
  "(?:" + homeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "|~)/([A-Za-z0-9._-]+)",
  "g"
);

/** Extract candidate project repo names referenced by a bash command (in memory only). */
function referencedGitRepos(command) {
  const names = [];
  if (typeof command !== "string") return names;
  HOME_RE.lastIndex = 0;
  let m;
  while ((m = HOME_RE.exec(command)) !== null) {
    const name = m[1];
    if (!name || name.startsWith(".")) continue;
    const full = join(homeDir, name);
    if (existsSync(join(full, ".git"))) names.push(name);
  }
  return names;
}

function safeName(value, fallback = "unknown") {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v || v.length > 120) return fallback;
  return NAME_RE.test(v) ? v : fallback;
}

function bump(obj, key) {
  obj[key] = (obj[key] || 0) + 1;
}

function sha256(s) {
  return createHash("sha256").update(s).digest("hex");
}

/** Pi timestamps may be epoch milliseconds (number) or ISO strings. */
function toIsoString(value) {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

const CONTROL_MESSAGE_RE =
  /^(continue|contnue|cont\.?|proceed|go on|next|yes|no|ok|okay|done|retry|recheck|test|test it|say ok|say hi|hi|hello|\d+)[\s.!?]*$/i;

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

// Acceptance command kinds are detected IN MEMORY from bash commands; the
// command text itself is never stored.
const ACCEPTANCE_PATTERNS = [
  ["tests", /\b(vitest|jest|pytest|npm test|npm run test|yarn test|pnpm test|cargo test|go test|make test|python3? -m pytest)\b/i],
  ["build", /\b(npm run build|yarn build|pnpm build|tsc\b|cargo build|go build|make\b)\b/i],
  ["lint", /\b(eslint|ruff|flake8|prettier|lint)\b/i],
  ["typecheck", /\b(tsc\b|mypy|pyright)\b/i],
];

function acceptanceKindsForCommand(command) {
  const text = typeof command === "string" ? command : "";
  const kinds = [];
  for (const [kind, re] of ACCEPTANCE_PATTERNS) {
    if (re.test(text)) kinds.push(kind);
  }
  return kinds;
}

// ---- git snapshot cache (never exposes prompt/repo contents) ----
const repoCache = new Map();
function repoInfoFor(cwd) {
  if (!cwd || typeof cwd !== "string") return null;
  if (repoCache.has(cwd)) return repoCache.get(cwd);
  let info = null;
  try {
    const top = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    if (top && top !== homeDir) {
      info = { root: top, name: safeName(basename(top), "unknown") };
    } else if (top === homeDir) {
      // Home directory is itself a git repo on this machine; not a project repo.
      info = { root: null, name: null, homeRepo: true };
    }
  } catch {
    info = null;
  }
  repoCache.set(cwd, info);
  return info;
}

const commitCache = new Map();
function commitAt(repoRoot, tsMs) {
  if (!repoRoot || !Number.isFinite(tsMs)) return null;
  const hour = new Date(tsMs).toISOString().slice(0, 13); // hour bucket
  const key = `${repoRoot}|${hour}`;
  if (commitCache.has(key)) return commitCache.get(key);
  let sha = null;
  try {
    sha =
      execFileSync(
        "git",
        ["-C", repoRoot, "rev-list", "-1", `--before=${new Date(tsMs).toISOString()}`, "HEAD"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }
      ).trim() || null;
  } catch {
    sha = null;
  }
  commitCache.set(key, sha);
  return sha;
}

const summary = {
  schemaVersion: SUMMARY_SCHEMA_VERSION,
  source: sessionsRoot.replace(homeDir, "~"),
  privacy:
    "metadata only: no prompts, commands, command output, file contents, tool arguments or tool results",
  explicitApprovalRequired:
    "Actual prompt text and repository contents are NOT included; any replay corpus must request explicit approval first.",
  sessionsScanned: 0,
  tasksTotal: 0,
  groups: { reproducible: 0, partially_reproducible: 0, observational: 0 },
  withRepoCommit: 0,
  withAcceptanceSignal: 0,
  withBoth: 0,
  homeRepoCwdSessions: 0,
  nonRepoCwdSessions: 0,
  repoSources: { session_cwd: 0, inferred_from_bash: 0, none: 0 },
  acceptanceKinds: {},
  repos: {},
  models: {},
};

let outStream = null;
if (outPath) {
  await mkdir(dirname(outPath), { recursive: true });
  outStream = createWriteStream(outPath, { flags: "w" });
}

async function walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (limitSessions > 0 && summary.sessionsScanned >= limitSessions) return;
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
    const rows = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        /* skip malformed */
      }
    }
    if (rows.length === 0) continue;
    summary.sessionsScanned++;

    // Active branch: ancestor chain from the active leaf (last row).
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

    let cwd = null;
    for (const r of rows) {
      if (r?.type === "session" && typeof r.cwd === "string" && r.cwd) {
        cwd = r.cwd;
        break;
      }
    }
    const project = safeName(cwd ? basename(cwd) : "unknown", "unknown");
    const repo = repoInfoFor(cwd);
    if (repo?.homeRepo) summary.homeRepoCwdSessions++;
    else if (!repo) summary.nonRepoCwdSessions++;

    const relPath = path.startsWith(sessionsRoot) ? path.slice(sessionsRoot.length) : path;
    const workflowId = `pi-${sha256(relPath).slice(0, 16)}`;

    // Tool result lookup by toolCallId (for bash error attribution).
    const resultByToolCallId = new Map();
    for (const r of chain) {
      if (r?.type === "message" && r.message?.role === "toolResult" && r.message?.toolCallId) {
        resultByToolCallId.set(r.message.toolCallId, r.message);
      }
    }

    let segment = null;
    let taskIndex = 0;
    const segments = [];

    const finalize = () => {
      if (segment && segment.assistantTurns > 0) segments.push(segment);
      segment = null;
    };

    for (const row of chain) {
      if (row?.type !== "message") continue;
      const msg = row.message || {};
      const role = msg.role || "unknown";

      if (role === "user") {
        const text = userText(msg);
        const trimmed = text.trim();
        if (!trimmed) continue;
        if (trimmed.length <= 24 && CONTROL_MESSAGE_RE.test(trimmed)) continue; // control reply continues the task
        finalize();
        taskIndex++;
        const ts = toIsoString(msg.timestamp ?? row.timestamp) || new Date().toISOString();
        segment = {
          taskIndex,
          userId: row.id,
          timestamp: ts,
          signature: deriveTaskSignature({ prompt: text, streaming: false }),
          assistantTurns: 0,
          toolCalls: 0,
          bashCommands: 0,
          bashErrors: 0,
          acceptanceKinds: new Set(),
          acceptanceCommands: 0,
          lastAcceptanceErrored: null,
          referencedRepos: {},
          stopReasons: {},
          models: {},
        };
        continue;
      }

      if (segment && role === "assistant") {
        segment.assistantTurns++;
        const key = `${safeName(msg.provider)}/${safeName(msg.model)}`;
        bump(segment.models, key);
        bump(segment.stopReasons, safeName(msg.stopReason, "unknown"));
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (!block || block.type !== "toolCall") continue;
            segment.toolCalls++;
            if (block.name === "bash") {
              segment.bashCommands++;
              for (const repoName of referencedGitRepos(block.arguments?.command)) {
                segment.referencedRepos[repoName] = (segment.referencedRepos[repoName] || 0) + 1;
              }
              const kinds = acceptanceKindsForCommand(block.arguments?.command);
              if (kinds.length > 0) {
                segment.acceptanceCommands++;
                for (const k of kinds) segment.acceptanceKinds.add(k);
                const tr = block.id ? resultByToolCallId.get(block.id) : null;
                if (tr) segment.lastAcceptanceErrored = !!tr.isError;
              }
            }
          }
        }
      }

      if (segment && role === "toolResult" && msg.toolName === "bash" && msg.isError) {
        segment.bashErrors++;
      }
    }
    finalize();

    for (const seg of segments) {
      summary.tasksTotal++;
      const tsMs = Date.parse(seg.timestamp);
      // Determine the repository for this task:
      // 1) the session cwd if it is a real project repo root (never the home repo);
      // 2) otherwise infer from git repo subdirectories referenced by bash commands
      //    (majority with at least 2 references, in memory only).
      let segRepo = repo?.root ? { root: repo.root, name: repo.name } : null;
      let repoSource = segRepo ? "session_cwd" : "none";
      if (!segRepo) {
        const refs = Object.entries(seg.referencedRepos).sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
        );
        if (refs.length > 0) {
          const [topName, topCount] = refs[0];
          const secondCount = refs[1]?.[1] ?? 0;
          if ((topCount >= 2 && topCount > secondCount) || (refs.length === 1 && topCount >= 1)) {
            const full = join(homeDir, topName);
            if (existsSync(join(full, ".git"))) {
              try {
                const top = execFileSync("git", ["-C", full, "rev-parse", "--show-toplevel"], {
                  encoding: "utf8",
                  stdio: ["ignore", "pipe", "ignore"],
                  timeout: 2000,
                }).trim();
                if (top && top !== homeDir) {
                  segRepo = { root: top, name: safeName(basename(top), "unknown") };
                  repoSource = "inferred_from_bash";
                }
              } catch {
                /* ignore */
              }
            }
          }
        }
      }
      summary.repoSources[repoSource]++;
      const commit = segRepo?.root ? commitAt(segRepo.root, Number.isFinite(tsMs) ? tsMs : Date.now()) : null;
      const acceptanceKinds = [...seg.acceptanceKinds].sort();
      const hasAcceptance = acceptanceKinds.length > 0;

      const group =
        commit && hasAcceptance
          ? "reproducible"
          : commit || hasAcceptance
            ? "partially_reproducible"
            : "observational";
      summary.groups[group]++;
      if (commit) summary.withRepoCommit++;
      if (hasAcceptance) summary.withAcceptanceSignal++;
      if (commit && hasAcceptance) summary.withBoth++;
      for (const k of acceptanceKinds) bump(summary.acceptanceKinds, k);
      for (const [m, n] of Object.entries(seg.models)) {
        summary.models[m] = (summary.models[m] || 0) + n;
      }
      if (segRepo?.name) {
        if (!summary.repos[segRepo.name]) {
          summary.repos[segRepo.name] = { tasks: 0, reproducible: 0, withCommit: 0 };
        }
        summary.repos[segRepo.name].tasks++;
        if (group === "reproducible") summary.repos[segRepo.name].reproducible++;
        if (commit) summary.repos[segRepo.name].withCommit++;
      }

      const sig = seg.signature;
      const record = {
        schemaVersion: SCHEMA_VERSION,
        taskId: `${workflowId}:t${seg.taskIndex}`,
        workflowId,
        group,
        project,
        repoRootBasename: segRepo?.name ?? null,
        repoCommit: commit,
        repoSource,
        taskSignature: {
          taskFingerprint: sig.taskFingerprint,
          intent: sig.intent,
          language: sig.language,
          taskNiche: sig.taskNiche,
          complexity: sig.complexity,
          riskClass: sig.riskClass,
          contextSizeTokens: sig.contextSizeTokens,
          outputContract: sig.outputContract,
          toolsRequired: sig.toolsRequired,
          executionMode: sig.executionMode,
        },
        assistantTurns: seg.assistantTurns,
        toolCalls: seg.toolCalls,
        bashCommands: seg.bashCommands,
        bashErrors: seg.bashErrors,
        acceptanceKinds,
        acceptanceCommands: seg.acceptanceCommands,
        lastAcceptanceErrored: seg.lastAcceptanceErrored,
        stopReasons: seg.stopReasons,
        models: seg.models,
        timestamp: seg.timestamp,
      };
      if (outStream) outStream.write(JSON.stringify(record) + "\n");
    }
  }
}

await walk(sessionsRoot);

if (outStream) {
  await new Promise((res) => outStream.end(res));
}

if (summaryPath) {
  await mkdir(dirname(summaryPath), { recursive: true });
  await writeFile(summaryPath, JSON.stringify(summary, null, pretty ? 2 : 0) + "\n", "utf8");
}

console.log(JSON.stringify(summary, null, pretty ? 2 : 0));
