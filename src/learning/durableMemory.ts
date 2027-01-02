/**
 * Durable memory factory + gateway lifecycle recorder (V4 Phase 2).
 *
 * `createMemoryStore` selects:
 * - SQLite via built-in `node:sqlite` when available (Node >= 22.5): ACID,
 *   WAL, cross-process safe, UNIQUE ids -> durable production default.
 * - Lock-protected JSONL fallback otherwise.
 *
 * `GatewayMemory` turns gateway lifecycle facts into:
 * - a RequestRecord + AttemptRecord(s) in the durable episode store, and
 * - versioned LearningEvents in the durable ledger.
 *
 * Every write is wrapped so a memory failure degrades safely: it is logged and
 * the request is never failed because memory is unavailable.
 */

import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  InMemoryLedger,
  JsonlFileLedger,
  InvalidLearningEventError,
  LEARNING_EVENT_SCHEMA_VERSION,
  validateLearningEvent,
  type LearningEvent,
  type LedgerStore,
  type LedgerEventType,
  type TransportOutcome,
  type ResponseUsability,
} from './eventLedger';
import {
  ATTEMPT_RECORD_SCHEMA_VERSION,
  EPISODE_SCHEMA_VERSION,
  InMemoryEpisodeStore,
  InvalidEpisodeError,
  JsonlEpisodeStore,
  REQUEST_RECORD_SCHEMA_VERSION,
  loadNodeSqlite,
  validateAttemptRecord,
  type AttemptEconomics,
  validateRequestRecord,
  type AttemptRecord,
  type AttemptVerification,
  type Episode,
  type EpisodeStore,
  type RequestRecord,
} from './episodeStore';
import { TASK_SIGNATURE_SCHEMA_VERSION, deriveTaskSignature, type TaskSignature } from './taskSignature';
import type { ModelVersionSource } from '../identity/modelVersionProvenance';
import { LearningProjection, type LearningProjectionStats } from './learningProjection';
import { VERSION } from '../version';

// ============================================================
// STORE INTERFACES
// ============================================================

export interface MemoryStore extends LedgerStore, EpisodeStore {
  readonly path?: string;
  diagnostics(): string[];
  close(): void;
}

export type MemoryPreference = 'auto' | 'sqlite' | 'jsonl' | 'memory';

export interface MemoryFactoryOptions {
  dir: string;
  prefer?: MemoryPreference;
  retentionDays?: number;
}

export const DEFAULT_RETENTION_DAYS = 30;
export const MEMORY_DB_FILENAME = 'memory.sqlite';
export const MEMORY_EVENTS_FILENAME = 'events.jsonl';
export const MEMORY_EPISODES_FILENAME = 'episodes.jsonl';

// ============================================================
// IN-MEMORY / JSONL COMBINED STORES
// ============================================================

export class InMemoryMemoryStore extends InMemoryEpisodeStore implements MemoryStore {
  private readonly ledger = new InMemoryLedger();

  append(event: LearningEvent): boolean {
    return this.ledger.append(event);
  }
  all(): LearningEvent[] {
    return this.ledger.all();
  }
  has(eventId: string): boolean {
    return this.ledger.has(eventId);
  }
  diagnostics(): string[] {
    return ['in-memory store (not durable)'];
  }
}

export class JsonlMemoryStore extends JsonlEpisodeStore implements MemoryStore {
  private readonly ledger: JsonlFileLedger;

  constructor(episodesPath: string, eventsPath: string) {
    super(episodesPath);
    this.ledger = new JsonlFileLedger(eventsPath);
  }

  append(event: LearningEvent): boolean {
    return this.ledger.append(event);
  }
  all(): LearningEvent[] {
    return this.ledger.all();
  }
  has(eventId: string): boolean {
    return this.ledger.has(eventId);
  }
  deleteRequest(requestId: string): number {
    let removed = super.deleteRequest(requestId);
    try {
      removed += this.ledger.deleteByRequestId?.(requestId) ?? 0;
    } catch {
      /* best effort; episode record is the primary deletion */
    }
    return removed;
  }

  diagnostics(): string[] {
    return [
      'node:sqlite unavailable -> using lock-protected JSONL fallback (single-writer performance, cross-process idempotent)',
    ];
  }
}

// ============================================================
// SQLITE COMBINED STORE (durable production default)
// ============================================================

type SqliteDb = import('node:sqlite').DatabaseSync;

