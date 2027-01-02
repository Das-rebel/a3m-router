/**
 * Shadow recorder and scoreboard for decision policies (ADR-011 / ADR-012).
 *
 * When a non-legacy policy is configured via `A3M_DECISION_POLICY`, it never
 * influences production routing: `routeQuery()` still uses `legacy_heuristic`.
 * Instead, the configured shadow policy's decision is evaluated and recorded
 * here, alongside the production (legacy) choice, so the two can be compared
 * over time.
 *
 * Records contain only metadata: candidate ids, reason codes, reasoning text,
 * evidence ids, estimated probability/cost and topology. No prompt or
 * completion content is stored, and no credentials are read.
 *
 * The sink is in-memory by default; set A3M_POLICY_SHADOW_LOG to a file path to
 * append JSONL records instead.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DecisionInput, DecisionOutput, DecisionPolicyRegistry } from './decisionPolicy';
import type { ExecutionTopology } from './executionTopology';
import { appendDecisionReceipt } from './decisionReceipt';

export const DECISION_POLICY_SHADOW_SCHEMA_VERSION = 'decision-policy-shadow-v1';

export interface DecisionPolicyShadowRecord {
  schemaVersion: typeof DECISION_POLICY_SHADOW_SCHEMA_VERSION;
  requestId: string;
  timestamp: string;
  policyId: string;
  policyVersion: string;
  policyConfigHash: string;
  shadowOnly: boolean;
  legacyCandidateId: string | null;
  policyCandidateId: string | null;
  agreement: boolean;
  topology: ExecutionTopology | null;
  reasonCodes: string[];
  reasoning: string;
  evidenceIds: string[];
  estimatedSuccessProbability: number | null;
  estimatedCostUsd: number | null;
}

export interface DecisionPolicyShadowSink {
  append(record: DecisionPolicyShadowRecord): void;
  all(): DecisionPolicyShadowRecord[];
}

export class InMemoryDecisionPolicyShadowSink implements DecisionPolicyShadowSink {
  private records: DecisionPolicyShadowRecord[] = [];
  append(record: DecisionPolicyShadowRecord): void {
    this.records.push(record);
  }
  all(): DecisionPolicyShadowRecord[] {
    return [...this.records];
  }
}

export class JsonlDecisionPolicyShadowSink implements DecisionPolicyShadowSink {
  constructor(readonly path: string) {}
  append(record: DecisionPolicyShadowRecord): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(record) + '\n', 'utf8');
  }
  all(): DecisionPolicyShadowRecord[] {
    if (!existsSync(this.path)) return [];
    const out: DecisionPolicyShadowRecord[] = [];
    for (const line of readFileSync(this.path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as DecisionPolicyShadowRecord);
      } catch {
        /* ignore torn line */
      }
    }
    return out;
  }
}

let _sink: DecisionPolicyShadowSink | null = null;
let _warned = false;

export function setDecisionPolicyShadowSink(s: DecisionPolicyShadowSink | null): void {
  _sink = s;
  _warned = false;
}

export function resetDecisionPolicyShadowSinkForTests(): void {
  _sink = null;
  _warned = false;
}

export function getDecisionPolicyShadowSink(): DecisionPolicyShadowSink {
  if (!_sink) {
    const path = process.env.A3M_POLICY_SHADOW_LOG;
    _sink = path
      ? new JsonlDecisionPolicyShadowSink(path)
      : new InMemoryDecisionPolicyShadowSink();
  }
  return _sink;
}

export interface DecisionPolicyShadowInput {
  requestId: string;
  policyId: string;
  /** The same DecisionInput the production decision was built from. */
  input: DecisionInput;
  /** The legacy (production) choice, as a candidate id. */
  legacyCandidateId: string | null;
  registry: DecisionPolicyRegistry;
  /**
   * The caller's correlation key for the logical task this decision serves.
   * When present, the durable decision receipt can later be linked to the
   * verified outcome of that task.
   */
  taskKey?: string | null;
  nowMs?: number;
}

/**
 * Evaluate a shadow-only policy and record its decision next to the production
 * choice. Never throws into the routing path.
 *
 * Returns null when the policy is unknown, is not shadow-only (e.g. the
 * production legacy policy), or fails.
 */
