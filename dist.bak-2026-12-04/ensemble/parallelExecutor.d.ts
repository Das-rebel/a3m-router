import { Candidate, ParallelExecutorConfig, EnsembleResult } from './types';
export declare class ParallelExecutor {
    private retryHandler;
    private loyaltyMatrix;
    private handicapCalc;
    private config;
    constructor(config?: Partial<ParallelExecutorConfig>);
    /**
     * Main entry point: execute a prompt against a candidate list in parallel.
     *
     * @param prompt - The task prompt to dispatch
     * @param candidates - List of {provider, model} pairs to query
     * @returns EnsembleResult with the merged answer and provenance
     */
    execute(prompt: string, candidates: Candidate[]): Promise<EnsembleResult>;
    /**
     * Dispatch a single candidate with retry logic and timeout.
     */
    private dispatchWithRetry;
    /**
     * Merge successful results using the configured strategy.
     */
    private mergeResults;
    /**
     * Build the error result when all providers fail.
     */
    private buildErrorResult;
    /**
     * Compute base weights for candidates based on inverse latency.
     * Faster models get higher base weight.
     */
    private computeBaseWeights;
    /**
     * Semantic clustering of answers to group equivalent responses.
     */
    private semanticCluster;
    /**
     * Simple semantic similarity placeholder (replace with embedding-based similarity in production).
     */
    private semanticSimilarity;
    /**
     * Build provenance object for observability.
     */
    private buildProvenance;
    /**
     * Build observability headers.
     */
    private buildHeader;
}
export default ParallelExecutor;
