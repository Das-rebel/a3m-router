#!/usr/bin/env node
/**
 * distill.mjs — System 2 → System 1 distillation corpus generator.
 *
 * Runs advancedRouter.routeQuery (the heuristic "System 2" router) over a
 * synthetic prompt corpus spanning A3M's routing domains, and emits JSONL:
 *
 *   {"context": "<prompt>", "label": <provider idx>, "complexity": 0.42,
 *    "needs_code": true, "options": ["<model option text>", ...],
 *    "family": "<paraphrase family id>", "split": "train"|"validation"|"test"}
 *
 * DETERMINISM: prompt augmentation uses a seeded PRNG (--seed, default 42).
 * Same seed + same inputs (corpus templates, provider roster, teacher) produce
 * byte-identical rows and identical splits. A metadata sidecar
 * data/jev-distill.meta.json records seed, corpus version, provider roster,
 * teacher version and source commit for reproducibility.
 *
 * PARTITIONS: every prompt belongs to a paraphrase "family" (its base template,
 * or the bench prompt itself). ALL variants of a family land in the SAME split,
 * so paraphrases never leak across partitions. Splits are disjoint by
 * construction and asserted so in tests/routing/jevParity.test.ts.
 *
 * EVALUATION HONESTY: the "label" here is the heuristic teacher's own decision
 * (teacher imitation), NOT ground-truth routing quality. Downstream training
 * metrics measure agreement with the teacher; they say nothing about answer
 * quality, provider cost or task outcome. RouterArena's hidden/evaluation set
 * must NEVER be used for training or tuning here — only eval/benchmark_dataset.jsonl
 * (public prompts) may be merged, and it is treated as an external holdout.
 *
 * Usage:  npm run build && node tools/distill.mjs [--seed 42] [--out data/jev-distill.jsonl]
 */

