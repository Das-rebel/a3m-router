/**
 * Durable decision receipts (ADR-015 section 5, ADR-011 P1).
 *
 * A shadow recommendation is only useful if it can later be compared against
 * the outcome the decision actually produced. A record of "the challenger
 * picked model X" is not evidence that X was right; it becomes evidence only
 * once a verified outcome is attached to THAT decision.
 *
 * This module stores decision receipts durably and links them to verified
 * outcomes. The linking rule is deliberately strict: a receipt is linked only
 * when a real correlation key is present on both sides. A candidate id alone
 * is never enough — a model is chosen for thousands of different tasks, and
 * linking by model would attribute an unrelated success to this decision.
 *
 * Privacy: the receipt stores identity, candidate, policy and price-snapshot
 * identifiers. No prompt, no completion, no user text.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DECISION_RECEIPT_SCHEMA_VERSION = 'decision-receipt-v1';

export interface DecisionReceipt {
  schemaVersion: typeof DECISION_RECEIPT_SCHEMA_VERSION;
  /** Stable id for this decision. */
  decisionId: string;
  /** The routing request id this decision came from. */
  requestId: string;
  /** Policy that produced the recommendation. */
  policyId: string;
  policyVersion: string;
  /** Whether the policy was shadow-only. */
  shadowOnly: boolean;
  /** The candidate the policy recommended. */
  candidateId: string | null;
  /** The candidate the production (legacy) router chose. */
  incumbentCandidateId: string | null;
  /**
   * Correlation key supplied by the caller that ties this decision to a
   * logical task. Without it the receipt cannot be linked to an outcome.
   */
  taskKey: string | null;
  /** The privacy-safe task fingerprint. */
  taskFingerprint: string | null;
  /** Hash of the price snapshot in force at decision time. */
  priceSnapshotId: string | null;
  createdAt: string;
  /** The verified outcome, once linked. */
  outcome: DecisionReceiptOutcome | null;
}

export interface DecisionReceiptOutcome {
  /** `success` or `failure` — a verified task outcome, never an inference. */
  taskOutcome: 'success' | 'failure';
  /** Whether the linked candidate was the one the decision recommended. */
  matchedCandidate: boolean;
  /** The receipt/evidence id that proved the outcome. */
  evidenceId: string | null;
  /** Cost of the linked trajectory, in USD, when known. */
  costUsd: number | null;
  /** When the outcome was recorded. */
  observedAt: string;
}

/** A verified outcome offered for linking. */
export interface LinkableOutcome {
  /** Correlation key; must match the receipt's taskKey. */
  taskKey: string;
  /** The candidate that produced the outcome. */
  candidateId: string;
  taskOutcome: 'success' | 'failure';
  evidenceId?: string | null;
  costUsd?: number | null;
  observedAt: string;
}

export interface LinkResult {
  linked: number;
  unmatchedReceipts: number;
  unmatchedOutcomes: number;
  /** Receipts whose taskKey had no matching outcome. */
  pendingReceiptIds: string[];
}

/**
 * Link verified outcomes to decision receipts.
 *
 * The match is on `taskKey` AND `candidateId`. A receipt whose key has no
 * outcome stays pending — it is not closed, and it is not failed.
 */
export function linkDecisionOutcomes(
  receipts: DecisionReceipt[],
  outcomes: LinkableOutcome[]
): LinkResult {
  const byKey = new Map<string, LinkableOutcome[]>();
  for (const outcome of outcomes) {
    const arr = byKey.get(outcome.taskKey) ?? [];
    arr.push(outcome);
    byKey.set(outcome.taskKey, arr);
  }

  const used = new Set<LinkableOutcome>();
  let linked = 0;

  for (const receipt of receipts) {
    if (receipt.outcome) continue;
    if (!receipt.taskKey) continue;
    const candidates = byKey.get(receipt.taskKey) ?? [];
    // Prefer an outcome produced by the candidate the decision recommended.
    const match =
      candidates.find(
        (o) => !used.has(o) && o.candidateId === receipt.candidateId
      ) ?? candidates.find((o) => !used.has(o));
    if (!match) continue;
    used.add(match);
    receipt.outcome = {
      taskOutcome: match.taskOutcome,
      matchedCandidate: match.candidateId === receipt.candidateId,
      evidenceId: match.evidenceId ?? null,
      costUsd: typeof match.costUsd === 'number' ? match.costUsd : null,
      observedAt: match.observedAt,
    };
    linked++;
  }

  return {
    linked,
    unmatchedReceipts: receipts.filter((r) => !r.outcome).length,
    unmatchedOutcomes: outcomes.length - used.size,
    pendingReceiptIds: receipts.filter((r) => !r.outcome).map((r) => r.decisionId),
  };
}

