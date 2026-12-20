/**
 * Shadow decision recording.
 *
 * In shadow mode the new policy is evaluated but the ACTUAL provider choice
 * must not change. This module only produces records; it deliberately returns
 * no selected candidate that a request path could act on. Callers must not
 * substitute the shadow recommendation for the live selection.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type ShadowMode = 'shadow' | 'canary' | 'adaptive';

export interface ShadowRecord {
  schemaVersion: string;
  requestId: string;
  timestamp: string;
  legacyCandidateId: string | null;
  shadowCandidateId: string | null;
  mode: ShadowMode;
  policyVersion: string;
  samples: number;
  seed: number;
  agreement: boolean;
  /** Utility gap between the shadow pick and the legacy pick, when both exist. */
  utilityDelta?: number;
}

export const SHADOW_SCHEMA_VERSION = 'shadow-decision-v1';

export interface ShadowSummary {
  total: number;
  agreementRate: number | null;
  byShadowCandidate: Record<string, number>;
  meanUtilityDelta: number | null;
}

/**
 * Pure: builds a record from two decisions. It performs no selection.
 */
export function buildShadowRecord(input: {
  requestId: string;
  legacyCandidateId: string | null;
  shadowCandidateId: string | null;
  mode: ShadowMode;
  policyVersion: string;
  samples: number;
  seed: number;
  legacyUtility?: number;
  shadowUtility?: number;
  nowMs?: number;
}): ShadowRecord {
  const agreement = input.legacyCandidateId != null && input.legacyCandidateId === input.shadowCandidateId;
  const utilityDelta =
    input.legacyUtility != null && input.shadowUtility != null ? input.shadowUtility - input.legacyUtility : undefined;
  return {
    schemaVersion: SHADOW_SCHEMA_VERSION,
    requestId: input.requestId,
    timestamp: new Date(input.nowMs ?? Date.now()).toISOString(),
    legacyCandidateId: input.legacyCandidateId,
    shadowCandidateId: input.shadowCandidateId,
    mode: input.mode,
    policyVersion: input.policyVersion,
    samples: input.samples,
    seed: input.seed,
    agreement,
    utilityDelta,
  };
}

export function summarizeShadow(records: ShadowRecord[]): ShadowSummary {
  const byShadowCandidate: Record<string, number> = {};
  let both = 0;
  let agree = 0;
  let deltaSum = 0;
  let deltaN = 0;
  for (const r of records) {
    if (r.shadowCandidateId) byShadowCandidate[r.shadowCandidateId] = (byShadowCandidate[r.shadowCandidateId] ?? 0) + 1;
    if (r.legacyCandidateId && r.shadowCandidateId) {
      both++;
      if (r.agreement) agree++;
    }
    if (r.utilityDelta != null) {
      deltaSum += r.utilityDelta;
      deltaN++;
    }
  }
  return {
    total: records.length,
    agreementRate: both === 0 ? null : agree / both,
    byShadowCandidate,
    meanUtilityDelta: deltaN === 0 ? null : deltaSum / deltaN,
  };
}

export interface ShadowSink {
  record(r: ShadowRecord): void;
  all(): ShadowRecord[];
}

export class InMemoryShadowSink implements ShadowSink {
  private records: ShadowRecord[] = [];
  record(r: ShadowRecord): void {
    this.records.push(r);
  }
  all(): ShadowRecord[] {
    return [...this.records];
  }
}

/** Append-only JSONL, same operational caveats as the learning ledger. */
export class JsonlShadowSink implements ShadowSink {
  constructor(private readonly path: string) {}
  record(r: ShadowRecord): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(r) + '\n', 'utf8');
  }
  all(): ShadowRecord[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as ShadowRecord];
        } catch {
          return [];
        }
      });
  }
}
