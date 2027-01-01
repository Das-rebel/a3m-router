/**
 * Durable episodic memory (V4 Phase 2).
 *
 * Memory of WHAT HAPPENED is authoritative:
 * - a RequestRecord describes ONE logical request (who asked what kind of task,
 *   which candidates were eligible, what was selected, with which policy);
 * - an AttemptRecord describes ONE provider attempt (retry/fallback are separate
 *   attempts, never merged into one record).
 *
 * A routing table, posterior, capability index or task-to-model mapping is a
 * derived, rebuildable projection; these records are the raw facts it derives from.
 *
 * Storage trade-offs (see docs/DURABLE_MEMORY_STORAGE.md):
 * - `SqliteEpisodeStore` (node:sqlite, WAL, UNIQUE PKs) is the durable default
 *   when the runtime provides `node:sqlite` (Node >= 22.5). It is ACID and safe
 *   for multiple processes writing the same file.
 * - `JsonlEpisodeStore` (exclusive lock file + fsync per append) is the fallback
 *   for older runtimes. Single-file, human-readable, cross-process idempotent.
 * - `InMemoryEpisodeStore` for tests and for safe degradation.
 *
 * Privacy: only derived features / hashes / identifiers are stored. Raw prompts,
 * completions, credentials and headers are rejected before any write.
 */

import { createRequire } from 'node:module';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  parseCandidateIdentity,
} from '../identity/candidateIdentity';
import {
  EVIDENCE_STATUSES,
  RESPONSE_USABILITIES,
  TASK_OUTCOMES,
  TRANSPORT_OUTCOMES,
  VERIFIER_KINDS,
  assertPrivacySafeValue,
  type EvidenceStatus,
  type ResponseUsability,
  type TaskOutcome,
  type TransportOutcome,
} from './eventLedger';
import type { VerifierKind } from '../evaluation/verifierRegistry';
import type { EvidenceType } from './eventLedger';
import { isModelVersionSource, type ModelVersionSource } from '../identity/modelVersionProvenance';
import type { TaskSignature } from './taskSignature';
import { withFileLock } from '../utils/fileLock';
export { withFileLock } from '../utils/fileLock';
import { TASK_INTENTS, TASK_LANGUAGES } from './taskSignature';

export const EPISODE_SCHEMA_VERSION = 'episodes-v1';
export const REQUEST_RECORD_SCHEMA_VERSION = 'episode-request-v1';
export const ATTEMPT_RECORD_SCHEMA_VERSION = 'episode-attempt-v1';

export type RetentionClass = 'ephemeral' | 'default' | 'permanent';

export interface RequestRecord {
  schemaVersion: typeof REQUEST_RECORD_SCHEMA_VERSION;
  requestId: string;
  /**
   * Optional link grouping many model requests into one logical agent task
   * (e.g. one Pi session / workflow). One model request = one RequestRecord.
   */
  workflowId?: string;
  idempotencyKey: string;
  taskSignature: TaskSignature;
  /** Eligible candidates, canonical identities (`provider/model@version`). */
  candidateSet: string[];
  /** The canonical identity selected by the router (null if none). */
  selectedCandidate: string | null;
  /**
   * Probability with which this candidate was selected (propensity logging
   * for future controlled randomized traffic; absent for deterministic legacy
   * selection).
   */
  propensity?: number;
  decisionPolicyVersion: string;
  routerVersion: string;
  decisionProvenance?: Record<string, string | number | boolean | null>;
  executionContext?: Record<string, string | number | boolean | null>;
  retentionClass?: RetentionClass;
  expiresAt?: string | null;
  timestamp: string;
}

export interface AttemptVerification {
  outcome: TaskOutcome;
  verifierId?: string;
  verifierVersion?: string;
  verifierKind?: VerifierKind;
  verifierScore?: number;
  verifierReliability?: number;
  /**
   * The kind of evidence this verification actually establishes.
   * 'schema' (response contract/format validity) is never task success and
   * never updates the task-quality posterior.
   */
  evidenceType?: EvidenceType;
  evidenceStatus?: EvidenceStatus;
  evidenceProvenance?: string;
  evidenceReferences?: string[];
}