export function recordDecisionPolicyShadow(
  input: DecisionPolicyShadowInput
): DecisionPolicyShadowRecord | null {
  try {
    const policy = input.registry.get(input.policyId);
    if (!policy) return null;
    // Only shadow-only policies are recorded as shadows; the production legacy
    // policy is the incumbent, not a shadow.
    if (!policy.shadowOnly) return null;

    let output: DecisionOutput;
    try {
      output = input.registry.decide(input.policyId, input.input);
    } catch {
      return null;
    }

    const nowMs = input.nowMs ?? Date.now();
    const record: DecisionPolicyShadowRecord = {
      schemaVersion: DECISION_POLICY_SHADOW_SCHEMA_VERSION,
      requestId: input.requestId,
      timestamp: new Date(nowMs).toISOString(),
      policyId: output.policyId,
      policyVersion: output.policyVersion,
      policyConfigHash: output.policyConfigHash,
      shadowOnly: output.shadowOnly,
      legacyCandidateId: input.legacyCandidateId,
      policyCandidateId: output.selectedCandidateId,
      agreement:
        input.legacyCandidateId != null &&
        output.selectedCandidateId != null &&
        input.legacyCandidateId === output.selectedCandidateId,
      topology: output.executionTopology?.topology ?? null,
      reasonCodes: [...output.reasonCodes],
      reasoning: output.reasoning,
      evidenceIds: [...output.evidenceIds],
      estimatedSuccessProbability: output.estimatedSuccessProbability,
      estimatedCostUsd: output.estimatedCostUsd,
    };
    getDecisionPolicyShadowSink().append(record);

    // The durable, outcome-linkable receipt for this decision (ADR-015).
    appendDecisionReceipt({
      requestId: input.requestId,
      policyId: output.policyId,
      policyVersion: output.policyVersion,
      shadowOnly: output.shadowOnly,
      candidateId: output.selectedCandidateId,
      incumbentCandidateId: input.legacyCandidateId,
      taskKey: input.taskKey ?? null,
      taskFingerprint: input.input.taskSignature?.taskFingerprint ?? null,
      priceSnapshotId: input.input.priceSnapshot?.snapshotId ?? null,
      nowMs,
    });

    return record;
  } catch (err) {
    if (!_warned) {
      _warned = true;
      console.error(
        `[a3m-policy-shadow] shadow recording failed (routing unaffected): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    return null;
  }
}

export interface DecisionPolicyShadowPolicySummary {
  policyId: string;
  decisions: number;
  agreements: number;
  agreementRate: number | null;
  distinctPolicyCandidates: number;
  policyCandidateCounts: Record<string, number>;
  topologyCounts: Record<string, number>;
  reasonCodeCounts: Record<string, number>;
}

export interface DecisionPolicyShadowSummary {
  totalRecords: number;
  byPolicy: DecisionPolicyShadowPolicySummary[];
}

/**
 * Aggregate shadow records into a per-policy scoreboard: how often each policy
 * agrees with the production choice, which candidates it picks, which
 * topologies it proposes and its reason codes.
 */
export function summarizeDecisionPolicyShadow(
  records: DecisionPolicyShadowRecord[]
): DecisionPolicyShadowSummary {
  const byPolicy = new Map<string, DecisionPolicyShadowRecord[]>();
  for (const r of records) {
    const arr = byPolicy.get(r.policyId) ?? [];
    arr.push(r);
    byPolicy.set(r.policyId, arr);
  }
  const out: DecisionPolicyShadowPolicySummary[] = [];
  for (const [policyId, list] of [...byPolicy.entries()].sort((a, b) =>
    a[0].localeCompare(b[0])
  )) {
    const policyCandidateCounts: Record<string, number> = {};
    const topologyCounts: Record<string, number> = {};
    const reasonCodeCounts: Record<string, number> = {};
    let agreements = 0;
    for (const r of list) {
      if (r.agreement) agreements++;
      if (r.policyCandidateId) {
        policyCandidateCounts[r.policyCandidateId] =
          (policyCandidateCounts[r.policyCandidateId] ?? 0) + 1;
      }
      if (r.topology) topologyCounts[r.topology] = (topologyCounts[r.topology] ?? 0) + 1;
      for (const code of r.reasonCodes) {
        reasonCodeCounts[code] = (reasonCodeCounts[code] ?? 0) + 1;
      }
    }
    out.push({
      policyId,
      decisions: list.length,
      agreements,
      agreementRate: list.length > 0 ? agreements / list.length : null,
      distinctPolicyCandidates: Object.keys(policyCandidateCounts).length,
      policyCandidateCounts,
      topologyCounts,
      reasonCodeCounts,
    });
  }
  return { totalRecords: records.length, byPolicy: out };
}
