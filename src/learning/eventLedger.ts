/**
 * Append-only learning ledger.
 *
 * One logical request can produce many events (decision, attempts, fallbacks,
 * stream terminal state, verification, feedback, applied update). Events are
 * idempotent by `eventId`, so replay and at-least-once delivery cannot
 * double-count evidence.
 *
 * Lifecycle separation (docs/ROUTER_MEMORY_ARCHITECTURE.md §2 item 2):
 * - request-scoped events describe the logical request (created, decided,
 *   fallback, feedback, learning applied);
 * - attempt-scoped events describe ONE provider attempt (started, finished,
 *   response, stream terminal state, verification) and carry an `attemptId`
 *   that references the parent `requestId`. Retries and fallbacks are separate
 *   attempts, never extra fields on one attempt.
 *
 * Privacy: only features and outcomes are stored by default. Prompts, message
 * content, credentials and headers are rejected by `assertPrivacySafe`.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { CandidateIdentityError, candidateIdentity } from '../identity/candidateIdentity';
import { isModelVersionSource, type ModelVersionSource } from '../identity/modelVersionProvenance';
import { withFileLock } from '../utils/fileLock';
import type { VerifierKind } from '../evaluation/verifierRegistry';

export const LEDGER_SCHEMA_VERSION = 'learning-ledger-v1';

/**
 * Per-event schema version.
 *
 * - `learning-event-v0` (implicit when the field is absent) is the historical
 *   shape: structurally validated, but lifecycle requirements such as
 *   `attemptId` are not imposed retroactively.
 * - `learning-event-v1` adds lifecycle scope, identity and verifier
 *   provenance requirements.
 *
 * Future versions are rejected rather than partially read.
 */
export const LEGACY_EVENT_SCHEMA_VERSION = 'learning-event-v0';
export const LEARNING_EVENT_SCHEMA_VERSION = 'learning-event-v1';

export const LEDGER_EVENT_TYPES = [
  'request_created',
  'routing_decision',
  'attempt_started',
  'attempt_finished',
  'response_received',
  'stream_completed',
  'stream_aborted',
  'fallback_selected',
  'verification_completed',
  'feedback_received',
  'learning_applied',
] as const;

export type LedgerEventType = (typeof LEDGER_EVENT_TYPES)[number];

/**
 * Attempt-scoped event types: every one of these describes a single provider
 * attempt and therefore belongs to an `attemptId`.
 */
export const ATTEMPT_SCOPED_EVENT_TYPES: readonly LedgerEventType[] = [
  'attempt_started',
  'attempt_finished',
  'response_received',
  'stream_completed',
  'stream_aborted',
  'verification_completed',
];

export const REQUEST_SCOPED_EVENT_TYPES: readonly LedgerEventType[] = LEDGER_EVENT_TYPES.filter(
  (t) => !ATTEMPT_SCOPED_EVENT_TYPES.includes(t)
);

export type EventScope = 'request' | 'attempt';

export function eventScope(type: LedgerEventType): EventScope {
  return ATTEMPT_SCOPED_EVENT_TYPES.includes(type) ? 'attempt' : 'request';
}

export function isAttemptScopedEvent(type: LedgerEventType): boolean {
  return eventScope(type) === 'attempt';
}

export function isRequestScopedEvent(type: LedgerEventType): boolean {
  return eventScope(type) === 'request';
}

export const TRANSPORT_OUTCOMES = [
  'success',
  'provider_error',
  'timeout',
  'rate_limited',
  'cancelled',
  'unknown',
] as const;
export type TransportOutcome = (typeof TRANSPORT_OUTCOMES)[number];

export const RESPONSE_USABILITIES = ['usable', 'empty', 'malformed', 'tool_call'] as const;
export type ResponseUsability = (typeof RESPONSE_USABILITIES)[number];

export const TASK_OUTCOMES = ['success', 'partial', 'failure', 'unverified'] as const;
export type TaskOutcome = (typeof TASK_OUTCOMES)[number];

/**
 * Evidence provenance (§3.3). Status is explicit so unknown / unverified /
 * failed / stale / superseded evidence can be told apart instead of being
 * collapsed into "failure".
 */