/**
 * Observed session, cache and token economics for one provider invocation.
 *
 * The workload-evidence schema can already represent these, but the live
 * gateway's attempt record could not, so a real request's cost drivers were
 * not reconstructible from the durable ledger (ADR-013 step 3).
 *
 * Every field is optional: an unknown value is null, never zero. A missing
 * cache-read count must not be reported as "no cache hit".
 */
export interface AttemptEconomics {
  /** The conversation/session this attempt belongs to, when known. */
  sessionId?: string | null;
  /** The model used for the previous attempt in the same session. */
  previousModel?: string | null;
  /** Whether this attempt switched models within the session. */
  modelChangedInSession?: boolean;
  /** Billed prompt tokens. */
  promptTokens?: number | null;
  /** Billed completion tokens (visible output). */
  completionTokens?: number | null;
  /** Hidden reasoning tokens, priced as output tokens. */
  reasoningTokens?: number | null;
  /** Tokens served from the provider's prompt cache. */
  cacheReadTokens?: number | null;
  /** Tokens written into the provider's prompt cache. */
  cacheWriteTokens?: number | null;
  /** Prompt tokens that had to be re-sent because the cache missed. */
  cacheMissTokens?: number | null;
  /** Whether the cache was cold and had to be rebuilt. */
  coldCacheRebuild?: boolean;
  /** Hash of the price snapshot used to price this attempt. */
  priceSnapshotId?: string | null;
  /** Where the price came from. */
  pricingSource?: string | null;
}

export interface AttemptRecord {
  schemaVersion: typeof ATTEMPT_RECORD_SCHEMA_VERSION;
  attemptId: string;
  requestId: string;
  /** 1-based order in the fallback chain. */
  attemptIndex: number;
  /** Number of transport retries performed inside this attempt (0 = none). */
  retryCount?: number;
  /** Canonical candidate identity. */
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  /** Provenance of `modelVersion` (absent on records written before it existed). */
  modelVersionSource?: ModelVersionSource;
  /** Previous attempt this one retried or fell back from. */
  parentAttemptId?: string;
  fallbackUsed: boolean;
  transportOutcome: TransportOutcome;
  responseUsability?: ResponseUsability;
  verification?: AttemptVerification;
  latencyMs?: number;
  actualCost?: number;
  failureClassification?: string;
  /** Observed session/cache/token economics, when the caller supplied them. */
  economics?: AttemptEconomics;
  timestamp: string;
  completedAt?: string;
}

export interface Episode {
  request: RequestRecord;
  attempts: AttemptRecord[];
}

export interface EpisodeStore {
  readonly kind: 'memory' | 'jsonl' | 'sqlite';
  appendRequest(record: RequestRecord): boolean;
  appendAttempt(record: AttemptRecord): boolean;
  getRequest(requestId: string): RequestRecord | null;
  getAttempt(attemptId: string): AttemptRecord | null;
  listRequests(): RequestRecord[];
  listAttempts(requestId?: string): AttemptRecord[];
  getEpisode(requestId: string): Episode | null;
  episodes(): Episode[];
  deleteRequest(requestId: string): number;
  deleteExpired(nowMs?: number): number;
  countRequests(): number;
  countAttempts(): number;
  close(): void;
}

export class InvalidEpisodeError extends Error {
  readonly reasons: string[];
  constructor(kind: string, reasons: string[]) {
    super(`Invalid ${kind} record: ${reasons.join(', ')}`);
    this.name = 'InvalidEpisodeError';
    this.reasons = reasons;
  }
}

// ============================================================
// VALIDATION
// ============================================================

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isFiniteNonNeg = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function isIsoTimestamp(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0 && !Number.isNaN(Date.parse(v));
}