function isBusyError(err: unknown): boolean {
  return /busy|locked/i.test(String((err as Error)?.message ?? err));
}

function sleepMs(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

/**
 * SQLite-backed ledger + episode store using built-in `node:sqlite`.
 *
 * ACID, WAL journal, cross-process safe (SQLite locks writers; PRIMARY KEY
 * constraints give cross-process idempotency), with UNIQUE ids.
 */
export class SqliteMemoryStore implements MemoryStore {
  readonly kind = 'sqlite' as const;
  readonly path: string;
  private readonly db: SqliteDb;
  private closed = false;

  constructor(path: string) {
    const sqlite = loadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite is not available in this runtime');
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new sqlite.DatabaseSync(path);
    // Set busy_timeout FIRST: switching to WAL needs a write lock, and a
    // concurrent process may hold it during first-open.
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.retry(() => this.db.exec('PRAGMA journal_mode = WAL;'));
    this.retry(() => this.db.exec('PRAGMA synchronous = NORMAL;'));
    this.initSchema();
  }

  private retry<T>(fn: () => T, maxAttempts = 12): T {
    let lastErr: unknown;
    for (let i = 0; i < maxAttempts; i++) {
      try {
        return fn();
      } catch (err) {
        lastErr = err;
        if (!isBusyError(err) || i === maxAttempts - 1) throw err;
        sleepMs(20 * (i + 1));
      }
    }
    throw lastErr;
  }

  private initSchema(): void {
    this.retry(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS a3m_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ledger_events (
          event_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL,
          type TEXT NOT NULL,
          schema_version TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ledger_events_request ON ledger_events(request_id);
        CREATE TABLE IF NOT EXISTS requests (
          request_id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL,
          schema_version TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          expires_at TEXT,
          retention_class TEXT NOT NULL DEFAULT 'default',
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_requests_timestamp ON requests(timestamp);
        CREATE INDEX IF NOT EXISTS idx_requests_expires ON requests(expires_at);
        CREATE TABLE IF NOT EXISTS attempts (
          attempt_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL REFERENCES requests(request_id) ON DELETE CASCADE,
          schema_version TEXT NOT NULL,
          candidate_id TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_attempts_request ON attempts(request_id);
        CREATE INDEX IF NOT EXISTS idx_attempts_candidate ON attempts(candidate_id);
      `);
      const row = this.db.prepare("SELECT value FROM a3m_meta WHERE key = 'schema_version'").get() as
        | { value?: string }
        | undefined;
      if (row?.value && row.value !== EPISODE_SCHEMA_VERSION) {
        throw new Error(
          `Unsupported memory schema version ${row.value} (this build understands ${EPISODE_SCHEMA_VERSION})`
        );
      }
      if (!row) {
        this.db
          .prepare("INSERT OR IGNORE INTO a3m_meta (key, value) VALUES ('schema_version', ?)")
          .run(EPISODE_SCHEMA_VERSION);
      }
    });
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Memory store is closed');
  }

  private tx<T>(fn: () => T): T {
    return this.retry(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* ignore rollback failure */
        }
        throw err;
      }
    });
  }

  // ---- ledger ----

  append(event: LearningEvent): boolean {
    this.assertOpen();
    const errors = validateLearningEvent(event);
    if (errors.length > 0) throw new InvalidLearningEventError(errors);
    const res = this.retry(() =>
      this.db
        .prepare(
          `INSERT OR IGNORE INTO ledger_events (event_id, request_id, type, schema_version, timestamp, record_json)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          event.eventId,
          event.requestId,
          event.type,
          event.eventSchemaVersion ?? 'learning-event-v0',
          event.timestamp,
          JSON.stringify(event)
        )
    );
    return Number(res.changes) > 0;
  }

  all(): LearningEvent[] {
    this.assertOpen();
    const rows = this.retry(() =>
      this.db
        .prepare('SELECT record_json FROM ledger_events ORDER BY timestamp ASC, event_id ASC')
        .all() as Array<{ record_json: string }>
    );
    const out: LearningEvent[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.record_json) as LearningEvent);
      } catch {
        /* skip corrupt row */
      }
    }
    return out;
  }

  has(eventId: string): boolean {
    this.assertOpen();
    const row = this.retry(() =>
      this.db.prepare('SELECT 1 AS one FROM ledger_events WHERE event_id = ?').get(eventId)
    );
    return !!row;
  }

  // ---- episodes ----

  appendRequest(record: RequestRecord): boolean {
    this.assertOpen();
    const errors = validateRequestRecord(record);
    if (errors.length > 0) throw new InvalidEpisodeError('request', errors);
    const res = this.retry(() =>
      this.db
        .prepare(
          `INSERT OR IGNORE INTO requests
             (request_id, idempotency_key, schema_version, timestamp, expires_at, retention_class, record_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.requestId,
          record.idempotencyKey,
          record.schemaVersion,
          record.timestamp,
          record.expiresAt ?? null,
          record.retentionClass ?? 'default',
          JSON.stringify(record)
        )
    );
    return Number(res.changes) > 0;
  }

  appendAttempt(record: AttemptRecord): boolean {
    this.assertOpen();
    const errors = validateAttemptRecord(record);
    if (errors.length > 0) throw new InvalidEpisodeError('attempt', errors);
    const res = this.retry(() =>
      this.db
        .prepare(
          `INSERT OR IGNORE INTO attempts
             (attempt_id, request_id, schema_version, candidate_id, timestamp, record_json)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.attemptId,
          record.requestId,
          record.schemaVersion,
          record.candidateId,
          record.timestamp,
          JSON.stringify(record)
        )
    );
    return Number(res.changes) > 0;
  }

  getRequest(requestId: string): RequestRecord | null {
    this.assertOpen();
    const row = this.retry(() =>
      this.db.prepare('SELECT record_json FROM requests WHERE request_id = ?').get(requestId)
    ) as { record_json?: string } | undefined;
    if (!row?.record_json) return null;
    try {
      return JSON.parse(row.record_json) as RequestRecord;
    } catch {
      return null;
    }
  }

  getAttempt(attemptId: string): AttemptRecord | null {
    this.assertOpen();
    const row = this.retry(() =>
      this.db.prepare('SELECT record_json FROM attempts WHERE attempt_id = ?').get(attemptId)
    ) as { record_json?: string } | undefined;
    if (!row?.record_json) return null;
    try {
      return JSON.parse(row.record_json) as AttemptRecord;
    } catch {
      return null;
    }
  }

  listRequests(): RequestRecord[] {
    this.assertOpen();
    const rows = this.retry(() =>
      this.db
        .prepare('SELECT record_json FROM requests ORDER BY timestamp ASC, request_id ASC')
        .all() as Array<{ record_json: string }>
    );
    const out: RequestRecord[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.record_json) as RequestRecord);
      } catch {
        /* skip corrupt row */
      }
    }
    return out;
  }

  listAttempts(requestId?: string): AttemptRecord[] {
    this.assertOpen();
    const rows = requestId
      ? this.retry(() =>
          this.db
            .prepare('SELECT record_json FROM attempts WHERE request_id = ? ORDER BY timestamp ASC, attempt_id ASC')
            .all(requestId) as Array<{ record_json: string }>
        )
      : this.retry(() =>
          this.db
            .prepare('SELECT record_json FROM attempts ORDER BY timestamp ASC, attempt_id ASC')
            .all() as Array<{ record_json: string }>
        );
    const out: AttemptRecord[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.record_json) as AttemptRecord);
      } catch {
        /* skip corrupt row */
      }
    }
    return out;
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
    this.assertOpen();
    return this.tx(() => {
      const e = this.db.prepare('DELETE FROM ledger_events WHERE request_id = ?').run(requestId);
      const a = this.db.prepare('DELETE FROM attempts WHERE request_id = ?').run(requestId);
      const r = this.db.prepare('DELETE FROM requests WHERE request_id = ?').run(requestId);
      return Number(e.changes) + Number(a.changes) + Number(r.changes);
    });
  }

  deleteExpired(nowMs: number = Date.now()): number {
    this.assertOpen();
    const cutoff = new Date(nowMs).toISOString();
    const ids = this.retry(() =>
      this.db
        .prepare('SELECT request_id FROM requests WHERE expires_at IS NOT NULL AND expires_at <= ?')
        .all(cutoff) as Array<{ request_id: string }>
    );
    let deleted = 0;
    for (const row of ids) deleted += this.deleteRequest(row.request_id);
    return deleted;
  }

  countRequests(): number {
    this.assertOpen();
    const row = this.retry(() => this.db.prepare('SELECT COUNT(*) AS n FROM requests').get()) as { n?: number };
    return Number(row?.n ?? 0);
  }

  countAttempts(): number {
    this.assertOpen();
    const row = this.retry(() => this.db.prepare('SELECT COUNT(*) AS n FROM attempts').get()) as { n?: number };
    return Number(row?.n ?? 0);
  }

  diagnostics(): string[] {
    return [`sqlite durable store (WAL) at ${this.path}`];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}

