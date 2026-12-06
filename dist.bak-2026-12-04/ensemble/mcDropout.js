"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.MCDropoutRouter = void 0;
/**
 * Monte Carlo Dropout Router.
 *
 * Implements MC Dropout for uncertainty-aware routing decisions.
 * During inference, randomly mask a subset of weights and run
 * multiple stochastic forward passes. The variance across passes
 * is used as an uncertainty estimate.
 */
class MCDropoutRouter {
    dropoutRate;
    nSamples;
    uncertaintyThreshold;
    constructor(config) {
        this.dropoutRate = config?.dropoutRate ?? 0.1;
        this.nSamples = config?.nSamples ?? 10;
        this.uncertaintyThreshold = config?.uncertaintyThreshold ?? 0.2;
    }
    /**
     * Run MC Dropout for uncertainty estimation.
     *
     * @param prompt - The task prompt
     * @param weights - Base attention weights
     * @returns MCResult with mean, variance, and uncertainty
     */
    async routeWithUncertainty(prompt, weights) {
        const predictions = [];
        for (let i = 0; i < this.nSamples; i++) {
            const maskedWeights = this.applyDropout(weights);
            const logits = this.computeLogits(prompt, maskedWeights);
            const probs = this.softmax(logits);
            predictions.push(Math.max(...probs));
        }
        const mean = this.mean(predictions);
        const variance = this.variance(predictions);
        const uncertainty = Math.sqrt(variance);
        return {
            mean,
            variance,
            uncertainty,
            predictions,
            isUncertain: uncertainty > this.uncertaintyThreshold,
        };
    }
    /**
     * Apply dropout mask to weights.
     *
     * During inference, randomly mask a fraction of weights with
     * probability p, then scale by 1/(1-p) to maintain expected value.
     */
    applyDropout(weights) {
        const masked = {};
        for (const [key, value] of Object.entries(weights)) {
            if (Math.random() < this.dropoutRate) {
                masked[key] = 0;
            }
            else {
                masked[key] = value / (1 - this.dropoutRate);
            }
        }
        return masked;
    }
    /**
     * Compute logits from prompt and masked weights.
     *
     * In production, this would call the actual OptionAttention engine.
     * For now, returns mock logits based on weights.
     */
    computeLogits(prompt, weights) {
        // Placeholder: integrate with optionAttention.ts in production
        return Object.keys(weights).map((key) => weights[key] || 0);
    }
    /**
     * Convert logits to probability distribution using softmax.
     */
    softmax(logits) {
        const maxLogit = Math.max(...logits);
        const exps = logits.map((x) => Math.exp(x - maxLogit));
        const sum = exps.reduce((a, b) => a + b, 0);
        return exps.map((x) => x / sum);
    }
    /**
     * Compute mean of array.
     */
    mean(values) {
        if (values.length === 0)
            return 0;
        return values.reduce((a, b) => a + b, 0) / values.length;
    }
    /**
     * Compute variance of array.
     */
    variance(values) {
        if (values.length === 0)
            return 0;
        const m = this.mean(values);
        return values.reduce((sum, v) => sum + Math.pow(v - m, 2), 0) / values.length;
    }
    /**
     * Determine if routing decision is uncertain.
     */
    isRoutingUncertain(uncertainty) {
        return uncertainty > this.uncertaintyThreshold;
    }
    /**
     * Get confidence adjusted by uncertainty.
     */
    getAdjustedConfidence(meanConfidence, uncertainty) {
        return Math.max(0, meanConfidence - uncertainty);
    }
}
exports.MCDropoutRouter = MCDropoutRouter;
exports.default = MCDropoutRouter;
//# sourceMappingURL=mcDropout.js.map