export function validateRequestRecord(r: unknown): string[] {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['<not an object>'];
  const o = r as Record<string, unknown>;
  const errors: string[] = [];

  if (o.schemaVersion !== REQUEST_RECORD_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(o.requestId)) errors.push('requestId');
  if (o.workflowId != null && !isNonEmptyString(o.workflowId)) errors.push('workflowId');
  if (!isNonEmptyString(o.idempotencyKey)) errors.push('idempotencyKey');
  if (!isNonEmptyString(o.decisionPolicyVersion)) errors.push('decisionPolicyVersion');
  if (!isNonEmptyString(o.routerVersion)) errors.push('routerVersion');
  if (!isIsoTimestamp(o.timestamp)) errors.push('timestamp');
  if (o.expiresAt != null && !isIsoTimestamp(o.expiresAt)) errors.push('expiresAt');
  if (o.retentionClass != null && !['ephemeral', 'default', 'permanent'].includes(o.retentionClass as string)) {
    errors.push('retentionClass');
  }
  if (
    o.propensity != null &&
    (typeof o.propensity !== 'number' || !Number.isFinite(o.propensity) || o.propensity < 0 || o.propensity > 1)
  ) {
    errors.push('propensity');
  }

  // taskSignature: derived features only (never raw content).
  const sig = o.taskSignature as Record<string, unknown> | undefined;
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) {
    errors.push('taskSignature');
  } else {
    if (!isNonEmptyString(sig.schemaVersion)) errors.push('taskSignature.schemaVersion');
    if (!isNonEmptyString(sig.taskFingerprint)) errors.push('taskSignature.taskFingerprint');
    if (sig.taskNiche == null || typeof sig.taskNiche !== 'object' || Array.isArray(sig.taskNiche)) {
      errors.push('taskSignature.taskNiche');
    }
    if (sig.intent != null && !(TASK_INTENTS as readonly unknown[]).includes(sig.intent)) {
      errors.push('taskSignature.intent');
    }
    if (sig.language != null && !(TASK_LANGUAGES as readonly unknown[]).includes(sig.language)) {
      errors.push('taskSignature.language');
    }
  }

  // candidateSet: canonical identities only.
  const set: string[] = [];
  if (!Array.isArray(o.candidateSet)) {
    errors.push('candidateSet');
  } else {
    for (const c of o.candidateSet) {
      if (typeof c !== 'string' || parseCandidateIdentity(c) === null) {
        errors.push('candidateSet');
        break;
      }
      set.push(c);
    }
  }
  if (o.selectedCandidate != null) {
    if (typeof o.selectedCandidate !== 'string' || parseCandidateIdentity(o.selectedCandidate) === null) {
      errors.push('selectedCandidate');
    } else if (set.length > 0 && !set.includes(o.selectedCandidate)) {
      errors.push('selectedCandidate (not in candidateSet)');
    }
  }

  try {
    assertPrivacySafeValue(r);
  } catch {
    errors.push('privacy');
  }
  return errors;
}

