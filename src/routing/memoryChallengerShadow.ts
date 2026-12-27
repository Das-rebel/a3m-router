/**
 * Memory-backed shadow policy (V4 Phase 4).
 *
 * Selected with `A3M_DECISION_ENGINE=memory`. It evaluates the memory-driven
 * challenger and records its recommendation while `routeQuery` still returns
 * the legacy decision untouched. This validates integration and decision
 * logging only; it is NOT evidence of counterfactual model quality.
 *
 * Records contain candidate ids, counts and derived explanations only: no
 * prompt text, no credentials.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  selectWithMemoryChallenger,
  parseChallengerConstraintOverrides,
  CHALLENGER_CONSTRAINT_ENV_VARS,
  type ChallengerConstraints,
  type ChallengerConstraintOverrides,
  type MemoryChallengerCandidate,
} from '../learning/memoryChallenger';
import type { Episode } from '../learning/episodeStore';

export const MEMORY_CHALLENGER_SHADOW_SCHEMA_VERSION = 'memory-challenger-shadow-v1';

let _cachedEnvSignature: string | null = null;
let _cachedOverrides: ChallengerConstraintOverrides = { constraints: {}, invalid: [] };

/**
 * Resolve challenger constraints from the environment.
 *
 * The parsed result is memoised against the raw env values so the hot routing
 * path does not re-parse on every request. Invalid values are ignored and
 * surfaced to the caller for warning.
 */
export function resolveChallengerConstraintsFromEnv(
  env: Record<string, string | undefined> = process.env
): ChallengerConstraintOverrides {
  const signature = JSON.stringify(
    Object.values(CHALLENGER_CONSTRAINT_ENV_VARS).map((key) => env[key] ?? null)
  );
  if (signature !== _cachedEnvSignature) {
    _cachedOverrides = parseChallengerConstraintOverrides(env);
    _cachedEnvSignature = signature;
  }
  return _cachedOverrides;
}

export interface MemoryChallengerShadowRecord {
  schemaVersion: typeof MEMORY_CHALLENGER_SHADOW_SCHEMA_VERSION;
  requestId: string;
  timestamp: string;
  mode: 'memory';
  legacyCandidateId: string | null;
  challengerCandidateId: string | null;
  agreement: boolean;
  selectionReason: string;
  eligibleCandidateIds: string[];
  excludedCandidateIds: string[];
  episodesConsidered: number;
  explanation: string[];
}

export interface MemoryChallengerShadowSink {
  append(record: MemoryChallengerShadowRecord): void;
  all(): MemoryChallengerShadowRecord[];
}

export class InMemoryMemoryChallengerShadowSink implements MemoryChallengerShadowSink {
  private records: MemoryChallengerShadowRecord[] = [];
  append(record: MemoryChallengerShadowRecord): void {
    this.records.push(record);
  }
  all(): MemoryChallengerShadowRecord[] {
    return [...this.records];
  }
}

export class JsonlMemoryChallengerShadowSink implements MemoryChallengerShadowSink {
  constructor(private readonly path: string) {}
  append(record: MemoryChallengerShadowRecord): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(record) + '\n', 'utf8');
  }
  all(): MemoryChallengerShadowRecord[] {
    if (!existsSync(this.path)) return [];
    const out: MemoryChallengerShadowRecord[] = [];
    for (const line of readFileSync(this.path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as MemoryChallengerShadowRecord);
      } catch {
        /* ignore torn line */
      }
    }
    return out;
  }
}

let sink: MemoryChallengerShadowSink | null = null;
let warned = false;

export function setMemoryChallengerShadowSink(s: MemoryChallengerShadowSink | null): void {
  sink = s;
  warned = false;
}

export function resetMemoryChallengerShadowSinkForTests(): void {
  sink = null;
  warned = false;
}

export function getMemoryChallengerShadowSink(): MemoryChallengerShadowSink {
  if (!sink) {
    const path = process.env.A3M_CHALLENGER_LOG;
    sink = path ? new JsonlMemoryChallengerShadowSink(path) : new InMemoryMemoryChallengerShadowSink();
  }
  return sink;
}

export interface MemoryChallengerShadowInput {
  requestId: string;
  prompt: string;
  legacyCandidateId: string | null;
  candidates: MemoryChallengerCandidate[];
  episodes: Episode[];
  constraints?: ChallengerConstraints;
  nowMs?: number;
}

/**
 * Evaluate the memory challenger and record its recommendation. Never throws
 * into the routing path.
 */
export function recordMemoryChallengerShadow(
  input: MemoryChallengerShadowInput
): MemoryChallengerShadowRecord | null {
  try {
    const nowMs = input.nowMs ?? Date.now();
    const decision = selectWithMemoryChallenger({
      prompt: input.prompt,
      candidates: input.candidates,
      episodes: input.episodes,
      constraints: input.constraints,
      nowMs,
    });
    const record: MemoryChallengerShadowRecord = {
      schemaVersion: MEMORY_CHALLENGER_SHADOW_SCHEMA_VERSION,
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
      mode: 'memory',
      legacyCandidateId: input.legacyCandidateId,
      challengerCandidateId: decision.selectedCandidate,
      agreement:
        input.legacyCandidateId != null && input.legacyCandidateId === decision.selectedCandidate,
      selectionReason: decision.selectionReason,
      eligibleCandidateIds: decision.eligibleCandidateIds,
      excludedCandidateIds: decision.excludedCandidateIds,
      episodesConsidered: decision.evidence.episodesConsidered,
      explanation: decision.explanation,
    };
    getMemoryChallengerShadowSink().append(record);
    return record;
  } catch (err) {
    if (!warned) {
      warned = true;
      console.error(
        `[a3m-memory-challenger] shadow recording failed (routing unaffected): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    return null;
  }
}