import { routeQuery, MODEL_PROFILES } from "../dist/routing/advancedRouter.js";
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "fs";
import { execSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import path from "path";

// ---------------------------------------------------------------------------
// Seeded PRNG — replaces unseeded Math.random()
// ---------------------------------------------------------------------------

/** mulberry32 — small, fast, deterministic; returns float in [0,1). */
export function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a over UTF-16 code units → uint32. Used for stable split assignment. */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ (s.charCodeAt(i) & 0xff), 0x01000193) >>> 0;
    h = Math.imul(h ^ (s.charCodeAt(i) >>> 8), 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// Synthetic prompt corpus — domain × complexity × intent coverage
// ---------------------------------------------------------------------------

export const TEMPLATES = [
  // trivial / short chat
  ["hi", "hello there", "thanks", "ok got it", "good morning", "hey quick question"],
  ["what is 2+2", "define entropy", "what does HTTP stand for", "name a primary color", "capital of France"],
  // simple code
  ["write a python function to reverse a linked list", "add two numbers in javascript", "css center a div",
   "sql select where clause", "regex match an email", "bash list files by size", "git undo last commit",
   "python read a csv file", "js fetch with async await", "html form with validation"],
  // moderate code
  ["implement a LRU cache in typescript with O(1) operations", "write a rate limiter using token bucket",
   "refactor this express app into clean architecture layers", "design a postgres schema for multi-tenant SaaS",
   "write unit tests for a react hook", "dockerize a fastapi service with healthchecks",
   "explain this stack trace and fix the race condition", "optimize this slow SQL query with proper indexes"],
  // hard / architecture
  ["design a distributed rate limiter for 10k rps across regions", "architecture review: should we move from REST to gRPC",
   "implement consensus for a 5-node kv store", "migrate a monolith to event-driven microservices with zero downtime",
   "design a vector database index for billion-scale embeddings", "review this kubernetes manifest for production readiness"],
  // math / reasoning
  ["prove the integral of 1/x is ln|x|", "solve this differential equation numerically", "bayes theorem applied to medical testing",
   "calculate the eigenvalues of this matrix", "explain the central limit theorem with a proof", "monte carlo simulation in python"],
  // domains
  ["diagnose chest pain differential", "explain insulin resistance pathophysiology", "clinical trial design for a new oncology drug",
   "contract clause review for liability limits", "GDPR compliance checklist for a saas", "case law on fair use for AI training data",
   "portfolio optimization with markowitz", "explain this 10-K cash flow statement", "hedge delta-neutral options strategy",
   "fine-tune bert for sentiment classification", "compare adam vs sgd optimizer convergence", "interpret this shapley value plot",
   "promote soil health in organic farming", "structural load calculations for a bridge", "chemical synthesis route planning"],
  // translation / multilingual
  ["translate this sentence to japanese: good morning", "traduce esta frase al español",
   " übersetze diesen Satz ins Deutsche", "translate and localize this UI string to hindi"],
  // creative
  ["write a haiku about the sea", "short story about a robot learning to paint",
   "marketing copy for an eco water bottle", "write a limerick about databases", "brainstorm names for a coffee startup"],
  // security
  ["penetration test plan for a web app", " OWASP top 10 mitigations", "secure secret storage in kubernetes",
   "threat model an oauth flow", "analyze this suspicious payload"],
  // devops / infra
  ["terraform module for vpc with private subnets", "kubernetes hpa based on custom metrics",
   "ci pipeline with canary deploys", "postgres replication lag troubleshooting", "nginx rate limiting config"],
  // multimodal
  ["describe this image and extract the text", "transcribe this audio file to text",
   "analyze this chart and summarize trends", "generate alt text for this screenshot"],
  // long context
  ["summarize this 50 page document about climate policy: " + "policy considerations ".repeat(80),
   "review this long transcript and extract action items: " + "the team discussed ".repeat(100)],
];

export const LENGTHS = ["", "be brief", "be detailed and thorough", "step by step",
  "explain like I am five", "with code examples", "in a table", "as a checklist"];

export const PREFIXES = ["", "please ", "I need you to ", "can you ", "urgent: ", ""];

// Bump when TEMPLATES/LENGTHS/PREFIXES change so old corpora are distinguishable.
export const CORPUS_VERSION = 2;

export const DEFAULT_SEED = 42;

/**
 * Deterministic split assignment: 70% train / 15% validation / 15% test,
 * keyed on the paraphrase FAMILY so all variants of one template stay in the
 * same partition (no leakage). Pure function — no randomness.
 */
export function assignSplit(family) {
  const h = fnv1a("a3m-jev-split:" + family) % 100;
  if (h < 70) return "train";
  if (h < 85) return "validation";
  return "test";
}

/**
 * Build the corpus prompts with family ids. Deterministic given the seed.
 * Every prompt (original + augmented variants) carries the family id of its
 * base template, so assignSplit maps the whole family to one partition.
 */
export function buildCorpus(rng) {
  const prompts = []; // { context, family }
  for (const group of TEMPLATES) {
    for (const base of group) {
      prompts.push({ context: base, family: base });
      for (let k = 0; k < 3; k++) {
        const pre = PREFIXES[Math.floor(rng() * PREFIXES.length)];
        const suf = LENGTHS[Math.floor(rng() * LENGTHS.length)];
        const context = pre + base + (suf ? " — " + suf : "");
        prompts.push({ context, family: base });
      }
    }
  }
  return prompts;
}

/** Stable corpus fingerprint (changes iff the corpus definition changes). */
export function corpusFingerprint() {
  return fnv1a(JSON.stringify([TEMPLATES, LENGTHS, PREFIXES])).toString(16);
}

// ---------------------------------------------------------------------------
// Main (skipped when imported for tests)
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  // ---- CLI flags ----
  let seed = DEFAULT_SEED;
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--seed") seed = Number.parseInt(argv[++i], 10);
    else if (argv[i] === "--out") outPath = argv[++i];
  }
  if (!Number.isInteger(seed)) {
    console.error("--seed must be an integer");
    process.exit(1);
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const dataDir = path.join(here, "..", "data");
  mkdirSync(dataDir, { recursive: true });

  // warm profile cache
  routeQuery("warmup");
  const profiles = MODEL_PROFILES;
  const modelNames = Object.keys(profiles);
  if (modelNames.length === 0) {
    console.error("no model profiles — check provider config");
    process.exit(1);
  }

  // option text must EXACTLY match jevRouter.optionTextForModel
  function optionTextForModel(model) {
    const p = profiles[model];
    const strengths = (p.strengths || []).slice(0, 6).join(",");
    const cost = p.cost_per_1k_input != null ? ((p.cost_per_1k_input + (p.cost_per_1k_output || 0)) / 2).toFixed(4) : "?";
    return `${model} provider:${p.providerName || "?"} type:${p.type || "api"} strengths:${strengths} quality:${p.quality_score ?? "?"} cost:${cost}`;
  }

  const options = modelNames.map(optionTextForModel);

  // merge benchmark prompts if present (public prompts only — NEVER RouterArena's
  // hidden/evaluation set; that set stays an external holdout and is not read here)
  let bench = [];
  const benchPath = path.join(here, "..", "eval", "benchmark_dataset.jsonl");
  if (existsSync(benchPath)) {
    bench = readFileSync(benchPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).prompt);
  }

  const rng = makeRng(seed);
  const generated = buildCorpus(rng);
  const seen = new Map(); // context -> family (first writer wins, template families take priority)
  for (const { context, family } of generated) seen.set(context, family);
  for (const b of bench) if (!seen.has(b)) seen.set(b, "bench:" + b);

  const rows = [];
  for (const [context, family] of seen) {
    const d = routeQuery(context);
    if (!d.primary_model) continue;
    const label = modelNames.indexOf(d.primary_model);
    if (label < 0) continue;
    rows.push({
      context,
      label,
      complexity: d.features?.complexity ?? 0.3,
      needs_code: d.features?.has_code ?? false,
      options,
      family,
      split: assignSplit(family),
    });
  }

  const out = outPath || path.join(dataDir, "jev-distill.jsonl");
  writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n"));

  // ---- provenance sidecar: everything needed to reproduce this dataset ----
  let sourceCommit = "unknown";
  try {
    sourceCommit = execSync("git rev-parse HEAD", { cwd: path.join(here, ".."), encoding: "utf8" }).trim();
  } catch { /* not a git checkout */ }
  const meta = {
    seed,
    default_seed: DEFAULT_SEED,
    corpus_version: CORPUS_VERSION,
    corpus_fingerprint: corpusFingerprint(),
    provider_roster: modelNames,
    option_texts: options,
    teacher: "advancedRouter.routeQuery (heuristic System 2 router)",
    teacher_version: sourceCommit,
    source_commit: sourceCommit,
    generated_at_utc: new Date().toISOString(),
    rows: rows.length,
    split_counts: rows.reduce((acc, r) => ((acc[r.split] = (acc[r.split] || 0) + 1), acc), {}),
    note: "labels are heuristic-teacher decisions (imitation), not ground-truth routing quality",
  };
  writeFileSync(path.join(dataDir, "jev-distill.meta.json"), JSON.stringify(meta, null, 2) + "\n");

  console.error(`wrote ${rows.length} rows → ${out} (${modelNames.length} candidate models, seed=${seed})`);
  console.error(`meta → ${path.join(dataDir, "jev-distill.meta.json")}`);
  const dist = {};
  for (const r of rows) dist[modelNames[r.label]] = (dist[modelNames[r.label]] || 0) + 1;
  console.error("label distribution:", JSON.stringify(dist, null, 0).slice(0, 400));
  console.error("split counts:", JSON.stringify(meta.split_counts));
}

// Run only when executed directly (importing for tests stays side-effect-free).
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1].replace(/\.js$/, ".mjs")).href;
if (isMain) {
  await main();
}