// ============================================================
// FACTORY
// ============================================================

/**
 * Create the best available durable memory store for `opts.dir`.
 *
 * Explicit `prefer` is honoured; `auto` selects SQLite when `node:sqlite` is
 * available and falls back to the lock-protected JSONL store otherwise.
 */
export function createMemoryStore(opts: MemoryFactoryOptions): MemoryStore {
  const prefer = opts.prefer ?? 'auto';
  if (prefer === 'memory') return new InMemoryMemoryStore();

  if (prefer === 'sqlite' || (prefer === 'auto' && loadNodeSqlite())) {
    try {
      return new SqliteMemoryStore(join(opts.dir, MEMORY_DB_FILENAME));
    } catch (err) {
      if (prefer === 'sqlite') throw err;
      // fall through to JSONL on unexpected SQLite failure
    }
  }

  return new JsonlMemoryStore(
    join(opts.dir, MEMORY_EPISODES_FILENAME),
    join(opts.dir, MEMORY_EVENTS_FILENAME)
  );
}

// ============================================================
// GATEWAY MEMORY RECORDER
// ============================================================

export interface MemoryConfig {
  enabled: boolean;
  dir: string;
  retentionDays: number;
  prefer: MemoryPreference;
  /** Maintain the derived posterior/ecology projection from durable events. */
  projectionEnabled: boolean;
}

