/**
 * Shared benchmark contracts (docs/BENCHMARK_STRATEGY_V1.md §4.4).
 *
 * Defines the reproducible experiment envelope used by every benchmark
 * adapter (RouterArena, LLMRouterBench, AutoBench, BFCL, ...):
 * - BenchmarkSourceManifest: what benchmark/release/source commit/split/dataset
 *   hash was used, and that external benchmarks are evaluation-only.
 * - CandidatePoolManifest: the common model pool (canonical identities,
 *   versions, availability, pinned prices) with a deterministic pool hash.
 * - BenchmarkRun: the full reproducibility record for one experiment.
 * - TaskOutcome: one independently verified outcome for a (task, candidate).
 *
 * Everything is deterministic and hashable (canonical sorted-key JSON), and
 * every validator returns a list of human-readable errors (empty = valid).
 */

import { createHash } from 'node:crypto';
import { parseCandidateIdentity } from '../identity/candidateIdentity';
import type { TaskSignature } from '../learning/taskSignature';
import type { EvidenceStatus } from '../learning/eventLedger';
import type { VerifierKind } from '../evaluation/verifierRegistry';
import { VERIFIER_KINDS } from '../learning/eventLedger';
import { SeededRandom } from '../decision/seededRandom';

export const BENCHMARK_SOURCE_MANIFEST_SCHEMA_VERSION = 'benchmark-source-manifest-v1';
export const CANDIDATE_POOL_MANIFEST_SCHEMA_VERSION = 'candidate-pool-manifest-v1';
export const BENCHMARK_RUN_SCHEMA_VERSION = 'benchmark-run-v1';
export const TASK_OUTCOME_SCHEMA_VERSION = 'task-outcome-v1';

// ============================================================
// DETERMINISTIC HASHING
// ============================================================

/** Deterministic JSON with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (v === undefined) return undefined;
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => normalize(x));
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const nv = normalize((v as Record<string, unknown>)[k]);
      if (nv !== undefined) out[k] = nv;
    }
    return out;
  };
  return JSON.stringify(normalize(value));
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isIsoTimestamp = (v: unknown): boolean =>
  typeof v === 'string' && v.trim().length > 0 && !Number.isNaN(Date.parse(v));
const isFiniteNonNeg = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isUnit = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

// ============================================================
// BENCHMARK SOURCE MANIFEST
// ============================================================

export interface BenchmarkSourceManifestInput {
  benchmarkId: string;
  benchmarkName: string;
  release?: string;
  sourceUrl: string;
  sourceCommit?: string;
  split: string;
  datasetHash: string;
  /** Licence of the benchmark repository/software (e.g. Apache-2.0). */
  repositoryLicense?: string;
  /** Licence of the benchmark dataset (e.g. CC-BY-4.0). */
  datasetLicense?: string;
  retrievedAt: string;
  officialEvaluatorVersion?: string;
  /** External benchmarks must be evaluation-only (default true). */
  evaluationOnly?: boolean;
  notes?: string;
}

export interface BenchmarkSourceManifest extends BenchmarkSourceManifestInput {
  schemaVersion: typeof BENCHMARK_SOURCE_MANIFEST_SCHEMA_VERSION;
  evaluationOnly: boolean;
  manifestHash: string;
}

export function hashBenchmarkSourceManifest(
  m: Omit<BenchmarkSourceManifest, 'manifestHash'> & { manifestHash?: string }
): string {
  const { manifestHash: _ignored, ...rest } = m as BenchmarkSourceManifest;
  return sha256Hex(canonicalJson(rest));
}

export function createBenchmarkSourceManifest(input: BenchmarkSourceManifestInput): BenchmarkSourceManifest {
  const base: Omit<BenchmarkSourceManifest, 'manifestHash'> = {
    schemaVersion: BENCHMARK_SOURCE_MANIFEST_SCHEMA_VERSION,
    ...input,
    evaluationOnly: input.evaluationOnly !== false,
  };
  const errors = validateBenchmarkSourceManifest(base);
  if (errors.length > 0) throw new Error(`Invalid BenchmarkSourceManifest: ${errors.join(', ')}`);
  return { ...base, manifestHash: hashBenchmarkSourceManifest(base) };
}