export const EVIDENCE_STATUSES = [
  'observed',
  'validated',
  'independently_verified',
  'contested',
  'stale',
  'superseded',
] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export const EVIDENCE_TYPES = [
  'transport',
  'usability',
  // Response-contract / format validity (JSON valid, tool name offered, tool
  // arguments are valid JSON, finish_reason not truncated). This is NOT proof
  // that the task was completed, so it can never update task-quality posteriors.
  'schema',
  // A tool actually executed (but its postconditions are not yet verified).
  'tool_execution',
  'deterministic',
  'model',
  'human',
  'user_feedback',
] as const;

/**
 * Evidence types that can never update the task-quality posterior on their own:
 * they say nothing about whether the user's task was completed.
 */
export const NON_QUALITY_EVIDENCE_TYPES = [
  'transport',
  'usability',
  'schema',
  'tool_execution',
] as const;

/** True only for evidence types that may represent verified task quality. */
export function isQualityBearingEvidenceType(t: EvidenceType | undefined): boolean {
  // Legacy events without an evidenceType keep their previous behaviour.
  if (t === undefined) return true;
  return !(NON_QUALITY_EVIDENCE_TYPES as readonly string[]).includes(t);
}
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

export const VERIFIER_KINDS: readonly VerifierKind[] = [
  'deterministic',
  'schema',
  'exact',
  'tool',
  'validator',
  'human',
  'model',
];

export interface LearningEvent {
  eventId: string;
  requestId: string;
  /** Optional link grouping many requests into one logical agent workflow. */
  workflowId?: string;
  /**
   * One complete piece of user work (ADR-013).
   * A task run may contain several strategy runs, each of which may contain
   * several candidate trajectories.
   */
  taskRunId?: string;
  /**
   * One execution strategy and policy version being evaluated (ADR-013).
   * A strategy run groups the candidate trajectories that composed it, so a
   * strategy-level outcome can be attributed without crediting every model in
   * the strategy with full success.
   */
  strategyRunId?: string;
  /** One model-selection or orchestration decision. */
  decisionId?: string;
  attemptId?: string;
  /** Retry/fallback parent: the attempt this one retried or fell back from. */
  parentAttemptId?: string;
  type: LedgerEventType;

  /** Per-event schema version; absent means legacy v0. */
  eventSchemaVersion?: string;

  /** Niche weights at decision time (never the prompt itself). */
  taskNiche: Record<string, number>;
  featureSchemaVersion: string;

  provider?: string;
  model?: string;
  modelVersion?: string;
  /**
   * Provenance of `modelVersion` (exact / configured / mutable alias / unknown).
   * Optional for backwards compatibility with existing records; readers classify
   * missing values with `classifyExistingModelVersion`.
   */
  modelVersionSource?: ModelVersionSource;
  executionMode?: string;

  /** Eligible candidate set (canonical identities) at decision time. */
  candidateSet?: string[];
  /** Selected candidate (canonical identity). */
  selectedCandidate?: string;
  /** 1-based position of this attempt in the fallback chain. */
  attemptIndex?: number;
  /** Number of transport retries performed inside this attempt (0 = none). */
  retryCount?: number;

  predictedQuality?: number;
  posteriorUncertainty?: number;
  predictedCost?: number;
  actualCost?: number;
  latencyMs?: number;

  transportOutcome?: TransportOutcome;
  responseUsability?: ResponseUsability;
  taskOutcome?: TaskOutcome;
  failureClassification?: string;

  /** Verifier identity (explicit: who judged, and which version). */
  verifierId?: string;
  verifierVersion?: string;
  verifierKind?: VerifierKind;
  verifierScore?: number;
  /** Evaluator reliability in [0,1] applied as posterior weight. */
  verifierReliability?: number;
  verifierReliabilityReason?: string;

  /** Evidence provenance and status. */
  evidenceType?: EvidenceType;
  evidenceStatus?: EvidenceStatus;
  evidenceProvenance?: string;
  evidenceReferences?: string[];

  fallbackUsed?: boolean;
  /** Selection propensity in [0,1] for controlled randomized traffic (optional). */
  propensity?: number;
  decisionPolicyVersion: string;
  timestamp: string;
}

const FORBIDDEN_KEYS = new Set([
  'prompt',
  'messages',
  'content',
  'text',
  'apikey',
  'api_key',
  'authorization',
  'headers',
  'secret',
  'token',
  'password',
]);

