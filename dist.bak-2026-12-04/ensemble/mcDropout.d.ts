/**
 * Monte Carlo Dropout for Uncertainty Estimation
 *
 * Adds MC Dropout to the routing engine to estimate uncertainty
 * and make more reliable routing decisions.
 *
 * Key concepts:
 * - Run N stochastic forward passes with dropout enabled
 * - Compute variance across passes as uncertainty signal
 * - Use uncertainty to trigger fallback or ensemble mode
 */
export interface MCResult {
    mean: number;
    variance: number;
    uncertainty: number;
    predictions: number[];
    isUncertain: boolean;
}
export interface DropoutConfig {
    dropoutRate: number;
    nSamples: number;
    uncertaintyThreshold: number;
}
/**
 * Monte Carlo Dropout Router.
 *
 * Implements MC Dropout for uncertainty-aware routing decisions.
 * During inference, randomly mask a subset of weights and run
 * multiple stochastic forward passes. The variance across passes
 * is used as an uncertainty estimate.
 */
export declare class MCDropoutRouter {
    private dropoutRate;
    private nSamples;
    private uncertaintyThreshold;
    constructor(config?: Partial<DropoutConfig>);
    /**
     * Run MC Dropout for uncertainty estimation.
     *
     * @param prompt - The task prompt
     * @param weights - Base attention weights
     * @returns MCResult with mean, variance, and uncertainty
     */
    routeWithUncertainty(prompt: string, weights: Record<string, number>): Promise<MCResult>;
    /**
     * Apply dropout mask to weights.
     *
     * During inference, randomly mask a fraction of weights with
     * probability p, then scale by 1/(1-p) to maintain expected value.
     */
    private applyDropout;
    /**
     * Compute logits from prompt and masked weights.
     *
     * In production, this would call the actual OptionAttention engine.
     * For now, returns mock logits based on weights.
     */
    private computeLogits;
    /**
     * Convert logits to probability distribution using softmax.
     */
    private softmax;
    /**
     * Compute mean of array.
     */
    private mean;
    /**
     * Compute variance of array.
     */
    private variance;
    /**
     * Determine if routing decision is uncertain.
     */
    isRoutingUncertain(uncertainty: number): boolean;
    /**
     * Get confidence adjusted by uncertainty.
     */
    getAdjustedConfidence(meanConfidence: number, uncertainty: number): number;
}
export default MCDropoutRouter;