function envBool(v: string | undefined): boolean | undefined {
  if (v == null || v === '') return undefined;
  return !['0', 'false', 'no', 'off'].includes(v.trim().toLowerCase());
}

export function loadMemoryConfig(env: NodeJS.ProcessEnv = process.env): MemoryConfig {
  const explicitEnabled = envBool(env.A3M_MEMORY_ENABLED);
  // Enabled by default in production; disabled under NODE_ENV=test unless
  // explicitly enabled so unit tests do not write to the user's home dir.
  const enabled = explicitEnabled !== undefined ? explicitEnabled : env.NODE_ENV !== 'test';
  const dir = env.A3M_MEMORY_DIR?.trim() || join(homedir(), '.a3m-router', 'memory');
  const retentionRaw = Number.parseInt(env.A3M_MEMORY_RETENTION_DAYS ?? '', 10);
  const retentionDays = Number.isFinite(retentionRaw) && retentionRaw >= 0 ? retentionRaw : DEFAULT_RETENTION_DAYS;
  const backend = (env.A3M_MEMORY_BACKEND ?? 'auto').trim().toLowerCase();
  const prefer: MemoryPreference =
    backend === 'sqlite' || backend === 'jsonl' || backend === 'memory' ? backend : 'auto';
  const projectionRaw = envBool(env.A3M_MEMORY_PROJECTION);
  const projectionEnabled = projectionRaw !== undefined ? projectionRaw : true;
  return { enabled, dir, retentionDays, prefer, projectionEnabled };
}

export interface RequestRecordInput {
  requestId: string;
  prompt: string;
  candidateSet: string[];
  selectedCandidate: string | null;
  endpoint: string;
  streaming: boolean;
  requestedModel?: string;
  hasTools?: boolean;
  toolNames?: string[];
  decisionProvenance?: Record<string, string | number | boolean | null>;
  /** Selection propensity in [0,1] for controlled randomized traffic (optional). */
  propensity?: number;
  timestamp?: string;
}

export interface AttemptInput {
  requestId: string;
  attemptId: string;
  attemptIndex: number;
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  /** Provenance of `modelVersion` (exact / configured / mutable alias / unknown). */
  modelVersionSource?: ModelVersionSource;
  parentAttemptId?: string;
  fallbackUsed: boolean;
  taskNiche: Record<string, number>;
  featureSchemaVersion: string;
  executionMode: 'stream' | 'non_stream';
  /** Transport retries performed inside this attempt (0 = none). */
  retryCount?: number;
  startedAt?: string;
}

export interface AttemptFinishInput extends AttemptInput {
  transportOutcome: TransportOutcome;
  responseUsability?: ResponseUsability;
  latencyMs?: number;
  actualCost?: number;
  failureClassification?: string;
  verification?: AttemptVerification;
  /** Observed session/cache/token economics for this attempt. */
  economics?: AttemptEconomics;
  completedAt?: string;
}