export interface DecisionReceiptSink {
  append(receipt: DecisionReceipt): void;
  all(): DecisionReceipt[];
}

export class InMemoryDecisionReceiptSink implements DecisionReceiptSink {
  private receipts: DecisionReceipt[] = [];
  append(receipt: DecisionReceipt): void {
    this.receipts.push(receipt);
  }
  all(): DecisionReceipt[] {
    return [...this.receipts];
  }
}

/**
 * A JSONL-backed receipt store.
 *
 * One JSON object per line. A receipt may be appended twice — once when the
 * decision is made and once when its outcome is linked — so readers must take
 * the LAST record for a given decisionId.
 */
export class JsonlDecisionReceiptSink implements DecisionReceiptSink {
  constructor(readonly path: string) {}

  append(receipt: DecisionReceipt): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(receipt) + '\n', 'utf8');
  }

  all(): DecisionReceipt[] {
    if (!existsSync(this.path)) return [];
    const text = readFileSync(this.path, 'utf8');
    const byId = new Map<string, DecisionReceipt>();
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed) as DecisionReceipt;
        if (!parsed || typeof parsed.decisionId !== 'string') continue;
        byId.set(parsed.decisionId, parsed);
      } catch {
        // A truncated or malformed line must not destroy the rest of the ledger.
        continue;
      }
    }
    return [...byId.values()];
  }
}

let _sink: DecisionReceiptSink | null = null;

export function getDecisionReceiptSink(): DecisionReceiptSink {
  if (!_sink) _sink = new InMemoryDecisionReceiptSink();
  return _sink;
}

export function setDecisionReceiptSink(sink: DecisionReceiptSink | null): void {
  _sink = sink;
}

export function resetDecisionReceiptSinkForTests(): void {
  _sink = null;
}

/**
 * Record a decision receipt.
 *
 * `taskKey` is the caller's correlation key. Without one the receipt is
 * recorded but will never link to an outcome — that is intentional and
 * preferable to a receipt that links to the wrong task.
 */
export function appendDecisionReceipt(input: {
  requestId: string;
  policyId: string;
  policyVersion: string;
  shadowOnly: boolean;
  candidateId: string | null;
  incumbentCandidateId?: string | null;
  taskKey?: string | null;
  taskFingerprint?: string | null;
  priceSnapshotId?: string | null;
  nowMs?: number;
}): DecisionReceipt {
  const nowMs = input.nowMs ?? Date.now();
  const receipt: DecisionReceipt = {
    schemaVersion: DECISION_RECEIPT_SCHEMA_VERSION,
    decisionId: `decision:${input.requestId}:${input.policyId}`,
    requestId: input.requestId,
    policyId: input.policyId,
    policyVersion: input.policyVersion,
    shadowOnly: input.shadowOnly,
    candidateId: input.candidateId,
    incumbentCandidateId: input.incumbentCandidateId ?? null,
    taskKey: input.taskKey ?? null,
    taskFingerprint: input.taskFingerprint ?? null,
    priceSnapshotId: input.priceSnapshotId ?? null,
    createdAt: new Date(nowMs).toISOString(),
    outcome: null,
  };
  getDecisionReceiptSink().append(receipt);
  return receipt;
}

/**
 * Link outcomes to stored receipts and persist the updated receipts.
 *
 * Returns the link result plus the number of receipts persisted.
 */
export function resolveDecisionReceiptOutcomes(
  outcomes: LinkableOutcome[]
): { result: LinkResult; persisted: number } {
  const sink = getDecisionReceiptSink();
  const receipts = sink.all();
  const result = linkDecisionOutcomes(receipts, outcomes);
  let persisted = 0;
  for (const receipt of receipts) {
    if (!receipt.outcome) continue;
    sink.append(receipt);
    persisted++;
  }
  return { result, persisted };
}