export function validateBenchmarkSourceManifest(m: unknown): string[] {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['<not an object>'];
  const o = m as Record<string, unknown>;
  const errors: string[] = [];
  if (o.schemaVersion !== BENCHMARK_SOURCE_MANIFEST_SCHEMA_VERSION) errors.push('schemaVersion');
  for (const k of ['benchmarkId', 'benchmarkName', 'sourceUrl', 'split', 'datasetHash', 'retrievedAt']) {
    if (!isNonEmptyString(o[k])) errors.push(k);
  }
  if (isNonEmptyString(o.sourceUrl) && !/^https?:\/\//.test(o.sourceUrl)) errors.push('sourceUrl');
  if (!isIsoTimestamp(o.retrievedAt)) errors.push('retrievedAt');
  if (typeof o.evaluationOnly !== 'boolean') errors.push('evaluationOnly');
  if (o.sourceCommit != null && !/^[0-9a-f]{7,40}$/i.test(String(o.sourceCommit))) {
    errors.push('sourceCommit');
  }
  if (o.manifestHash != null) {
    if (!isNonEmptyString(o.manifestHash)) errors.push('manifestHash');
    else {
      const recomputed = hashBenchmarkSourceManifest(o as unknown as BenchmarkSourceManifest);
      if (recomputed !== o.manifestHash) errors.push('manifestHash (mismatch)');
    }
  }
  return errors;
}

// ============================================================
// CANDIDATE POOL MANIFEST
// ============================================================

export interface CandidatePrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  currency: string;
  priceSource: string;
  retrievedAt: string;
}

export interface CandidatePoolEntry {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  available: boolean;
  price: CandidatePrice | null;
}

export interface CandidatePoolManifestInput {
  poolId: string;
  createdAt: string;
  candidates: CandidatePoolEntry[];
}

export interface CandidatePoolManifest extends CandidatePoolManifestInput {
  schemaVersion: typeof CANDIDATE_POOL_MANIFEST_SCHEMA_VERSION;
  poolHash: string;
}

export function hashCandidatePoolManifest(
  m: Omit<CandidatePoolManifest, 'poolHash'> & { poolHash?: string }
): string {
  const { poolHash: _ignored, ...rest } = m as CandidatePoolManifest;
  return sha256Hex(canonicalJson(rest));
}

export function createCandidatePoolManifest(input: CandidatePoolManifestInput): CandidatePoolManifest {
  const base: Omit<CandidatePoolManifest, 'poolHash'> = {
    schemaVersion: CANDIDATE_POOL_MANIFEST_SCHEMA_VERSION,
    ...input,
  };
  const errors = validateCandidatePoolManifest(base);
  if (errors.length > 0) throw new Error(`Invalid CandidatePoolManifest: ${errors.join(', ')}`);
  return { ...base, poolHash: hashCandidatePoolManifest(base) };
}

export function validateCandidatePoolManifest(m: unknown): string[] {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['<not an object>'];
  const o = m as Record<string, unknown>;
  const errors: string[] = [];
  if (o.schemaVersion !== CANDIDATE_POOL_MANIFEST_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(o.poolId)) errors.push('poolId');
  if (!isIsoTimestamp(o.createdAt)) errors.push('createdAt');

  if (!Array.isArray(o.candidates)) {
    errors.push('candidates');
  } else {
    if (o.candidates.length === 0) errors.push('candidates (empty)');
    const seen = new Set<string>();
    o.candidates.forEach((raw, i) => {
      const c = raw as Record<string, unknown>;
      if (!c || typeof c !== 'object') {
        errors.push(`candidates[${i}]`);
        return;
      }
      const p = typeof c.candidateId === 'string' ? parseCandidateIdentity(c.candidateId) : null;
      if (!p) errors.push(`candidates[${i}].candidateId`);
      else {
        if (c.provider !== p.provider) errors.push(`candidates[${i}].provider`);
        if (c.model !== p.model) errors.push(`candidates[${i}].model`);
        if (c.modelVersion !== p.modelVersion) errors.push(`candidates[${i}].modelVersion`);
      }
      if (seen.has(String(c.candidateId))) errors.push(`candidates[${i}].candidateId (duplicate)`);
      seen.add(String(c.candidateId));
      if (typeof c.available !== 'boolean') errors.push(`candidates[${i}].available`);
      if (c.price != null) {
        const pr = c.price as Record<string, unknown>;
        if (!isFiniteNonNeg(pr.inputPerMillionUsd)) errors.push(`candidates[${i}].price.inputPerMillionUsd`);
        if (!isFiniteNonNeg(pr.outputPerMillionUsd)) errors.push(`candidates[${i}].price.outputPerMillionUsd`);
        if (!isNonEmptyString(pr.currency)) errors.push(`candidates[${i}].price.currency`);
        if (!isNonEmptyString(pr.priceSource)) errors.push(`candidates[${i}].price.priceSource`);
        if (!isIsoTimestamp(pr.retrievedAt)) errors.push(`candidates[${i}].price.retrievedAt`);
      }
    });
  }

  if (o.poolHash != null) {
    if (!isNonEmptyString(o.poolHash)) errors.push('poolHash');
    else if (hashCandidatePoolManifest(o as unknown as CandidatePoolManifest) !== o.poolHash) {
      errors.push('poolHash (mismatch)');
    }
  }
  return errors;
}

