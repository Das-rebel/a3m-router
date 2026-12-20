/**
 * Append-only learning ledger.
 *
 * One logical request can produce many events (decision, attempts, fallbacks,
 * stream terminal state, verification, feedback, applied update). Events are
 * idempotent by `eventId`, so replay and at-least-once delivery cannot
 * double-count evidence.
 *
 * Privacy: only features and outcomes are stored by default. Prompts, message
 * content, credentials and headers are rejected by `assertPrivacySafe`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const LEDGER_SCHEMA_VERSION = 'learning-ledger-v1';

export type LedgerEventType =
  | 'request_created'
  | 'routing_decision'
  | 'attempt_started'
  | 'attempt_finished'
  | 'response_received'
  | 'stream_completed'
  | 'stream_aborted'
  | 'fallback_selected'
  | 'verification_completed'
  | 'feedback_received'
  | 'learning_applied';

export interface LearningEvent {
  eventId: string;
  requestId: string;
  attemptId?: string;
  type: LedgerEventType;

  /** Niche weights at decision time (never the prompt itself). */
  taskNiche: Record<string, number>;
  featureSchemaVersion: string;

  provider?: string;
  model?: string;
  modelVersion?: string;
  executionMode?: string;

  predictedQuality?: number;
  posteriorUncertainty?: number;
  predictedCost?: number;
  actualCost?: number;
  latencyMs?: number;

  transportOutcome?: 'success' | 'provider_error' | 'timeout' | 'rate_limited' | 'cancelled' | 'unknown';
  responseUsability?: 'usable' | 'empty' | 'malformed' | 'tool_call';
  taskOutcome?: 'success' | 'partial' | 'failure' | 'unverified';
  verifierId?: string;
  verifierVersion?: string;
  verifierScore?: number;

  fallbackUsed?: boolean;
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

/** Throws if an event carries user content or credentials. */
export function assertPrivacySafe(event: LearningEvent): void {
  const walk = (v: unknown, path: string): void => {
    if (v == null || typeof v !== 'object') return;
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
        throw new Error(`LearningEvent contains a private field at ${path}${k}`);
      }
      walk(child, `${path}${k}.`);
    }
  };
  walk(event, '');
}

export interface LedgerStore {
  /** Returns false when the event was already present (idempotent). */
  append(event: LearningEvent): boolean;
  all(): LearningEvent[];
  has(eventId: string): boolean;
}

export class InMemoryLedger implements LedgerStore {
  private events: LearningEvent[] = [];
  private ids = new Set<string>();

  append(event: LearningEvent): boolean {
    assertPrivacySafe(event);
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
}

/**
 * Durable append-only JSONL ledger: no new dependency, crash-safe enough for a
 * single process (one JSON object per line, appended with a single write).
 * PostgreSQL is the intended backend for multi-instance deployments behind the
 * same LedgerStore interface.
 */
export class JsonlFileLedger implements LedgerStore {
  private ids = new Set<string>();
  private loaded = false;

  constructor(private readonly path: string) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.path)) return;
    for (const line of readFileSync(this.path, 'utf8').split('\n')) {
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
    assertPrivacySafe(event);
    this.load();
    if (this.ids.has(event.eventId)) return false;
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(event) + '\n', 'utf8');
    this.ids.add(event.eventId);
    return true;
  }

  all(): LearningEvent[] {
    this.load();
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
    this.load();
    return this.ids.has(eventId);
  }
}