export function validateAttemptRecord(a: unknown): string[] {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return ['<not an object>'];
  const o = a as Record<string, unknown>;
  const errors: string[] = [];

  if (o.schemaVersion !== ATTEMPT_RECORD_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(o.attemptId)) errors.push('attemptId');
  if (!isNonEmptyString(o.requestId)) errors.push('requestId');
  if (typeof o.attemptIndex !== 'number' || !Number.isInteger(o.attemptIndex) || o.attemptIndex < 1) {
    errors.push('attemptIndex');
  }
  if (o.retryCount != null) {
    if (typeof o.retryCount !== 'number' || !Number.isInteger(o.retryCount) || o.retryCount < 0) {
      errors.push('retryCount');
    }
  }
  if (!isIsoTimestamp(o.timestamp)) errors.push('timestamp');
  if (o.completedAt != null && !isIsoTimestamp(o.completedAt)) errors.push('completedAt');

  // Identity must be canonical AND consistent with provider/model/modelVersion.
  const parsed = typeof o.candidateId === 'string' ? parseCandidateIdentity(o.candidateId) : null;
  if (!parsed) {
    errors.push('candidateId');
  } else {
    if (o.provider !== parsed.provider) errors.push('provider');
    if (o.model !== parsed.model) errors.push('model');
    if (o.modelVersion !== parsed.modelVersion) errors.push('modelVersion');
  }
  if (o.modelVersionSource != null && !isModelVersionSource(o.modelVersionSource)) {
    errors.push('modelVersionSource');
  }

  if (!(TRANSPORT_OUTCOMES as readonly unknown[]).includes(o.transportOutcome)) {
    errors.push('transportOutcome');
  }
  if (o.responseUsability != null && !(RESPONSE_USABILITIES as readonly unknown[]).includes(o.responseUsability)) {
    errors.push('responseUsability');
  }
  if (o.fallbackUsed != null && typeof o.fallbackUsed !== 'boolean') errors.push('fallbackUsed');
  if (o.latencyMs != null && !isFiniteNonNeg(o.latencyMs)) errors.push('latencyMs');
  if (o.actualCost != null && !isFiniteNonNeg(o.actualCost)) errors.push('actualCost');
  if (o.parentAttemptId != null) {
    if (!isNonEmptyString(o.parentAttemptId)) errors.push('parentAttemptId');
    else if (o.parentAttemptId === o.attemptId) errors.push('parentAttemptId (must differ from attemptId)');
  }

  if (o.verification != null) {
    const v = o.verification as Record<string, unknown>;
    if (!(TASK_OUTCOMES as readonly unknown[]).includes(v.outcome)) errors.push('verification.outcome');
    if (v.verifierKind != null && !(VERIFIER_KINDS as readonly unknown[]).includes(v.verifierKind)) {
      errors.push('verification.verifierKind');
    }
    if (v.verifierScore != null) {
      if (typeof v.verifierScore !== 'number' || !Number.isFinite(v.verifierScore) || v.verifierScore < 0 || v.verifierScore > 1) {
        errors.push('verification.verifierScore');
      }
    }
    if (v.verifierReliability != null) {
      if (
        typeof v.verifierReliability !== 'number' ||
        !Number.isFinite(v.verifierReliability) ||
        v.verifierReliability < 0 ||
        v.verifierReliability > 1
      ) {
        errors.push('verification.verifierReliability');
      }
    }
    if (v.evidenceStatus != null && !(EVIDENCE_STATUSES as readonly unknown[]).includes(v.evidenceStatus)) {
      errors.push('verification.evidenceStatus');
    }
  }

  try {
    assertPrivacySafeValue(a);
  } catch {
    errors.push('privacy');
  }
  return errors;
}

// ============================================================
// CROSS-PROCESS HELPERS
// ============================================================

// ============================================================
// IN-MEMORY STORE
// ============================================================

export class InMemoryEpisodeStore implements EpisodeStore {
  readonly kind = 'memory' as const;
  private requests = new Map<string, RequestRecord>();
  private attempts = new Map<string, AttemptRecord>();

  appendRequest(record: RequestRecord): boolean {
    const errors = validateRequestRecord(record);
    if (errors.length > 0) throw new InvalidEpisodeError('request', errors);
    if (this.requests.has(record.requestId)) return false;
    this.requests.set(record.requestId, record);
    return true;
  }

  appendAttempt(record: AttemptRecord): boolean {
    const errors = validateAttemptRecord(record);
    if (errors.length > 0) throw new InvalidEpisodeError('attempt', errors);
    if (this.attempts.has(record.attemptId)) return false;
    this.attempts.set(record.attemptId, record);
    return true;
  }

  getRequest(requestId: string): RequestRecord | null {
    return this.requests.get(requestId) ?? null;
  }

  getAttempt(attemptId: string): AttemptRecord | null {
    return this.attempts.get(attemptId) ?? null;
  }

  listRequests(): RequestRecord[] {
    return [...this.requests.values()].sort(
      (a, b) => a.timestamp.localeCompare(b.timestamp) || a.requestId.localeCompare(b.requestId)
    );
  }

