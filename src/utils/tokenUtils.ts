/**
 * Token counting utilities for provider cost estimation
 */

import { calculateCost, findRatesForModel } from './costCalc';

export interface TokenCost {
  /**
   * @deprecated Misnomer: the values below are USD per 1,000,000 tokens,
   * not per 1,000. Use src/utils/costCalc.ts (per-million rates) instead.
   */
  input_per_1k: number;
  /** @deprecated See {@link TokenCost.input_per_1k}. */
  output_per_1k: number;
}

// Legacy fallback rate table (manually configured estimates, USD per 1M tokens).
// The provider catalogue in src/providers/providerConfig.ts is authoritative.
export const MODEL_COSTS: Record<string, TokenCost> = {
  // OpenAI
  "gpt-4o": { input_per_1k: 2.50, output_per_1k: 10.00 },
  "gpt-4o-mini": { input_per_1k: 0.15, output_per_1k: 0.60 },
  "gpt-4-turbo": { input_per_1k: 10.00, output_per_1k: 30.00 },
  "gpt-3.5-turbo": { input_per_1k: 0.50, output_per_1k: 1.50 },

  // Anthropic
  "claude-3.5-sonnet": { input_per_1k: 3.00, output_per_1k: 15.00 },
  "claude-3-opus": { input_per_1k: 15.00, output_per_1k: 75.00 },
  "claude-3-haiku": { input_per_1k: 0.25, output_per_1k: 1.25 },

  // Google
  "gemini-2.0-flash": { input_per_1k: 0.00, output_per_1k: 0.00 },  // Free
  "gemini-1.5-pro": { input_per_1k: 1.25, output_per_1k: 5.00 },
  "gemini-1.5-flash": { input_per_1k: 0.075, output_per_1k: 0.30 },

  // Groq
  "groq/llama-3.3-70b": { input_per_1k: 0.59, output_per_1k: 0.79 },
  "groq/llama-3.1-8b": { input_per_1k: 0.05, output_per_1k: 0.08 },

  // Cerebras
  "cerebras/llama-3.3-70b": { input_per_1k: 0.60, output_per_1k: 0.60 },

  // Mistral
  "mistral-large": { input_per_1k: 2.00, output_per_1k: 6.00 },
  "mistral-small": { input_per_1k: 0.20, output_per_1k: 0.60 },
};

/**
 * Count tokens in text (approximate for English).
 * Based on ~1.3 tokens per word for typical English text.
 */
export function countTokens(text: string, model: string = "gpt-4o"): number {
  if (!text || text.length === 0) return 0;

  // Use model-specific approximation if available
  // Otherwise use generic word-based estimate
  const words = text.trim().split(/\s+/).length;

  // Fine-tune based on model family
  if (model.includes("claude")) {
    // Anthropic models: ~1.5 tokens per word
    return Math.ceil(words * 1.5);
  } else if (model.includes("gemini")) {
    // Google: ~1.2 tokens per word (SentencePiece)
    return Math.ceil(words * 1.2);
  } else if (model.includes("llama")) {
    // Llama: ~1.4 tokens per word (BPE)
    return Math.ceil(words * 1.4);
  }

  // Default: ~1.3 tokens per word (GPT-4 average)
  return Math.ceil(words * 1.3);
}

/**
 * Alias for countTokens for backward compatibility.
 */
export function estimateTokens(text: string): number {
  return countTokens(text);
}

/**
 * Estimate cost for a prompt/completion pair.
 *
 * CANONICAL UNIT: USD per 1,000,000 tokens (see src/utils/costCalc.ts).
 * The rate table below is a legacy fallback; the provider catalogue is the
 * primary source of rates.
 *
 * Unknown pricing is NOT silently priced as GPT-4o: when no rate can be
 * resolved the estimate is 0 and the caller must treat the value as unknown.
 */
export function estimateCost(
  prompt_tokens: number,
  completion_tokens: number,
  model: string
): number {
  const usage = { inputTokens: prompt_tokens, outputTokens: completion_tokens };

  // Primary source: the provider catalogue (per-million rates).
  const catalogueRates = findRatesForModel(null, model);
  if (catalogueRates) {
    return calculateCost(usage, catalogueRates).total;
  }

  // Legacy fallback table. Its values are USD per 1,000,000 tokens — the
  // `input_per_1k` / `output_per_1k` field names are a historical misnomer.
  const legacy = MODEL_COSTS[model];
  if (legacy) {
    return calculateCost(usage, { input: legacy.input_per_1k, output: legacy.output_per_1k }).total;
  }

  // Unknown pricing: return 0 rather than inventing a GPT-4o rate.
  return 0;
}

/**
 * Estimate cost from raw text (approximates both prompt and completion).
 */
export function estimateCostFromText(
  prompt: string,
  completion: string,
  model: string
): number {
  const prompt_tokens = countTokens(prompt, model);
  // Completion typically has higher token density
  const completion_tokens = Math.ceil(countTokens(completion, model) * 1.2);

  return estimateCost(prompt_tokens, completion_tokens, model);
}

/**
 * Get cost info for a model.
 */
export function getModelCost(model: string): TokenCost {
  return MODEL_COSTS[model] || MODEL_COSTS["gpt-4o"];
}

/**
 * List all supported models with their costs.
 */
export function listModelsByCost(): Array<{ model: string; input: number; output: number }> {
  return Object.entries(MODEL_COSTS)
    .map(([model, cost]) => ({
      model,
      input: cost.input_per_1k,
      output: cost.output_per_1k
    }))
    .sort((a, b) => (a.input + a.output) - (b.input + b.output));
}

/**
 * Find cheapest models for a given task.
 */
export function findCheapestModels(task: "fast" | "quality" | "balanced" | "coding", count: number = 3): string[] {
  const sorted = listModelsByCost();

  // Different profiles for different needs
  const profiles = {
    fast: sorted.filter(m => m.output < 1.0).slice(0, count).map(m => m.model),
    quality: sorted.filter(m => m.output > 10).slice(0, count).map(m => m.model),
    balanced: sorted.slice(0, count * 2).slice(count, count * 2).map(m => m.model),
    coding: sorted.filter(m => m.model.includes("codex") || m.model.includes("claude") || m.model.includes("llama")).slice(0, count).map(m => m.model)
  };

  return profiles[task] || profiles.balanced;
}

export default {
  countTokens,
  estimateTokens,
  estimateCost,
  estimateCostFromText,
  getModelCost,
  listModelsByCost,
  findCheapestModels,
  MODEL_COSTS
};