// ============================================================
// BENCHMARK RUN
// ============================================================

export interface BenchmarkRunRuntime {
  nodeVersion: string;
  platform: string;
  region?: string | null;
  concurrency?: number;
  timeoutMs?: number;
  maxRetries?: number;
  cachePolicy?: string;
}

export interface BenchmarkRunInput {
  runId: string;
  createdAt: string;
  /** A3M commit the run is associated with (typically the selector/router code). */
  a3mCommit: string;
  /** Commit of the selector/router code that produced the routing decisions. */
  selectorCommit?: string;
  /** Commit that generated this benchmark metadata envelope (may differ). */
  envelopeCommit?: string;
  routerPolicyVersion: string;
  adapterVersion: string;
  benchmarkSource: BenchmarkSourceManifest;
  candidatePool: CandidatePoolManifest;
  priceManifest?: {
    source: string;
    currency: string;
    retrievedAt: string;
    sha256?: string;
  } | null;
  seed: number;
  repeats: number;
  systemPromptHash?: string | null;
  taskHarness: string;
  toolDefinitions?: string[];
  contextLimits?: { maxContextTokens?: number; maxOutputTokens?: number } | null;
  runtime: BenchmarkRunRuntime;
  verifier: { id: string; version: string; kind: VerifierKind };
  status: 'planned' | 'running' | 'completed' | 'failed';
  notes?: string;
}

export interface BenchmarkRun extends BenchmarkRunInput {
  schemaVersion: typeof BENCHMARK_RUN_SCHEMA_VERSION;
}

function validateRuntime(r: unknown): string[] {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['runtime'];
  const o = r as Record<string, unknown>;
  const errors: string[] = [];
  if (!isNonEmptyString(o.nodeVersion)) errors.push('runtime.nodeVersion');
  if (!isNonEmptyString(o.platform)) errors.push('runtime.platform');
  if (o.concurrency != null && (!Number.isInteger(o.concurrency) || (o.concurrency as number) < 1)) {
    errors.push('runtime.concurrency');
  }
  if (o.timeoutMs != null && (!isFiniteNonNeg(o.timeoutMs) || o.timeoutMs === 0)) errors.push('runtime.timeoutMs');
  if (o.maxRetries != null && (!Number.isInteger(o.maxRetries) || (o.maxRetries as number) < 0)) {
    errors.push('runtime.maxRetries');
  }
  return errors;
}