export interface GatewayMemoryOptions {
  store: MemoryStore;
  routerVersion: string;
  decisionPolicyVersion: string;
  retentionDays?: number;
  /**
   * Maintain a derived PosteriorStore/EcologicalMemory projection from the
   * durable ledger events (default true). Rebuilt from the event log on
   * construction, then updated as new events are recorded. Never affects
   * production selection.
   */
  enableProjection?: boolean;
  onError?: (message: string) => void;
}

/**
 * Gateway lifecycle recorder. Every method is noexcept: memory write failures
 * never fail a user request.
 */
export class GatewayMemory {
  private readonly store: MemoryStore;
  private readonly routerVersion: string;
  private readonly decisionPolicyVersion: string;
  private readonly retentionDays: number;
  private readonly onError?: (message: string) => void;
  private readonly projection: LearningProjection | null;
  private errorCount = 0;
  private warned = false;

  constructor(opts: GatewayMemoryOptions) {
    this.store = opts.store;
    this.routerVersion = opts.routerVersion;
    this.decisionPolicyVersion = opts.decisionPolicyVersion;
    this.retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.onError = opts.onError;
    this.projection = opts.enableProjection === false ? null : new LearningProjection();
    if (this.projection) {
      try {
        // Derived projection: rebuild from the durable event log on startup.
        this.projection.rebuild(this.store.all());
      } catch (err) {
        this.degrade('projectionRebuild', err);
      }
    }
  }

  /**
   * Derived posterior/ecology state from real gateway outcomes, or null when
   * projections are disabled. Rebuildable from the durable event log.
   */
  getProjection(): LearningProjection | null {
    return this.projection;
  }

  projectionStats(): LearningProjectionStats | null {
    return this.projection?.stats() ?? null;
  }

  projectionState(): ReturnType<LearningProjection['exportState']> | null {
    return this.projection?.exportState() ?? null;
  }

  private degrade(where: string, err: unknown): void {
    this.errorCount++;
    if (!this.warned) {
      this.warned = true;
      const msg = `[a3m-memory] ${where} failed (degrading safely, requests unaffected): ${
        err instanceof Error ? err.message : String(err)
      }`;
      try {
        this.onError?.(msg);
      } catch {
        /* ignore */
      }
    }
  }

  /** Total degraded-write count (observability/tests). */
  degradedWrites(): number {
    return this.errorCount;
  }

  private makeEvent(
    type: LedgerEventType,
    fields: Partial<LearningEvent> & {
      eventId: string;
      requestId: string;
      taskNiche: Record<string, number>;
      featureSchemaVersion: string;
    }
  ): LearningEvent {
    return {
      eventSchemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
      decisionPolicyVersion: this.decisionPolicyVersion,
      timestamp: new Date().toISOString(),
      ...fields,
      type,
    };
  }

  private appendEvent(event: LearningEvent): void {
    try {
      const errors = validateLearningEvent(event);
      if (errors.length > 0) throw new InvalidLearningEventError(errors);
      const added = this.store.append(event);
      // Keep the derived learning projection in step with new real outcomes.
      if (added && this.projection) {
        try {
          this.projection.apply(event);
        } catch (err) {
          this.degrade(`projection.apply(${event.type})`, err);
        }
      }
    } catch (err) {
      this.degrade(`appendEvent(${event.type})`, err);
    }
  }

