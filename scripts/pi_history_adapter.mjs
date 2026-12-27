#!/usr/bin/env node
/**
 * Local, privacy-safe Pi history adapter (A3M PWE-1 deliverable 2).
 *
 * Converts Pi session JSONL trees into A3M-shaped observations:
 * - one `workflowId` per Pi session (many model requests -> one agent task),
 * - one `RequestRecord` + one `AttemptRecord` per assistant turn (the natural
 *   unit for A3M routing),
 * - optional versioned A3M LearningEvent emission (request_created,
 *   attempt_started, attempt_finished, response_received, verification_completed),
 * - optional direct write into a durable A3M memory directory (SQLite default,
 *   JSONL fallback).
 *
 * Privacy:
 * - Never stores or prints prompts, model responses, hidden `thinking` blocks,
 *   tool arguments, tool results, shell output, error messages or file contents.
 * - Task signature = <=TaskSignature> derived features + SHA-256 prompt fingerprint.
 * - Provider/model/tool names are sanitised; malformed values become `unknown`.
 * - Workflow id is a hash of the session file path (no absolute path stored).
 *
 * Honesty:
 * - A completed model turn is NOT a completed engineering task. The adapter
 *   never infers workflow success; workflow outcome is "unverified". Deterministic
 *   contract verification (JSON / tool-call envelope / truncation) is recorded
 *   with provenance `pi-session://contract/<name>` when it applies, and tool
 *   execution errors are counted separately.
 *
 * Usage:
 *   node scripts/pi_history_adapter.mjs [--dir <sessions-dir>] [--out <observations.jsonl>]
 *        [--memory-dir <a3m-memory-dir>] [--backend auto|sqlite|jsonl]
 *        [--limit-sessions N] [--limit-turns N] [--summary <summary.json>] [--pretty]
 *
 * Requires `npm run build` first (imports the canonical TS modules from dist/).
 */

import { readdir, readFile, writeFile, mkdir, stat, rename } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, basename, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distPath = (rel) => pathToFileURL(join(REPO_ROOT, "dist", rel)).href;

async function loadDist() {
  try {
    const [signature, verifier, durable] = await Promise.all([
      import(distPath("learning/taskSignature.js")),
      import(distPath("evaluation/gatewayVerifiers.js")),
      import(distPath("learning/durableMemory.js")),
    ]);
    return {
      deriveTaskSignature: signature.deriveTaskSignature,
      verifyGatewayResponse: verifier.verifyGatewayResponse,
      createMemoryStore: durable.createMemoryStore,
    };
  } catch (err) {
    console.error(
      "Cannot load dist/ modules. Run `npm run build` first.\n" + (err?.message || err)
    );
    process.exit(1);
  }
}

const SCHEMA_VERSION = "pi-history-adapter-v1";
const NAME_RE = /^[A-Za-z0-9_.:@/-]{1,120}$/;

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Usage: node scripts/pi_history_adapter.mjs [--dir <sessions-dir>] [--out <observations.jsonl>] [--memory-dir <dir>] [--backend auto|sqlite|jsonl] [--limit-sessions N] [--limit-turns N] [--summary <file.json>] [--pretty]"
  );
  process.exit(0);
}

const sessionsRoot = argValue("--dir") || join(homedir(), ".pi", "agent", "sessions");
const outPath = argValue("--out");
const memoryDir = argValue("--memory-dir");
const backend = argValue("--backend") || "auto";
const limitSessions = Number.parseInt(argValue("--limit-sessions") || "", 10);
const limitTurns = Number.parseInt(argValue("--limit-turns") || "", 10);
const summaryPath = argValue("--summary");
const watermarkPath = argValue("--watermark");
const force = args.includes("--force");
const pretty = args.includes("--pretty");

const { deriveTaskSignature, verifyGatewayResponse, createMemoryStore } = await loadDist();

function safeName(value, fallback = "unknown") {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  if (!v || v.length > 120) return fallback;
  return NAME_RE.test(v) ? v : fallback;
}

function bump(obj, key) {
  obj[key] = (obj[key] || 0) + 1;
}