export function validateBenchmarkRun(r: unknown): string[] {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['<not an object>'];
  const o = r as Record<string, unknown>;
  const errors: string[] = [];
  if (o.schemaVersion !== BENCHMARK_RUN_SCHEMA_VERSION) errors.push('schemaVersion');
  for (const k of ['runId', 'a3mCommit', 'routerPolicyVersion', 'adapterVersion', 'taskHarness']) {
    if (!isNonEmptyString(o[k])) errors.push(k);
  }
  if (isNonEmptyString(o.a3mCommit) && !/^[0-9a-f]{7,40}$/i.test(o.a3mCommit)) errors.push('a3mCommit');
  if (o.selectorCommit != null && (typeof o.selectorCommit !== 'string' || !/^[0-9a-f]{7,40}$/i.test(o.selectorCommit))) {
    errors.push('selectorCommit');
  }
  if (o.envelopeCommit != null && (typeof o.envelopeCommit !== 'string' || !/^[0-9a-f]{7,40}$/i.test(o.envelopeCommit))) {
    errors.push('envelopeCommit');
  }
  if (!isIsoTimestamp(o.createdAt)) errors.push('createdAt');
  if (typeof o.seed !== 'number' || !Number.isFinite(o.seed)) errors.push('seed');
  if (typeof o.repeats !== 'number' || !Number.isInteger(o.repeats) || o.repeats < 1) errors.push('repeats');
  if (!['planned', 'running', 'completed', 'failed'].includes(o.status as string)) errors.push('status');

  for (const e of validateBenchmarkSourceManifest(o.benchmarkSource)) {
    errors.push(`benchmarkSource.${e}`);
  }
  for (const e of validateCandidatePoolManifest(o.candidatePool)) {
    errors.push(`candidatePool.${e}`);
  }
  if (o.priceManifest != null) {
    const pm = o.priceManifest as Record<string, unknown>;
    if (!isNonEmptyString(pm.source)) errors.push('priceManifest.source');
    if (!isNonEmptyString(pm.currency)) errors.push('priceManifest.currency');
    if (!isIsoTimestamp(pm.retrievedAt)) errors.push('priceManifest.retrievedAt');
  }
  if (o.systemPromptHash != null && !isNonEmptyString(o.systemPromptHash)) {
    errors.push('systemPromptHash');
  }
  if (o.toolDefinitions != null) {
    if (!Array.isArray(o.toolDefinitions) || o.toolDefinitions.some((t) => typeof t !== 'string')) {
      errors.push('toolDefinitions');
    }
  }
  if (o.contextLimits != null && (typeof o.contextLimits !== 'object' || Array.isArray(o.contextLimits))) {
    errors.push('contextLimits');
  }
  for (const e of validateRuntime(o.runtime)) errors.push(e);

  const ver = o.verifier as Record<string, unknown> | undefined;
  if (!ver || typeof ver !== 'object') errors.push('verifier');
  else {
    if (!isNonEmptyString(ver.id)) errors.push('verifier.id');
    if (!isNonEmptyString(ver.version)) errors.push('verifier.version');
    if (!(VERIFIER_KINDS as readonly unknown[]).includes(ver.kind)) errors.push('verifier.kind');
  }
  return errors;
}

// ============================================================
// TASK OUTCOME
// ============================================================

export const TASK_OUTCOME_STATUSES = [
  'verified_success',
  'verified_failure',
  'unverified',
  'unknown',
] as const;
export type TaskOutcomeStatus = (typeof TASK_OUTCOME_STATUSES)[number];

export interface TaskOutcomeVerifier {
  id: string;
  version: string;
  kind: VerifierKind;
  score?: number;
  reliability?: number;
  evidenceStatus?: EvidenceStatus;
  evidenceProvenance?: string;
  evidenceReferences?: string[];
}

export interface TaskOutcome {
  schemaVersion: typeof TASK_OUTCOME_SCHEMA_VERSION;
  benchmarkId: string;
  taskId: string;
  candidateId: string;
  repeat: number;
  outcome: TaskOutcomeStatus;
  verifier: TaskOutcomeVerifier;
  costUsd?: number;
  latencyMs?: number;
  timestamp: string;
  failureClassification?: string;
}

const WITHHELD_EVIDENCE_STATUSES = new Set(['stale', 'superseded', 'contested']);