  /** Records the logical request and its routing decision. */
  recordRequest(input: RequestRecordInput): RequestRecord | null {
    try {
      const signature: TaskSignature = deriveTaskSignature({
        prompt: input.prompt,
        streaming: input.streaming,
        hasTools: input.hasTools,
        toolNames: input.toolNames,
      });
      const nowMs = input.timestamp ? Date.parse(input.timestamp) : Date.now();
      const expiresAt =
        this.retentionDays > 0
          ? new Date(nowMs + this.retentionDays * 24 * 60 * 60 * 1000).toISOString()
          : null;
      const record: RequestRecord = {
        schemaVersion: REQUEST_RECORD_SCHEMA_VERSION,
        requestId: input.requestId,
        idempotencyKey: `${input.requestId}:request`,
        taskSignature: signature,
        candidateSet: [...input.candidateSet],
        selectedCandidate: input.selectedCandidate,
        ...(input.propensity != null ? { propensity: input.propensity } : {}),
        decisionPolicyVersion: this.decisionPolicyVersion,
        routerVersion: this.routerVersion,
        decisionProvenance: input.decisionProvenance,
        executionContext: {
          endpoint: input.endpoint,
          streaming: input.streaming,
          ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
        },
        retentionClass: 'default',
        expiresAt,
        timestamp: input.timestamp ?? new Date(nowMs).toISOString(),
      };
      this.store.appendRequest(record);

      const selected = input.selectedCandidate
        ? parseIdentitySafe(input.selectedCandidate)
        : null;

      this.appendEvent(
        this.makeEvent('request_created', {
          eventId: `${input.requestId}:request_created`,
          requestId: input.requestId,
          taskNiche: signature.taskNiche,
          featureSchemaVersion: signature.featureSchemaVersion,
          executionMode: signature.executionMode,
          provider: selected?.provider,
          model: selected?.model,
          modelVersion: selected?.modelVersion,
          candidateSet: input.candidateSet,
          selectedCandidate: input.selectedCandidate ?? undefined,
          propensity: input.propensity,
          timestamp: record.timestamp,
        })
      );

      if (selected) {
        this.appendEvent(
          this.makeEvent('routing_decision', {
            eventId: `${input.requestId}:routing_decision`,
            requestId: input.requestId,
            taskNiche: signature.taskNiche,
            featureSchemaVersion: signature.featureSchemaVersion,
            executionMode: signature.executionMode,
            provider: selected.provider,
            model: selected.model,
            modelVersion: selected.modelVersion,
            candidateSet: input.candidateSet,
            selectedCandidate: input.selectedCandidate ?? undefined,
            evidenceStatus: 'observed',
            evidenceType: 'transport',
            timestamp: record.timestamp,
          })
        );
      }
      return record;
    } catch (err) {
      this.degrade('recordRequest', err);
      return null;
    }
  }

  recordAttemptStart(input: AttemptInput): void {
    this.appendEvent(
      this.makeEvent('attempt_started', {
        eventId: `${input.attemptId}:attempt_started`,
        requestId: input.requestId,
        attemptId: input.attemptId,
        parentAttemptId: input.parentAttemptId,
        taskNiche: input.taskNiche,
        featureSchemaVersion: input.featureSchemaVersion,
        executionMode: input.executionMode,
        provider: input.provider,
        model: input.model,
        modelVersion: input.modelVersion,
        modelVersionSource: input.modelVersionSource,
        fallbackUsed: input.fallbackUsed,
        attemptIndex: input.attemptIndex,
        evidenceStatus: 'observed',
        evidenceType: 'transport',
        timestamp: input.startedAt ?? new Date().toISOString(),
      })
    );
  }

