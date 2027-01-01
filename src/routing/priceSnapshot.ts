/**
 * Pinned price snapshots (ADR-013 step 1, ADR-011).
 *
 * A reported cost advantage is only meaningful when BOTH the candidate
 * decisions and the prices behind them are reproducible. A routing decision
 * that reads "this model is cheap" without recording WHICH price table said
 * so, and WHEN it was verified, cannot be re-derived later — provider prices
 * change, and the same request can look economical or expensive depending on
 * when it is replayed.
 *
 * This module produces a deterministic, hashable snapshot of the prices that
 * were actually in force for a decision. It is pure: no I/O, no clock except
 * an explicitly supplied capture time.
 *
 * Deliberately NOT included: prompts, completions, user identifiers, request
 * text. The snapshot describes prices and model identity only.
 */

import { createHash } from 'node:crypto';

/** The input a price snapshot is built from. */
export interface PriceSnapshotInput {
  /** Model identifier as it appears in the routing candidate pool. */
  model: string;
  provider: string;
  modelVersion: string;
  /** Whether a configured price exists. False means "unknown", never "free". */
  pricingKnown: boolean;
  /** USD per 1K input tokens. */
  costPer1kInput: number | null;
  /** USD per 1K output tokens. */
  costPer1kOutput: number | null;
  /** USD per 1K cache-read tokens, when the provider declares it. */
  costPer1kCacheRead?: number | null;
  /** USD per 1K cache-write tokens, when the provider declares it. */
  costPer1kCacheWrite?: number | null;
  /** Where the price came from (e.g. the built-in table, a runtime config). */
  pricingSource?: string | null;
  /** When the price was last verified, if known. */
  pricingVerified?: string | null;
}

export interface PriceSnapshotEntry extends PriceSnapshotInput {
  /** Currency of every monetary field. A3M prices in USD. */
  currency: 'USD';
  /** Per-million-token restatement, for readability against provider tables. */
  inputPerMillion: number | null;
  outputPerMillion: number | null;
}

export interface PriceSnapshot {
  /** SHA-256 over the canonical payload. This is the snapshot's identity. */
  snapshotId: string;
  /** When the snapshot was taken. */
  capturedAt: string;
  currency: 'USD';
  entries: PriceSnapshotEntry[];
}

function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function finiteOrNull(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

/**
 * Build a deterministic snapshot of the prices in force.
 *
 * Entries are sorted by model so the snapshot hash does not depend on object
 * key order. A model with no known price is included with `pricingKnown:
 * false` and null costs: an unknown price must never be recorded as zero,
 * because a zero price silently turns a cost comparison into a free lunch.
 */
export function buildPriceSnapshot(
  inputs: PriceSnapshotInput[],
  options: { capturedAt: string }
): PriceSnapshot {
  const capturedAt =
    typeof options.capturedAt === 'string' && options.capturedAt.length > 0
      ? options.capturedAt
      : new Date(0).toISOString();

  const entries: PriceSnapshotEntry[] = inputs
    .map((input) => {
      const costPer1kInput = finiteOrNull(input.costPer1kInput);
      const costPer1kOutput = finiteOrNull(input.costPer1kOutput);
      return {
        model: input.model,
        provider: input.provider,
        modelVersion: input.modelVersion,
        pricingKnown: input.pricingKnown === true,
        costPer1kInput,
        costPer1kOutput,
        costPer1kCacheRead: finiteOrNull(input.costPer1kCacheRead),
        costPer1kCacheWrite: finiteOrNull(input.costPer1kCacheWrite),
        pricingSource: input.pricingSource ?? null,
        pricingVerified: input.pricingVerified ?? null,
        currency: 'USD' as const,
        inputPerMillion:
          costPer1kInput === null ? null : round6(costPer1kInput * 1000),
        outputPerMillion:
          costPer1kOutput === null ? null : round6(costPer1kOutput * 1000),
      };
    })
    .sort((a, b) => a.model.localeCompare(b.model) || a.provider.localeCompare(b.provider));

  return {
    snapshotId: priceSnapshotDigest({ capturedAt, entries }),
    capturedAt,
    currency: 'USD',
    entries,
  };
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * The canonical digest of a snapshot.
 *
 * Only the identity and the prices participate: the capture time is included
 * so two snapshots taken at different times are distinguishable, but nothing
 * else does.
 */
export function priceSnapshotDigest(snapshot: {
  capturedAt: string;
  entries: PriceSnapshotEntry[];
}): string {
  const canonical = JSON.stringify({
    capturedAt: snapshot.capturedAt,
    currency: 'USD',
    entries: snapshot.entries.map((e) => ({
      model: e.model,
      provider: e.provider,
      modelVersion: e.modelVersion,
      pricingKnown: e.pricingKnown,
      costPer1kInput: e.costPer1kInput,
      costPer1kOutput: e.costPer1kOutput,
      costPer1kCacheRead: e.costPer1kCacheRead ?? null,
      costPer1kCacheWrite: e.costPer1kCacheWrite ?? null,
      pricingSource: e.pricingSource ?? null,
      pricingVerified: e.pricingVerified ?? null,
    })),
  });
  return sha256(canonical);
}

/**
 * Look up one model's price in a snapshot.
 *
 * Returns null when the model is absent OR its price is unknown, so a caller
 * cannot accidentally treat "missing" as "free".
 */
export function priceFor(
  snapshot: PriceSnapshot | undefined,
  model: string
): PriceSnapshotEntry | null {
  if (!snapshot) return null;
  const entry = snapshot.entries.find((e) => e.model === model);
  if (!entry) return null;
  if (!entry.pricingKnown) return null;
  if (entry.costPer1kInput === null || entry.costPer1kOutput === null) return null;
  return entry;
}

/**
 * The total USD cost of one request under a snapshot's prices.
 *
 * Returns null when any required price or token count is unknown. A partial
 * cost must never be reported as a total.
 */
export function costUnderSnapshot(
  snapshot: PriceSnapshot | undefined,
  model: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }
): number | null {
  const entry = priceFor(snapshot, model);
  if (!entry) return null;
  const input = entry.costPer1kInput!;
  const output = entry.costPer1kOutput!;
  const cacheRead = entry.costPer1kCacheRead ?? input;
  const cacheWrite = entry.costPer1kCacheWrite ?? input;
  let total = 0;
  total += (usage.inputTokens / 1000) * input;
  total += (usage.outputTokens / 1000) * output;
  if (usage.cacheReadTokens) total += (usage.cacheReadTokens / 1000) * cacheRead;
  if (usage.cacheWriteTokens) total += (usage.cacheWriteTokens / 1000) * cacheWrite;
  return total;
}