function extractText(content) {
  // Only visible text blocks; hidden `thinking` blocks are deliberately excluded.
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function extractUserText(msg) {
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

function mapTransportOutcome(stopReason) {
  const r = String(stopReason || "").toLowerCase();
  if (r === "error") return { transportOutcome: "provider_error", failureClassification: "pi_stop_reason_error" };
  if (r === "aborted") return { transportOutcome: "cancelled", failureClassification: "pi_stop_reason_aborted" };
  if (r === "stop" || r === "tooluse" || r === "length") return { transportOutcome: "success" };
  return { transportOutcome: "unknown", failureClassification: "pi_stop_reason_unknown" };
}

function sha256(s) {
  return createHash("sha256").update(s).digest("hex");
}

/** Pi timestamps may be epoch milliseconds (number) or ISO strings. */
function toEpochMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

const summary = {
  schemaVersion: SCHEMA_VERSION,
  source: sessionsRoot.replace(homedir(), "~"),
  privacy:
    "aggregate/derived metadata only; prompts, responses, thinking, tool arguments, tool results, shell output and error messages are never stored or printed",
  workflowOutcome: "unverified",
  workflowOutcomeNote:
    "A completed model turn is not a completed task; the adapter never infers workflow success.",
  sessionsScanned: 0,
  sessionsSkippedUnchanged: 0,
  workflows: 0,
  turns: 0,
  turnsWithVerification: 0,
  verificationOutcomes: {},
  transportOutcomes: {},
  usability: {},
  stopReasons: {},
  toolCallsTotal: 0,
  toolErrorsTotal: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reportedCost: 0,
  candidates: {},
  projects: {},
  sessionsWithGit: 0,
  memory: null,
  watermark: watermarkPath ? { path: watermarkPath, entries: 0 } : null,
};

let watermark = null;
if (watermarkPath) {
  try {
    const parsed = JSON.parse(await readFile(watermarkPath, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
      watermark = parsed;
    }
  } catch {
    watermark = null;
  }
  if (!watermark) {
    watermark = { schemaVersion: "pi-feedback-watermark-v1", sessions: {}, lastRunAt: null };
  }
}

let memoryStore = null;
if (memoryDir) {
  await mkdir(memoryDir, { recursive: true });
  memoryStore = createMemoryStore({
    dir: memoryDir,
    prefer: backend === "sqlite" || backend === "jsonl" ? backend : "auto",
  });
  summary.memory = { dir: memoryDir, kind: memoryStore.kind, path: memoryStore.path };
}

let outStream = null;
if (outPath) {
  await mkdir(dirname(outPath), { recursive: true });
  outStream = createWriteStream(outPath, { flags: "w" });
}

function writeObservation(obs) {
  if (outStream) outStream.write(JSON.stringify(obs) + "\n");
}

function emitEvent(event) {
  if (!memoryStore) return;
  memoryStore.append(event);
}

let turnTotal = 0;
const limitReached = () => limitTurns > 0 && turnTotal >= limitTurns;

async function walk(dir) {
  if (limitReached()) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (limitReached()) return;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(path);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    if (limitSessions > 0 && summary.sessionsScanned >= limitSessions) return;

    const relPath = path.startsWith(sessionsRoot) ? path.slice(sessionsRoot.length) : path;
    const workflowId = `pi-${sha256(relPath).slice(0, 16)}`;

    let fileStat;
    try {
      fileStat = await stat(path);
    } catch {
      continue;
    }
    const prevWatermark = watermark?.sessions?.[workflowId];
    if (
      watermark &&
      !force &&
      prevWatermark &&
      prevWatermark.size === fileStat.size &&
      prevWatermark.mtimeMs === fileStat.mtimeMs
    ) {
      summary.sessionsSkippedUnchanged++;
      continue;
    }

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
        /* skip malformed line */
      }
    }
    if (rows.length === 0) continue;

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

    let project = "unknown";
    for (const r of rows) {
      if (r?.type === "session" && typeof r.cwd === "string" && r.cwd) {
        project = safeName(basename(r.cwd), "unknown");
        break;
      }
    }

    summary.sessionsScanned++;
    summary.workflows++;
    bump(summary.projects, project);

    // Index toolResult errors by parent assistant message id.
    const toolErrorByAssistantId = new Map();
    for (const r of chain) {
      if (r?.type === "message" && r.message?.role === "toolResult" && r.message?.isError) {
        const parent = r.parentId || "(none)";
        toolErrorByAssistantId.set(parent, (toolErrorByAssistantId.get(parent) || 0) + 1);
      }
    }

    let currentSignature = null;
    let turnIndex = 0;
    let prevTimestampMs = null;

    for (const row of chain) {
      if (limitReached()) break;
      if (row?.type !== "message") continue;
      const msg = row.message || {};
      const role = msg.role || "unknown";

      if (role === "user") {
        const text = extractUserText(msg);
        const trimmed = text.trim();
        const isControl = trimmed.length <= 24 && CONTROL_MESSAGE_RE.test(trimmed);
        // Short control replies ("continue", "yes", ...) continue the current task;
        // only substantive user messages derive a new task signature.
        if (!isControl) {
          currentSignature = deriveTaskSignature({ prompt: text, streaming: false });
        }
        const userMs = toEpochMs(msg.timestamp ?? row.timestamp);
        if (userMs != null) prevTimestampMs = userMs;
        continue;
      }

      if (role !== "assistant") {
        // toolResult (and other non-assistant) rows advance the latency clock so
        // assistant latency approximates time since the previous message.
        const rowMs = toEpochMs(msg.timestamp ?? row.timestamp);
        if (rowMs != null) prevTimestampMs = rowMs;
        continue;
      }

      turnTotal++;
      turnIndex++;

      if (!currentSignature) {
        // No user message seen yet: derivative signature from empty text (unknown task).
        currentSignature = deriveTaskSignature({ prompt: "", streaming: false });
      }

      const provider = safeName(msg.provider, "unknown");
      const model = safeName(msg.model, "unknown");
      const modelVersion = "unknown";
      const candidateId = `${provider}/${model}@${modelVersion}`;
      const requestId = `${workflowId}:r${turnIndex}`;
      const attemptId = `${requestId}:a1`;
      const tsMs = toEpochMs(msg.timestamp ?? row.timestamp);
      const timestamp = new Date(tsMs != null ? tsMs : Date.now()).toISOString();

      const content = extractText(msg.content);
      const toolCallBlocks = Array.isArray(msg.content)
        ? msg.content.filter((b) => b && b.type === "toolCall")
        : [];
      const toolCalls = toolCallBlocks.map((b) => ({
        type: "function",
        function: {
          name: safeName(b.name, "unknown"),
          arguments:
            typeof b.arguments === "string" ? b.arguments : JSON.stringify(b.arguments ?? {}),
        },
      }));

      const stopReason = safeName(msg.stopReason, "unknown");
      const { transportOutcome, failureClassification } = mapTransportOutcome(stopReason);
      const hasOutput = content.trim().length > 0 || toolCalls.length > 0;
      const responseUsability =
        transportOutcome === "success" ? (hasOutput ? "usable" : "empty") : undefined;

      const verification =
        responseUsability === "usable"
          ? verifyGatewayResponse({
              content,
              toolCalls,
              finishReason: stopReason,
              provenancePrefix: "pi-session",
            })
          : null;

      const usage = msg.usage || {};
      const inputTokens = Number(usage.input) || 0;
      const outputTokens = Number(usage.output) || 0;
      const cacheReadTokens = Number(usage.cacheRead) || 0;
      const cacheWriteTokens = Number(usage.cacheWrite) || 0;
      const actualCost =
        usage?.cost && Number.isFinite(Number(usage.cost.total)) && Number(usage.cost.total) >= 0
          ? Number(usage.cost.total)
          : undefined;

      const toolErrors = toolErrorByAssistantId.get(row.id) || 0;
      const latencyMs =
        prevTimestampMs != null && tsMs != null && Number.isFinite(prevTimestampMs) && Number.isFinite(tsMs)
          ? Math.max(0, tsMs - prevTimestampMs)
          : undefined;

      summary.turns++;
      summary.inputTokens += inputTokens;
      summary.outputTokens += outputTokens;
      summary.cacheReadTokens += cacheReadTokens;
      summary.cacheWriteTokens += cacheWriteTokens;
      summary.reportedCost += actualCost || 0;
      summary.toolCallsTotal += toolCallBlocks.length;
      summary.toolErrorsTotal += toolErrors;
      bump(summary.stopReasons, stopReason);
      bump(summary.transportOutcomes, transportOutcome);
      if (responseUsability) bump(summary.usability, responseUsability);
      bump(summary.candidates, candidateId);
      if (verification) {
        summary.turnsWithVerification++;
        bump(summary.verificationOutcomes, verification.outcome);
      }

      const sig = currentSignature;
      const executionContext = {
        source: "pi_session",
        workflowId,
        turnIndex,
        project,
        stopReason,
        toolCalls: toolCallBlocks.length,
        toolErrors,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        approvalOrAcceptance: "not_available",
        taskCompletion: "unverified",
      };

      const requestRecord = {
        schemaVersion: "episode-request-v1",
        requestId,
        workflowId,
        idempotencyKey: `${requestId}:pi`,
        taskSignature: sig,
        candidateSet: [candidateId],
        selectedCandidate: candidateId,
        decisionPolicyVersion: "pi-history-adapter-v1",
        routerVersion: "pi-history",
        decisionProvenance: { policy: "historical_observation", source: "pi_session" },
        executionContext,
        retentionClass: "default",
        expiresAt: null,
        timestamp,
      };

      const attemptRecord = {
        schemaVersion: "episode-attempt-v1",
        attemptId,
        requestId,
        attemptIndex: 1,
        retryCount: 0,
        candidateId,
        provider,
        model,
        modelVersion,
        fallbackUsed: false,
        transportOutcome,
        responseUsability,
        verification: verification || undefined,
        latencyMs,
        actualCost,
        failureClassification,
        timestamp,
        completedAt: timestamp,
      };

      writeObservation({
        schemaVersion: SCHEMA_VERSION,
        workflowId,
        requestId,
        attemptId,
        project,
        candidateId,
        provider,
        model,
        modelVersion,
        intent: sig.intent,
        language: sig.language,
        taskNiche: sig.taskNiche,
        complexity: sig.complexity,
        riskClass: sig.riskClass,
        contextSizeTokens: sig.contextSizeTokens,
        outputContract: sig.outputContract,
        toolsRequired: sig.toolsRequired,
        executionMode: sig.executionMode,
        taskFingerprint: sig.taskFingerprint,
        stopReason,
        transportOutcome,
        failureClassification,
        responseUsability,
        latencyMs,
        actualCostUsd: actualCost,
        toolCalls: toolCallBlocks.length,
        toolErrors,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        verification,
        timestamp,
      });

      if (memoryStore) {
        memoryStore.appendRequest(requestRecord);
        memoryStore.appendAttempt(attemptRecord);

        const baseEvent = {
          requestId,
          workflowId,
          eventSchemaVersion: "learning-event-v1",
          taskNiche: sig.taskNiche,
          featureSchemaVersion: sig.featureSchemaVersion,
          decisionPolicyVersion: "pi-history-adapter-v1",
          provider,
          model,
          modelVersion,
          executionMode: sig.executionMode,
          timestamp,
        };
        emitEvent({
          ...baseEvent,
          eventId: `${requestId}:request_created`,
          type: "request_created",
          candidateSet: [candidateId],
          selectedCandidate: candidateId,
        });
        const attemptEvent = { ...baseEvent, attemptId };
        emitEvent({
          ...attemptEvent,
          eventId: `${requestId}:attempt_started`,
          type: "attempt_started",
          attemptIndex: 1,
          fallbackUsed: false,
          evidenceStatus: "observed",
          evidenceType: "transport",
        });
        emitEvent({
          ...attemptEvent,
          eventId: `${requestId}:attempt_finished`,
          type: "attempt_finished",
          attemptIndex: 1,
          retryCount: 0,
          transportOutcome,
          responseUsability,
          latencyMs,
          actualCost,
          failureClassification,
          evidenceStatus: "observed",
          evidenceType: "transport",
        });
        if (responseUsability) {
          emitEvent({
            ...attemptEvent,
            eventId: `${requestId}:response_received`,
            type: "response_received",
            transportOutcome,
            responseUsability,
            evidenceStatus: "observed",
            evidenceType: "usability",
          });
        }
        if (verification) {
          emitEvent({
            ...attemptEvent,
            eventId: `${requestId}:verification_completed`,
            type: "verification_completed",
            taskOutcome: verification.outcome,
            verifierId: verification.verifierId,
            verifierVersion: verification.verifierVersion,
            verifierKind: verification.verifierKind,
            verifierScore: verification.verifierScore,
            verifierReliability: verification.verifierReliability,
            evidenceStatus: verification.evidenceStatus,
            evidenceType: "deterministic",
            evidenceProvenance: verification.evidenceProvenance,
            evidenceReferences: verification.evidenceReferences,
          });
        }
      }

      prevTimestampMs = tsMs != null ? tsMs : prevTimestampMs;
    }

    if (watermark) {
      watermark.sessions[workflowId] = {
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        updatedAt: new Date().toISOString(),
      };
    }
  }
}

await walk(sessionsRoot);

if (watermark) {
  watermark.lastRunAt = new Date().toISOString();
  await mkdir(dirname(watermarkPath), { recursive: true });
  const tmpPath = `${watermarkPath}.tmp`;
  await writeFile(tmpPath, JSON.stringify(watermark, null, pretty ? 2 : 0) + "\n", "utf8");
  await rename(tmpPath, watermarkPath);
  summary.watermark = { path: watermarkPath, entries: Object.keys(watermark.sessions).length };
}

if (outStream) {
  await new Promise((resolveStream) => outStream.end(resolveStream));
}
if (memoryStore) memoryStore.close();

summary.observedTurnNote =
  "one RequestRecord/AttemptRecord per assistant turn; workflowId groups turns into one Pi session";
summary.privacyNote =
  "No prompts, responses, thinking blocks, tool arguments, tool results, shell output or error messages are stored; task signatures use derived features + SHA-256 fingerprint only.";

const json = JSON.stringify(summary, null, pretty ? 2 : 0);
if (summaryPath) {
  await mkdir(dirname(summaryPath), { recursive: true });
  await writeFile(summaryPath, json + "\n", "utf8");
}

console.log(json);