  recordAttemptFinish(input: AttemptFinishInput): AttemptRecord | null {
    try {
      const completedAt = input.completedAt ?? new Date().toISOString();
      const startedAt = input.startedAt ?? completedAt;
      const record: AttemptRecord = {
        schemaVersion: ATTEMPT_RECORD_SCHEMA_VERSION,
        attemptId: input.attemptId,
        requestId: input.requestId,
        attemptIndex: input.attemptIndex,
        retryCount: input.retryCount ?? 0,
        candidateId: input.candidateId,
        provider: input.provider,
        model: input.model,
        modelVersion: input.modelVersion,
        ...(input.modelVersionSource ? { modelVersionSource: input.modelVersionSource } : {}),
        parentAttemptId: input.parentAttemptId,
        fallbackUsed: input.fallbackUsed,
        transportOutcome: input.transportOutcome,
        responseUsability: input.responseUsability,
        verification: input.verification,
        latencyMs: input.latencyMs,
        actualCost: input.actualCost,
        failureClassification: input.failureClassification,
        ...(input.economics ? { economics: input.economics } : {}),
        timestamp: startedAt,
        completedAt,
      };
      this.store.appendAttempt(record);

      this.appendEvent(
        this.makeEvent('attempt_finished', {
          eventId: `${input.attemptId}:attempt_finished`,
          requestId: input.requestId,
          attemptId: input.attemptId,
          parentAttemptId: input.parentAttemptId,
          taskNiche: input.taskNiche,
          featureSchemaVersion: input.featureSchemaVersion,
          executionMode: input.executionMode,
          provider: input.provider,
          model: input.model,
          modelVersion: input.modelVersion,
          modelVersionSource: input.modelVersionSource,
          fallbackUsed: input.fallbackUsed,
          attemptIndex: input.attemptIndex,
          retryCount: input.retryCount ?? 0,
          transportOutcome: input.transportOutcome,
          responseUsability: input.responseUsability,
          latencyMs: input.latencyMs,
          actualCost: input.actualCost,
          failureClassification: input.failureClassification,
          evidenceStatus: 'observed',
          evidenceType: 'transport',
          timestamp: completedAt,
        })
      );

      if (input.responseUsability) {
        this.appendEvent(
          this.makeEvent('response_received', {
            eventId: `${input.attemptId}:response_received`,
            requestId: input.requestId,
            attemptId: input.attemptId,
            taskNiche: input.taskNiche,
            featureSchemaVersion: input.featureSchemaVersion,
            executionMode: input.executionMode,
            provider: input.provider,
            model: input.model,
            modelVersion: input.modelVersion,
            modelVersionSource: input.modelVersionSource,
            transportOutcome: input.transportOutcome,
            responseUsability: input.responseUsability,
            evidenceStatus: 'observed',
            evidenceType: 'usability',
            timestamp: completedAt,
          })
        );
      }

      if (input.verification) {
        const v = input.verification;
        this.appendEvent(
          this.makeEvent('verification_completed', {
            eventId: `${input.attemptId}:verification_completed`,
            requestId: input.requestId,
            attemptId: input.attemptId,
            taskNiche: input.taskNiche,
            featureSchemaVersion: input.featureSchemaVersion,
            executionMode: input.executionMode,
            provider: input.provider,
            model: input.model,
            modelVersion: input.modelVersion,
            modelVersionSource: input.modelVersionSource,
            taskOutcome: v.outcome,
            verifierId: v.verifierId,
            verifierVersion: v.verifierVersion,
            verifierKind: v.verifierKind,
            verifierScore: v.verifierScore,
            verifierReliability: v.verifierReliability,
            verifierReliabilityReason: v.evidenceProvenance,
            evidenceStatus: v.evidenceStatus ?? 'observed',
            evidenceType:
              v.evidenceType ?? (v.verifierKind === 'model' ? 'model' : 'deterministic'),
            evidenceProvenance: v.evidenceProvenance,
            evidenceReferences: v.evidenceReferences,
            timestamp: completedAt,
          })
        );
      }
      return record;
    } catch (err) {
      this.degrade('recordAttemptFinish', err);
      return null;
    }
  }

  recordFallback(
    requestId: string,
    attemptId: string,
    candidateIdentityId: string,
    attemptIndex: number,
    parentAttemptId?: string
  ): void {
    try {
      const parsed = parseIdentitySafe(candidateIdentityId);
      this.appendEvent(
        this.makeEvent('fallback_selected', {
          eventId: `${requestId}:fallback:${attemptId}`,
          requestId,
          attemptId: undefined,
          parentAttemptId,
          taskNiche: {},
          featureSchemaVersion: TASK_SIGNATURE_SCHEMA_VERSION,
          provider: parsed.provider,
          model: parsed.model,
          modelVersion: parsed.modelVersion,
          fallbackUsed: true,
          attemptIndex,
          evidenceStatus: 'observed',
          evidenceType: 'transport',
          timestamp: new Date().toISOString(),
        })
      );
    } catch (err) {
      this.degrade('recordFallback', err);
    }
  }

  recordStreamTerminal(input: {
    requestId: string;
    attemptId: string;
    candidateIdentityId: string;
    type: 'stream_completed' | 'stream_aborted';
    taskNiche: Record<string, number>;
    featureSchemaVersion: string;
    latencyMs?: number;
  }): void {
    try {
      const parsed = parseIdentitySafe(input.candidateIdentityId);
      this.appendEvent(
        this.makeEvent(input.type, {
          eventId: `${input.attemptId}:${input.type}`,
          requestId: input.requestId,
          attemptId: input.attemptId,
          taskNiche: input.taskNiche,
          featureSchemaVersion: input.featureSchemaVersion,
          executionMode: 'stream',
          provider: parsed.provider,
          model: parsed.model,
          modelVersion: parsed.modelVersion,
          latencyMs: input.latencyMs,
          transportOutcome: input.type === 'stream_completed' ? 'success' : 'provider_error',
          responseUsability: input.type === 'stream_completed' ? 'usable' : undefined,
          evidenceStatus: 'observed',
          evidenceType: 'transport',
          timestamp: new Date().toISOString(),
        })
      );
    } catch (err) {
      this.degrade('recordStreamTerminal', err);
    }
  }