export function validateTaskOutcome(o: unknown): string[] {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return ['<not an object>'];
  const r = o as Record<string, unknown>;
  const errors: string[] = [];
  if (r.schemaVersion !== TASK_OUTCOME_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(r.benchmarkId)) errors.push('benchmarkId');
  if (!isNonEmptyString(r.taskId)) errors.push('taskId');
  if (typeof r.candidateId !== 'string' || parseCandidateIdentity(r.candidateId) === null) {
    errors.push('candidateId');
  }
  if (typeof r.repeat !== 'number' || !Number.isInteger(r.repeat) || r.repeat < 0) errors.push('repeat');
  if (!(TASK_OUTCOME_STATUSES as readonly unknown[]).includes(r.outcome)) errors.push('outcome');
  if (!isIsoTimestamp(r.timestamp)) errors.push('timestamp');
  if (r.costUsd != null && !isFiniteNonNeg(r.costUsd)) errors.push('costUsd');
  if (r.latencyMs != null && !isFiniteNonNeg(r.latencyMs)) errors.push('latencyMs');

  const ver = r.verifier as Record<string, unknown> | undefined;
  if (!ver || typeof ver !== 'object') errors.push('verifier');
  else {
    if (!isNonEmptyString(ver.id)) errors.push('verifier.id');
    if (!isNonEmptyString(ver.version)) errors.push('verifier.version');
    if (!(VERIFIER_KINDS as readonly unknown[]).includes(ver.kind)) errors.push('verifier.kind');
    if (ver.score != null && !isUnit(ver.score)) errors.push('verifier.score');
    if (ver.reliability != null && !isUnit(ver.reliability)) errors.push('verifier.reliability');
    if (
      ver.evidenceStatus != null &&
      ![
        'observed',
        'validated',
        'independently_verified',
        'contested',
        'stale',
        'superseded',
      ].includes(String(ver.evidenceStatus))
    ) {
      errors.push('verifier.evidenceStatus');
    }
    if (
      (r.outcome === 'verified_success' || r.outcome === 'verified_failure') &&
      ver.evidenceStatus != null &&
      WITHHELD_EVIDENCE_STATUSES.has(String(ver.evidenceStatus))
    ) {
      errors.push('outcome (withheld evidence cannot be a verified outcome)');
    }
  }
  return errors;
}

// ============================================================
// COMMON POLICY INTERFACE + BASELINES
// ============================================================

export interface RouteCandidate {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  available?: boolean;
  price?: { inputPerMillionUsd: number; outputPerMillionUsd: number } | null;
}

export interface RouteInput {
  taskId: string;
  taskSignature: TaskSignature;
  candidates: RouteCandidate[];
}

/**
 * Common baseline/A3M policy interface. `select` must return a candidateId
 * from `input.candidates` (available) or null. It must never mutate
 * `input.candidates`.
 */
export interface RoutingPolicy {
  readonly name: string;
  select(input: RouteInput): string | null;
}

/** Best-single-model baseline: always selects the one configured model when available. */
export class BestSingleModelPolicy implements RoutingPolicy {
  readonly name = 'best_single_model';
  constructor(private readonly candidateId: string) {}
  select(input: RouteInput): string | null {
    const c = input.candidates.find(
      (x) => x.candidateId === this.candidateId && x.available !== false
    );
    return c ? c.candidateId : null;
  }
}

/** Deterministic random baseline (seeded) over available candidates. */
export class SeededRandomPolicy implements RoutingPolicy {
  readonly name = 'seeded_random';
  private readonly rng: SeededRandom;
  constructor(private readonly seed: number) {
    this.rng = new SeededRandom(seed);
  }
  select(input: RouteInput): string | null {
    const available = input.candidates
      .filter((c) => c.available !== false)
      .map((c) => c.candidateId)
      .sort();
    if (available.length === 0) return null;
    return available[Math.floor(this.rng.next() * available.length) % available.length];
  }
}

export interface PolicyOutcomeRow {
  candidateId: string;
  costUsd: number;
  outcome: TaskOutcomeStatus;
}

/**
 * Choose the best single model from offline outcomes: highest verified
 * success rate, tie-break lower cost per verified success, then candidate id.
 */
export function chooseBestSingleModel(
  candidateIds: string[],
  outcomes: PolicyOutcomeRow[]
): string | null {
  let best: { id: string; rate: number; cps: number } | null = null;
  for (const id of [...candidateIds].sort()) {
    const rows = outcomes.filter((r) => r.candidateId === id);
    const verified = rows.filter((r) => r.outcome === 'verified_success' || r.outcome === 'verified_failure');
    if (verified.length === 0) continue;
    const successes = verified.filter((r) => r.outcome === 'verified_success').length;
    const cost = rows.reduce((a, r) => a + (Number.isFinite(r.costUsd) ? r.costUsd : 0), 0);
    const rate = successes / verified.length;
    const cps = successes > 0 ? cost / successes : Number.POSITIVE_INFINITY;
    if (
      !best ||
      rate > best.rate ||
      (rate === best.rate && cps < best.cps) ||
      (rate === best.rate && cps === best.cps && id < best.id)
    ) {
      best = { id, rate, cps };
    }
  }
  return best?.id ?? null;
}
