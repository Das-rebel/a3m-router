/**
 * A3M Router - Canonical Cost Calculation
 *
 * Single source of truth for token-cost arithmetic across the gateway.
 *
 * Canonical unit: USD per 1,000,000 tokens (per-million rates), matching how
 * providers quote prices (e.g. gpt-4o: input $2.50 / 1M tokens). The
 * `ProviderDefinition.costPerK` field in providerConfig.ts is a historical
 * misnomer — its values are already per-million; `costPerMillion` is the
 * documented alias for the same object.
 *
 * Three distinct concepts that must NOT be conflated:
 *   (a) provider-reported actual usage   -> TokenUsage (from the provider response)
 *   (b) calculated cost from configured rates -> calculateCost() result
 *   (c) pre-request estimate             -> estimateCost() (caller must label it as an estimate)
 *
 * Unknown pricing: when rates cannot be resolved, calculateCost() returns a
 * result flagged `known: false` with total 0. Callers must NOT present that
 * as actual spend, and must never substitute another model's rates.
 */

import { ProviderDefinition, getProviderCatalogSnapshot } from '../providers/providerConfig';

// ============================================================
// TYPES
// ============================================================

/** Token counts as reported by the provider (actual usage, not an estimate). */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Price in USD per 1,000,000 tokens. */
export interface RatesPerMillion {
  input: number;
  output: number;
}

export interface CostResult {
  /** 'known' when rates were resolved; 'unknown' when pricing is not configured. */
  status: 'known' | 'unknown';
  /** Convenience mirror of status. Unknown results must not be shown as spend. */
  known: boolean;
  currency: 'USD';
  /** USD cost of input tokens (0 when unknown). */
  input: number;
  /** USD cost of output tokens (0 when unknown). */
  output: number;
  /** USD total (0 when unknown — this is NOT a confirmed spend of $0). */
  total: number;
  /** The rates that produced this result (omitted when unknown). */
  rates?: RatesPerMillion;
}

// ============================================================
// CONSTANTS
// ============================================================

/** Canonical denominator: rates are quoted per 1M tokens. */
export const TOKENS_PER_UNIT = 1_000_000;

/** Locally-hosted providers never incur API spend; their rates are known-zero. */
const ZERO_COST_PROVIDER_IDS = new Set(['ollama', 'lmstudio', 'vllm']);

/**
 * Round USD to micro-dollars (6 decimals). Cost values are stored, summed and
 * compared across modules, so a fixed precision keeps arithmetic deterministic
 * (e.g. 1000 in + 1000 out @ 2.5/10 per 1M => exactly 0.0125).
 */
function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

// ============================================================
// CORE ARITHMETIC
// ============================================================

/**
 * Calculate cost in USD from provider-reported usage and per-million rates.
 *
 * Returns a `known: false` result (all zeros) when `rates` is null/undefined.
 * Never defaults to another model's pricing.
 */
export function calculateCost(usage: TokenUsage, rates?: RatesPerMillion | null): CostResult {
  if (!rates) {
    return { status: 'unknown', known: false, currency: 'USD', input: 0, output: 0, total: 0 };
  }
  const input = roundUsd((usage.inputTokens / TOKENS_PER_UNIT) * rates.input);
  const output = roundUsd((usage.outputTokens / TOKENS_PER_UNIT) * rates.output);
  return {
    status: 'known',
    known: true,
    currency: 'USD',
    input,
    output,
    total: roundUsd(input + output),
    rates: { ...rates },
  };
}

/**
 * Pre-request cost estimate. Same arithmetic as calculateCost() but semantically
 * an ESTIMATE: callers must label the value as an estimate, never as spend.
 */
export function estimateCost(inputTokens: number, outputTokens: number, rates?: RatesPerMillion | null): CostResult {
  return calculateCost({ inputTokens, outputTokens }, rates);
}

/**
 * Normalize a rate object into canonical per-million rates.
 * Accepts the providerConfig `ProviderCost` shape (whose values are already
 * per-million despite the legacy `costPerK` name). Returns null for
 * null/undefined input (unknown pricing).
 */
export function normalizeRates(rates?: { input: number; output: number } | null): RatesPerMillion | null {
  if (!rates || typeof rates.input !== 'number' || typeof rates.output !== 'number') {
    return null;
  }
  return { input: rates.input, output: rates.output };
}

// ============================================================
// RATE RESOLUTION
// ============================================================

/**
 * Candidate ids for a (possibly nested / provider-prefixed) model identifier.
 * "openai/gpt-4o" -> ["openai/gpt-4o", "gpt-4o"]
 */
function candidateModelIds(model: string | null | undefined): string[] {
  const raw = (model || '').trim();
  if (!raw) return [];
  const candidates = new Set<string>([raw]);
  const suffix = raw.split('/').pop();
  if (suffix) candidates.add(suffix);
  return Array.from(candidates);
}

function ratesOfProvider(provider: ProviderDefinition): RatesPerMillion | null {
  // costPerMillion is the documented alias of costPerK (same object on
  // built-in providers); prefer it when present, fall back for custom ones.
  return normalizeRates(provider.costPerMillion ?? provider.costPerK);
}

/**
 * Resolve per-million rates for a (providerId, model) pair.
 *
 * Resolution order:
 *   1. Zero-cost/local providers (ollama, lmstudio, vllm) -> known-zero rates.
 *   2. The provider's default rate from the catalogue (costPerMillion/costPerK).
 *   3. Reverse lookup: a catalogue provider whose model list contains the
 *      model id (handles nested ids like "anthropic/claude-3-5-sonnet" when
 *      only the model is known).
 *   4. null — pricing unknown. Callers must treat the cost as unknown.
 *
 * `providers` defaults to the current provider catalogue (built-ins plus any
 * runtime-registered providers). Pass an explicit map in tests for determinism.
 */
export function findRatesForModel(
  providerId: string | null | undefined,
  model: string | null | undefined,
  providers?: Record<string, ProviderDefinition>
): RatesPerMillion | null {
  if (providerId && ZERO_COST_PROVIDER_IDS.has(providerId)) {
    return { input: 0, output: 0 };
  }

  const catalogue = providers ?? getProviderCatalogSnapshot();
  const candidates = candidateModelIds(model);

  // Provider default rate for the provider actually used.
  if (providerId && catalogue[providerId]) {
    const rates = ratesOfProvider(catalogue[providerId]);
    if (rates) return rates;
  }

  // Reverse lookup by model id (only when no provider default was resolved).
  for (const provider of Object.values(catalogue)) {
    if (candidates.length > 0 && provider.models.some((m) => candidates.includes(m))) {
      const rates = ratesOfProvider(provider);
      if (rates) return rates;
    }
  }

  return null;
}
