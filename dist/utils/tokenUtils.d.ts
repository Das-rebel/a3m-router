/**
 * Token counting utilities for provider cost estimation
 */
export interface TokenCost {
    /**
     * @deprecated Misnomer: the values below are USD per 1,000,000 tokens,
     * not per 1,000. Use src/utils/costCalc.ts (per-million rates) instead.
     */
    input_per_1k: number;
    /** @deprecated See {@link TokenCost.input_per_1k}. */
    output_per_1k: number;
}
export declare const MODEL_COSTS: Record<string, TokenCost>;
/**
 * Count tokens in text (approximate for English).
 * Based on ~1.3 tokens per word for typical English text.
 */
export declare function countTokens(text: string, model?: string): number;
/**
 * Alias for countTokens for backward compatibility.
 */
export declare function estimateTokens(text: string): number;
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
export declare function estimateCost(prompt_tokens: number, completion_tokens: number, model: string): number;
/**
 * Estimate cost from raw text (approximates both prompt and completion).
 */
export declare function estimateCostFromText(prompt: string, completion: string, model: string): number;
/**
 * Get cost info for a model.
 */
export declare function getModelCost(model: string): TokenCost;
/**
 * List all supported models with their costs.
 */
export declare function listModelsByCost(): Array<{
    model: string;
    input: number;
    output: number;
}>;
/**
 * Find cheapest models for a given task.
 */
export declare function findCheapestModels(task: "fast" | "quality" | "balanced" | "coding", count?: number): string[];
declare const _default: {
    countTokens: typeof countTokens;
    estimateTokens: typeof estimateTokens;
    estimateCost: typeof estimateCost;
    estimateCostFromText: typeof estimateCostFromText;
    getModelCost: typeof getModelCost;
    listModelsByCost: typeof listModelsByCost;
    findCheapestModels: typeof findCheapestModels;
    MODEL_COSTS: Record<string, TokenCost>;
};
export default _default;