  listAttempts(requestId?: string): AttemptRecord[] {
    return [...this.attempts.values()]
      .filter((a) => requestId === undefined || a.requestId === requestId)
      .sort(
        (a, b) =>
          a.timestamp.localeCompare(b.timestamp) ||
          a.requestId.localeCompare(b.requestId) ||
          a.attemptIndex - b.attemptIndex ||
          a.attemptId.localeCompare(b.attemptId)
      );
  }

  getEpisode(requestId: string): Episode | null {
    const request = this.getRequest(requestId);
    if (!request) return null;
    return { request, attempts: this.listAttempts(requestId) };
  }

  episodes(): Episode[] {
    return this.listRequests().map((request) => ({
      request,
      attempts: this.listAttempts(request.requestId),
    }));
  }

  deleteRequest(requestId: string): number {
    let deleted = 0;
    for (const [id, a] of this.attempts) {
      if (a.requestId === requestId) {
        this.attempts.delete(id);
        deleted++;
      }
    }
    if (this.requests.delete(requestId)) deleted++;
    return deleted;
  }

  deleteExpired(nowMs: number = Date.now()): number {
    const cutoff = new Date(nowMs).toISOString();
    let deleted = 0;
    for (const r of this.listRequests()) {
      if (r.expiresAt != null && r.expiresAt <= cutoff) deleted += this.deleteRequest(r.requestId);
    }
    return deleted;
  }

  countRequests(): number {
    return this.requests.size;
  }

  countAttempts(): number {
    return this.attempts.size;
  }

  close(): void {
    /* nothing to release */
  }
}

// ============================================================
// JSONL STORE (fallback; cross-process idempotent via lock file)
// ============================================================

type JsonlRow = { kind: 'request' | 'attempt'; record: RequestRecord | AttemptRecord };

export class JsonlEpisodeStore implements EpisodeStore {
  readonly kind = 'jsonl' as const;
  readonly path: string;
  private requests = new Map<string, RequestRecord>();
  private attempts = new Map<string, AttemptRecord>();
  private offset = 0;
  private readonly lockPath: string;

  constructor(path: string) {
    this.path = path;
    this.lockPath = `${path}.lock`;
  }