  storeKind(): string {
    return this.store.kind;
  }

  storePath(): string | undefined {
    return this.store.path;
  }

  // Read access for replay, evaluation and tests.
  episodes(): Episode[] {
    return this.store.episodes();
  }

  getEpisode(requestId: string): Episode | null {
    return this.store.getEpisode(requestId);
  }

  events(): LearningEvent[] {
    return this.store.all();
  }

  deleteExpired(nowMs?: number): number {
    return this.store.deleteExpired(nowMs);
  }

  deleteRequest(requestId: string): number {
    return this.store.deleteRequest(requestId);
  }

  close(): void {
    try {
      this.store.close();
    } catch {
      /* ignore */
    }
  }
}

function parseIdentitySafe(id: string): { provider: string; model: string; modelVersion: string } {
  const at = id.lastIndexOf('@');
  const pm = at > 0 ? id.slice(0, at) : id;
  const modelVersion = at > 0 ? id.slice(at + 1) : 'unknown';
  const slash = pm.indexOf('/');
  if (slash <= 0) return { provider: 'unknown', model: pm || 'unknown', modelVersion };
  return { provider: pm.slice(0, slash), model: pm.slice(slash + 1), modelVersion };
}

// ============================================================
// GATEWAY SINGLETON
// ============================================================

let gatewayMemorySingleton: GatewayMemory | null = null;
let gatewayMemoryFailed = false;
let retentionTimer: ReturnType<typeof setInterval> | null = null;
export const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

export const DEFAULT_ROUTER_VERSION = VERSION;
export const DEFAULT_DECISION_POLICY_VERSION = 'legacy-policy-v1';

/**
 * Get the process-wide gateway memory recorder, or null when memory is
 * disabled or unavailable (safe degradation: never throws).
 */
export function getGatewayMemory(env: NodeJS.ProcessEnv = process.env): GatewayMemory | null {
  if (gatewayMemorySingleton) return gatewayMemorySingleton;
  if (gatewayMemoryFailed) return null;
  const cfg = loadMemoryConfig(env);
  if (!cfg.enabled) return null;
  try {
    const store = createMemoryStore({
      dir: cfg.dir,
      prefer: cfg.prefer,
      retentionDays: cfg.retentionDays,
    });
    try {
      store.deleteExpired();
    } catch {
      /* retention best effort */
    }
    const mem = new GatewayMemory({
      store,
      routerVersion: env.A3M_ROUTER_VERSION?.trim() || DEFAULT_ROUTER_VERSION,
      decisionPolicyVersion: env.A3M_DECISION_POLICY_VERSION?.trim() || DEFAULT_DECISION_POLICY_VERSION,
      retentionDays: cfg.retentionDays,
      enableProjection: cfg.projectionEnabled,
      onError: (msg) => console.error(msg),
    });
    gatewayMemorySingleton = mem;
    // Periodic retention pruning (unref'd so it never holds the process open).
    const rawInterval = Number.parseInt(env.A3M_MEMORY_PRUNE_INTERVAL_MS ?? '', 10);
    const intervalMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? rawInterval : DEFAULT_PRUNE_INTERVAL_MS;
    if (intervalMs > 0) {
      retentionTimer = setInterval(() => {
        try {
          mem.deleteExpired();
        } catch {
          /* best effort */
        }
      }, intervalMs);
      if (typeof (retentionTimer as any).unref === 'function') (retentionTimer as any).unref();
    }
    const pStats = mem.projectionStats();
    console.log(
      `[a3m-memory] durable memory enabled (${store.kind}) at ${store.path ?? '<memory>'} retention=${cfg.retentionDays}d` +
        (pStats
          ? ` learningProjection={applied:${pStats.applied},skipped:${pStats.skipped},duplicates:${pStats.duplicates}}`
          : '')
    );
    return mem;
  } catch (err) {
    gatewayMemoryFailed = true;
    console.error(
      `[a3m-memory] durable memory unavailable, continuing without it: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return null;
  }
}

/** Test hook: drop the singleton so config/backend changes take effect. */
export function resetGatewayMemoryForTests(): void {
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
  gatewayMemorySingleton?.close();
  gatewayMemorySingleton = null;
  gatewayMemoryFailed = false;
}
