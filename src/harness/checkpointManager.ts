/**
 * Checkpoints for resumable harness runs.
 *
 * Only resumption metadata is persisted: task id, plan/step state, candidate
 * ids, counters, tool call ids and SAFE tool outputs, timestamps, terminal
 * status. Prompts and user content are rejected.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type TerminalStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'budget-exhausted'
  | 'verification-failed'
  | 'partial';

export interface Checkpoint {
  schemaVersion: string;
  taskId: string;
  planMode: string;
  stepIndex: number;
  candidateIds: string[];
  modelCalls: number;
  toolCalls: number;
  costUsd: number;
  toolCallIds: string[];
  /** Tool outputs only; truncated and never full prompts. */
  safeOutputs: Record<string, string>;
  createdAtMs: number;
  updatedAtMs: number;
  terminalStatus: TerminalStatus;
  policyVersion: string;
}

export const CHECKPOINT_SCHEMA_VERSION = 'checkpoint-v1';
export const MAX_SAFE_OUTPUT_CHARS = 2000;
export const MAX_CHECKPOINT_BYTES = 64 * 1024;

const FORBIDDEN_KEYS = new Set(['prompt', 'messages', 'content', 'text', 'apikey', 'api_key', 'authorization', 'headers', 'secret', 'token', 'password']);

/** Throws if a checkpoint carries prompts or credentials. */
export function assertCheckpointSafe(cp: Checkpoint): void {
  const walk = (v: unknown, path: string): void => {
    if (v == null || typeof v !== 'object') return;
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
        throw new Error(`Checkpoint contains a private field at ${path}${k}`);
      }
      walk(child, `${path}${k}.`);
    }
  };
  walk(cp, '');
}

/** Truncate outputs and bound the serialized size. */
export function sanitizeCheckpoint(cp: Checkpoint): Checkpoint {
  const safeOutputs: Record<string, string> = {};
  for (const [k, v] of Object.entries(cp.safeOutputs)) {
    safeOutputs[k] = String(v).slice(0, MAX_SAFE_OUTPUT_CHARS);
  }
  const out: Checkpoint = { ...cp, safeOutputs, toolCallIds: cp.toolCallIds.slice(0, 100), candidateIds: cp.candidateIds.slice(0, 50) };
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_CHECKPOINT_BYTES) {
    throw new Error('Checkpoint exceeds the size limit');
  }
  return out;
}

export interface CheckpointStore {
  save(cp: Checkpoint): void;
  load(taskId: string): Checkpoint | null;
  delete(taskId: string): void;
  list(): string[];
}

export class MemoryCheckpointStore implements CheckpointStore {
  private map = new Map<string, Checkpoint>();
  save(cp: Checkpoint): void {
    assertCheckpointSafe(cp);
    this.map.set(cp.taskId, sanitizeCheckpoint(cp));
  }
  load(taskId: string): Checkpoint | null {
    return this.map.get(taskId) ?? null;
  }
  delete(taskId: string): void {
    this.map.delete(taskId);
  }
  list(): string[] {
    return [...this.map.keys()];
  }
}

/** One JSON file per task; retention keeps the newest N. */
export class FileCheckpointStore implements CheckpointStore {
  constructor(
    private readonly dir: string,
    private readonly retain = 100
  ) {}

  private pathFor(taskId: string): string {
    return join(this.dir, `${taskId.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
  }

  save(cp: Checkpoint): void {
    assertCheckpointSafe(cp);
    const safe = sanitizeCheckpoint(cp);
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.pathFor(cp.taskId), JSON.stringify(safe), 'utf8');
    this.prune();
  }

  load(taskId: string): Checkpoint | null {
    const p = this.pathFor(taskId);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as Checkpoint;
    } catch {
      return null; // torn write; treat as absent rather than corrupt state
    }
  }

  delete(taskId: string): void {
    const p = this.pathFor(taskId);
    if (existsSync(p)) unlinkSync(p);
  }

  list(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
  }

  /** Keep the newest `this.retain` checkpoints (deletion policy). */
  prune(): number {
    if (!existsSync(this.dir)) return 0;
    const files = readdirSync(this.dir).filter((f) => f.endsWith('.json'));
    if (files.length <= this.retain) return 0;
    const withTime = files.map((f) => {
      const full = join(this.dir, f);
      let t = 0;
      try {
        t = (JSON.parse(readFileSync(full, 'utf8')) as Checkpoint).updatedAtMs ?? 0;
      } catch {
        /* unreadable files are pruned first */
      }
      return { full, t };
    });
    withTime.sort((a, b) => b.t - a.t);
    let removed = 0;
    for (const { full } of withTime.slice(this.retain)) {
      unlinkSync(full);
      removed++;
    }
    return removed;
  }
}