  /**
   * Read appended bytes since the last read. Only complete newline-terminated
   * lines are consumed, so a concurrent writer's partial line is ignored and
   * picked up later.
   */
  private loadNew(): void {
    if (!existsSync(this.path)) return;
    const size = statSync(this.path).size;
    if (size < this.offset) {
      // File was rewritten (e.g. by deleteRequest) — reload from scratch.
      this.requests.clear();
      this.attempts.clear();
      this.offset = 0;
    }
    if (size === this.offset) return;
    const buf = readFileSync(this.path);
    const chunk = buf.subarray(this.offset);
    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl < 0) return;
    const complete = chunk.subarray(0, lastNl + 1).toString('utf8');
    this.offset += lastNl + 1;
    for (const line of complete.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as JsonlRow;
        if (row.kind === 'request' && row.record) {
          this.requests.set((row.record as RequestRecord).requestId, row.record as RequestRecord);
        } else if (row.kind === 'attempt' && row.record) {
          this.attempts.set((row.record as AttemptRecord).attemptId, row.record as AttemptRecord);
        }
      } catch {
        // Torn/unknown line: ignore it rather than corrupt the projection.
      }
    }
  }

  private writeLine(row: JsonlRow): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const fd = openSync(this.path, 'a');
    try {
      writeSync(fd, JSON.stringify(row) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  appendRequest(record: RequestRecord): boolean {
    const errors = validateRequestRecord(record);
    if (errors.length > 0) throw new InvalidEpisodeError('request', errors);
    return withFileLock(this.lockPath, () => {
      this.loadNew();
      if (this.requests.has(record.requestId)) return false;
      this.writeLine({ kind: 'request', record });
      this.requests.set(record.requestId, record);
      return true;
    });
  }

  appendAttempt(record: AttemptRecord): boolean {
    const errors = validateAttemptRecord(record);
    if (errors.length > 0) throw new InvalidEpisodeError('attempt', errors);
    return withFileLock(this.lockPath, () => {
      this.loadNew();
      if (this.attempts.has(record.attemptId)) return false;
      this.writeLine({ kind: 'attempt', record });
      this.attempts.set(record.attemptId, record);
      return true;
    });
  }

  getRequest(requestId: string): RequestRecord | null {
    this.loadNew();
    return this.requests.get(requestId) ?? null;
  }

  getAttempt(attemptId: string): AttemptRecord | null {
    this.loadNew();
    return this.attempts.get(attemptId) ?? null;
  }

  listRequests(): RequestRecord[] {
    this.loadNew();
    return [...this.requests.values()].sort(
      (a, b) => a.timestamp.localeCompare(b.timestamp) || a.requestId.localeCompare(b.requestId)
    );
  }

  listAttempts(requestId?: string): AttemptRecord[] {
    this.loadNew();
    return [...this.attempts.values()]
      .filter((a) => requestId === undefined || a.requestId === requestId)
      .sort(
        (a, b) =>
          a.timestamp.localeCompare(b.timestamp) ||
          a.requestId.localeCompare(b.requestId) ||
          a.attemptIndex - b.attemptIndex ||
          a.attemptId.localeCompare(b.attemptId)
      );
  }

  getEpisode(requestId: string): Episode | null {
    const request = this.getRequest(requestId);
    if (!request) return null;
    return { request, attempts: this.listAttempts(requestId) };
  }

  episodes(): Episode[] {
    return this.listRequests().map((request) => ({
      request,
      attempts: this.listAttempts(request.requestId),
    }));
  }

  deleteRequest(requestId: string): number {
    return withFileLock(this.lockPath, () => {
      this.loadNew();
      let deleted = 0;
      for (const [id, a] of this.attempts) {
        if (a.requestId === requestId) {
          this.attempts.delete(id);
          deleted++;
        }
      }
      if (this.requests.delete(requestId)) deleted++;
      if (deleted === 0) return 0;
      this.rewrite();
      return deleted;
    });
  }

  private rewrite(): void {
    const rows: JsonlRow[] = [
      ...[...this.requests.values()].map((record) => ({ kind: 'request' as const, record })),
      ...[...this.attempts.values()].map((record) => ({ kind: 'attempt' as const, record })),
    ];
    const tmp = `${this.path}.tmp`;
    const fd = openSync(tmp, 'w');
    try {
      for (const row of rows) writeSync(fd, JSON.stringify(row) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
    this.offset = 0;
    this.loadNew();
  }

  deleteExpired(nowMs: number = Date.now()): number {
    const cutoff = new Date(nowMs).toISOString();
    let deleted = 0;
    for (const r of this.listRequests()) {
      if (r.expiresAt != null && r.expiresAt <= cutoff) deleted += this.deleteRequest(r.requestId);
    }
    return deleted;
  }

  countRequests(): number {
    this.loadNew();
    return this.requests.size;
  }

  countAttempts(): number {
    this.loadNew();
    return this.attempts.size;
  }

  close(): void {
    /* nothing to release */
  }
}

// ============================================================
// SQLITE AVAILABILITY
// ============================================================

type NodeSqliteModule = typeof import('node:sqlite');
let cachedNodeSqlite: NodeSqliteModule | null | undefined;

/** Load the built-in `node:sqlite` module, or null on older runtimes. */
export function loadNodeSqlite(): NodeSqliteModule | null {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    // Dynamic resolution keeps the module optional on Node < 22.5.
    const req = createRequire(process.cwd() + '/package.json');
    cachedNodeSqlite = req('node:sqlite') as NodeSqliteModule;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

export function isNodeSqliteAvailable(): boolean {
  return loadNodeSqlite() !== null;
}

/** Test hook: force re-detection of node:sqlite. */
export function resetNodeSqliteDetectionForTests(): void {
  cachedNodeSqlite = undefined;
}