/** Throws if a value carries user content or credentials. */
export function assertPrivacySafeValue(value: unknown): void {
  const walk = (v: unknown, path: string): void => {
    if (v == null || typeof v !== 'object') return;
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
        throw new Error(`record contains a private field at ${path}${k}`);
      }
      walk(child, `${path}${k}.`);
    }
  };
  walk(value, '');
}

/** Throws if an event carries user content or credentials. */
export function assertPrivacySafe(event: LearningEvent): void {
  assertPrivacySafeValue(event);
}

export interface LedgerStore {
  /** Returns false when the event was already present (idempotent). */
  append(event: LearningEvent): boolean;
  all(): LearningEvent[];
  has(eventId: string): boolean;
  /** Retention/deletion: remove every event belonging to a logical request. */
  deleteByRequestId?(requestId: string): number;
}

export class InvalidLearningEventError extends Error {
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(`Invalid LearningEvent: ${reasons.join(', ')}`);
    this.name = 'InvalidLearningEventError';
    this.reasons = reasons;
  }
}

/** Schema check shared by both ledger backends before anything is persisted. */
function assertValidForLedger(event: LearningEvent): void {
  assertPrivacySafe(event);
  const errors = validateLearningEvent(event);
  if (errors.length > 0) throw new InvalidLearningEventError(errors);
}

export class InMemoryLedger implements LedgerStore {
  private events: LearningEvent[] = [];
  private ids = new Set<string>();

  append(event: LearningEvent): boolean {
    assertValidForLedger(event);
    if (this.ids.has(event.eventId)) return false;
    this.ids.add(event.eventId);
    this.events.push(event);
    return true;
  }

  all(): LearningEvent[] {
    return [...this.events];
  }

  has(eventId: string): boolean {
    return this.ids.has(eventId);
  }

  deleteByRequestId(requestId: string): number {
    const keep: LearningEvent[] = [];
    let removed = 0;
    for (const e of this.events) {
      if (e.requestId === requestId) {
        this.ids.delete(e.eventId);
        removed++;
      } else {
        keep.push(e);
      }
    }
    this.events = keep;
    return removed;
  }
}

/**
 * Durable append-only JSONL ledger: no new dependency, crash-safe enough for a
 * single process (one JSON object per line, appended with a single write).
 * PostgreSQL is the intended backend for multi-instance deployments behind the
 * same LedgerStore interface.
 *
 * Note: JSONL is a single-process/development option. Multi-process
 * concurrency safety is a Phase 2 deliverable.
 */
export class JsonlFileLedger implements LedgerStore {
  private ids = new Set<string>();
  private offset = 0;
  private readonly lockPath: string;

  constructor(private readonly path: string) {
    this.lockPath = `${path}.lock`;
  }

  /**
   * Read newly appended complete lines since the last read. Used before every
   * append so two processes cannot both accept the same eventId.
   */
  private loadNew(): void {
    if (!existsSync(this.path)) return;
    const buf = readFileSync(this.path);
    if (buf.length < this.offset) {
      this.ids.clear();
      this.offset = 0;
    }
    if (buf.length === this.offset) return;
    const chunk = buf.subarray(this.offset);
    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl < 0) return;
    const complete = chunk.subarray(0, lastNl + 1).toString('utf8');
    this.offset += lastNl + 1;
    for (const line of complete.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LearningEvent;
        if (e && typeof e.eventId === 'string') this.ids.add(e.eventId);
      } catch {
        // A torn final line is ignored; it was never acknowledged.
      }
    }
  }

  append(event: LearningEvent): boolean {
    assertValidForLedger(event);
    mkdirSync(dirname(this.path), { recursive: true });
    return withFileLock(this.lockPath, () => {
      this.loadNew();
      if (this.ids.has(event.eventId)) return false;
      const fd = openSync(this.path, 'a');
      try {
        writeSync(fd, JSON.stringify(event) + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.ids.add(event.eventId);
      return true;
    });
  }

  all(): LearningEvent[] {
    if (!existsSync(this.path)) return [];
    const out: LearningEvent[] = [];
    for (const line of readFileSync(this.path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as LearningEvent);
      } catch {
        /* ignore torn line */
      }
    }
    return out;
  }

  has(eventId: string): boolean {
    this.loadNew();
    return this.ids.has(eventId);
  }

  deleteByRequestId(requestId: string): number {
    if (!existsSync(this.path)) return 0;
    return withFileLock(this.lockPath, () => {
      const all = this.all();
      const keep = all.filter((e) => e.requestId !== requestId);
      const removed = all.length - keep.length;
      if (removed === 0) return 0;
      const tmp = `${this.path}.tmp`;
      const fd = openSync(tmp, 'w');
      try {
        for (const e of keep) writeSync(fd, JSON.stringify(e) + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.path);
      this.ids = new Set(keep.map((e) => e.eventId));
      this.offset = 0;
      return removed;
    });
  }
}

// ============================================================
// EVENT SCHEMA VALIDATION
// ============================================================

const REQUIRED_EVENT_FIELDS = [
  'eventId',
  'requestId',
  'type',
  'timestamp',
  'decisionPolicyVersion',
  'featureSchemaVersion',
] as const;

/** Event types that must name a candidate (canonical identity) in v1 events. */
const CANDIDATE_EVENT_TYPES: readonly LedgerEventType[] = [
  'routing_decision',
  'attempt_started',
  'attempt_finished',
  'response_received',
  'stream_completed',
  'stream_aborted',
  'fallback_selected',
  'verification_completed',
];

export function eventSchemaVersionOf(e: Pick<LearningEvent, 'eventSchemaVersion'> | Record<string, unknown>): string {
  const v = (e as Record<string, unknown>).eventSchemaVersion;
  return typeof v === 'string' && v ? v : LEGACY_EVENT_SCHEMA_VERSION;
}

export interface EventValidationOptions {
  /**
   * Enforce v1 lifecycle / identity requirements even on events that do not
   * declare a version. Default false: unversioned (legacy) events remain
   * replayable and are validated for structure only.
   */
  strict?: boolean;
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Validate a memory event.
 *
 * Returns a list of human-readable error strings (empty = valid). Missing
 * required fields are reported by their bare field name so callers and tests
 * can match them consistently.
 */
export function validateLearningEvent(e: unknown, opts: EventValidationOptions = {}): string[] {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return ['<not an object>'];
  const o = e as Record<string, unknown>;
  const errors: string[] = [];

  for (const k of REQUIRED_EVENT_FIELDS) {
    if (o[k] == null || o[k] === '') errors.push(k);
  }
  if (o.workflowId != null && (typeof o.workflowId !== 'string' || !o.workflowId.trim())) {
    errors.push('workflowId');
  }

  // taskNiche: weights map of finite numbers.
  if (o.taskNiche == null || typeof o.taskNiche !== 'object' || Array.isArray(o.taskNiche)) {
    errors.push('taskNiche');
  } else {
    for (const [k, v] of Object.entries(o.taskNiche as Record<string, unknown>)) {
      if (!isFiniteNumber(v) || v < 0) {
        errors.push(`taskNiche.${k}`);
      }
    }
  }

  const typeValid = typeof o.type === 'string' && (LEDGER_EVENT_TYPES as readonly string[]).includes(o.type);
  if (o.type != null && !typeValid) errors.push('type');

  if (typeof o.timestamp === 'string' && Number.isNaN(Date.parse(o.timestamp))) {
    errors.push('timestamp');
  }

  // Per-event schema version: known versions only.
  const schemaVersion =
    o.eventSchemaVersion === undefined ? LEGACY_EVENT_SCHEMA_VERSION : o.eventSchemaVersion;
  if (
    typeof schemaVersion !== 'string' ||
    (schemaVersion !== LEGACY_EVENT_SCHEMA_VERSION && schemaVersion !== LEARNING_EVENT_SCHEMA_VERSION)
  ) {
    errors.push('eventSchemaVersion');
  }
  const isV1 = typeof schemaVersion === 'string' && schemaVersion === LEARNING_EVENT_SCHEMA_VERSION;
  const strict = opts.strict === true || isV1;

  // Canonical candidate identity.
  const hasAnyIdentity = o.provider != null || o.model != null || o.modelVersion != null;
  if (hasAnyIdentity) {
    if (typeof o.provider !== 'string' || !o.provider.trim()) errors.push('provider');
    if (typeof o.model !== 'string' || !o.model.trim()) errors.push('model');
    if (typeof o.modelVersion !== 'string' || !o.modelVersion.trim()) errors.push('modelVersion');
    if (
      typeof o.provider === 'string' &&
      o.provider.trim() &&
      typeof o.model === 'string' &&
      o.model.trim() &&
      typeof o.modelVersion === 'string' &&
      o.modelVersion.trim()
    ) {
      try {
        candidateIdentity(o.provider, o.model, o.modelVersion);
      } catch (err) {
        errors.push(`candidateIdentity: ${err instanceof CandidateIdentityError ? err.message : String(err)}`);
      }
    }
  } else if (strict && typeValid && CANDIDATE_EVENT_TYPES.includes(o.type as LedgerEventType)) {
    errors.push('provider');
    errors.push('model');
    errors.push('modelVersion');
  }

  // Lifecycle scope: request events never carry an attemptId; v1 attempt
  // events always carry one, referencing their parent requestId.
  if (typeValid) {
    const type = o.type as LedgerEventType;
    if (eventScope(type) === 'request') {
      if (o.attemptId != null) errors.push('attemptId (request-scoped event)');
    } else {
      if (o.attemptId == null) {
        if (strict) errors.push('attemptId');
      } else if (typeof o.attemptId !== 'string' || !o.attemptId.trim()) {
        errors.push('attemptId');
      }
    }
  }
  if (o.parentAttemptId != null) {
    if (typeof o.parentAttemptId !== 'string' || !o.parentAttemptId.trim()) {
      errors.push('parentAttemptId');
    } else if (o.parentAttemptId === o.attemptId) {
      errors.push('parentAttemptId (must differ from attemptId)');
    }
  }

  // Enumerated outcomes.
  if (o.modelVersionSource != null && !isModelVersionSource(o.modelVersionSource)) {
    errors.push('modelVersionSource');
  }
  if (o.transportOutcome != null && !(TRANSPORT_OUTCOMES as readonly unknown[]).includes(o.transportOutcome)) {
    errors.push('transportOutcome');
  }
  if (o.responseUsability != null && !(RESPONSE_USABILITIES as readonly unknown[]).includes(o.responseUsability)) {
    errors.push('responseUsability');
  }
  if (o.taskOutcome != null && !(TASK_OUTCOMES as readonly unknown[]).includes(o.taskOutcome)) {
    errors.push('taskOutcome');
  }

  // Decision provenance fields.
  if (o.candidateSet != null) {
    if (
      !Array.isArray(o.candidateSet) ||
      o.candidateSet.some((c) => typeof c !== 'string' || c.trim().length === 0)
    ) {
      errors.push('candidateSet');
    }
  }
  if (o.selectedCandidate != null && (typeof o.selectedCandidate !== 'string' || !o.selectedCandidate.trim())) {
    errors.push('selectedCandidate');
  }
  if (o.attemptIndex != null) {
    if (typeof o.attemptIndex !== 'number' || !Number.isInteger(o.attemptIndex) || o.attemptIndex < 1) {
      errors.push('attemptIndex');
    }
  }
  if (o.retryCount != null) {
    if (typeof o.retryCount !== 'number' || !Number.isInteger(o.retryCount) || o.retryCount < 0) {
      errors.push('retryCount');
    }
  }

  // Verifier provenance.
  if (o.verifierKind != null && !(VERIFIER_KINDS as readonly unknown[]).includes(o.verifierKind)) {
    errors.push('verifierKind');
  }
  if (o.verifierScore != null) {
    if (!isFiniteNumber(o.verifierScore) || o.verifierScore < 0 || o.verifierScore > 1) {
      errors.push('verifierScore');
    }
  }
  if (o.verifierReliability != null) {
    if (!isFiniteNumber(o.verifierReliability) || o.verifierReliability < 0 || o.verifierReliability > 1) {
      errors.push('verifierReliability');
    }
  }
  if (o.verifierId != null && typeof o.verifierId === 'string' && !o.verifierId.trim()) {
    errors.push('verifierId');
  }
  if (o.verifierVersion != null && typeof o.verifierVersion === 'string' && !o.verifierVersion.trim()) {
    errors.push('verifierVersion');
  }

  // Evidence provenance.
  if (o.evidenceStatus != null && !(EVIDENCE_STATUSES as readonly unknown[]).includes(o.evidenceStatus)) {
    errors.push('evidenceStatus');
  }
  if (o.evidenceType != null && !(EVIDENCE_TYPES as readonly unknown[]).includes(o.evidenceType)) {
    errors.push('evidenceType');
  }
  if (o.evidenceReferences != null) {
    if (
      !Array.isArray(o.evidenceReferences) ||
      o.evidenceReferences.some((r) => typeof r !== 'string')
    ) {
      errors.push('evidenceReferences');
    }
  }

  // Numeric fields that carry physical meaning.
  for (const k of ['latencyMs', 'predictedCost', 'actualCost'] as const) {
    if (o[k] != null && (!isFiniteNumber(o[k]) || (o[k] as number) < 0)) errors.push(k);
  }
  if (o.predictedQuality != null && (!isFiniteNumber(o.predictedQuality) || o.predictedQuality < 0 || o.predictedQuality > 1)) {
    errors.push('predictedQuality');
  }
  if (o.propensity != null && (!isFiniteNumber(o.propensity) || o.propensity < 0 || o.propensity > 1)) {
    errors.push('propensity');
  }
  if (o.posteriorUncertainty != null && (!isFiniteNumber(o.posteriorUncertainty) || o.posteriorUncertainty < 0)) {
    errors.push('posteriorUncertainty');
  }

  return errors;
}

/**
 * Explicit migration of a single historical event to the current *labelling*:
 * a legacy event stays legacy (v0) rather than being re-labelled v1 and then
 * failing v1 lifecycle rules. Returns a shallow copy; never mutates evidence.
 */
export function migrateLearningEvent(e: LearningEvent): LearningEvent {
  const version = eventSchemaVersionOf(e);
  return { ...e, eventSchemaVersion: version };
}

// ============================================================
// EXPORT / IMPORT / MIGRATION
// ============================================================

/** Versioned export envelope; the ledger format is the schema. */
export interface LedgerExport {
  schemaVersion: string;
  exportedAt: string;
  events: LearningEvent[];
}

export function exportLedger(store: LedgerStore, exportedAt = new Date(0).toISOString()): LedgerExport {
  return { schemaVersion: LEDGER_SCHEMA_VERSION, exportedAt, events: store.all() };
}

/**
 * Bring an exported payload to the current schema.
 *
 * Accepted:
 * - a bare array (legacy, pre-versioned) -> treated as v0 and lifted to v1;
 * - an envelope with the current schema version.
 *
 * Anything newer than this build is REJECTED rather than partially read: a
 * future event may carry fields this build would silently drop.
 */
export function migrateLedgerPayload(raw: unknown): { schemaVersion: string; events: LearningEvent[]; migratedFrom?: string } {
  if (Array.isArray(raw)) {
    return { schemaVersion: LEDGER_SCHEMA_VERSION, events: raw as LearningEvent[], migratedFrom: 'unversioned-array' };
  }
  if (!raw || typeof raw !== 'object') throw new Error('Unrecognised ledger payload');
  const o = raw as Record<string, unknown>;
  const version = typeof o.schemaVersion === 'string' ? o.schemaVersion : undefined;
  if (!version) throw new Error('Ledger payload has no schemaVersion');
  if (version !== LEDGER_SCHEMA_VERSION) {
    throw new Error(`Unsupported ledger schema version ${version} (this build understands ${LEDGER_SCHEMA_VERSION})`);
  }
  if (!Array.isArray(o.events)) throw new Error('Ledger payload events must be an array');
  return { schemaVersion: version, events: o.events as LearningEvent[] };
}

export interface ImportResult {
  imported: number;
  duplicates: number;
  skipped: number;
  skippedReasons: string[];
  migratedFrom?: string;
}

/** Idempotent import: duplicates are counted, malformed events are skipped. */
export function importLedger(store: LedgerStore, payload: unknown): ImportResult {
  const migrated = migrateLedgerPayload(payload);
  const result: ImportResult = { imported: 0, duplicates: 0, skipped: 0, skippedReasons: [], migratedFrom: migrated.migratedFrom };
  for (const e of migrated.events) {
    const errors = validateLearningEvent(e);
    if (errors.length > 0) {
      result.skipped++;
      result.skippedReasons.push(`invalid ${errors.join(',')}`);
      continue;
    }
    try {
      if (store.append(e)) result.imported++;
      else result.duplicates++;
    } catch (err) {
      result.skipped++;
      result.skippedReasons.push(err instanceof Error ? err.message : String(err));
    }
  }
  return result;
}
