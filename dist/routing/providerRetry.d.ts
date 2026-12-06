/**
 * A3M Router - Per-Provider Retry Logic
 *
 * Implements exponential backoff with jitter for transient errors,
 * rate limit (429) handling with Retry-After header support,
 * and context window validation before sending requests.
 */
/**
 * Structured upstream HTTP failure. Carries the numeric status and response
 * headers so the retry policy can classify the error exactly (5xx/429 →
 * retryable, 4xx → permanent) and honour `Retry-After` — plain `Error`
 * objects lose all of that.
 */
export declare class ProviderHttpError extends Error {
    readonly status: number;
    readonly headers: Record<string, string>;
    constructor(status: number, message: string, headers?: Record<string, string>);
}
export interface RetryConfig {
    maxRetries: number;
    initialDelayMs: number;
    maxDelayMs: number;
    backoffMultiplier: number;
    retryableErrors?: string[];
}
export interface ProviderRetryConfig {
    [providerName: string]: {
        timeout: number;
        retry: RetryConfig;
        rateLimitRetries?: number;
    };
}
export interface RetryStats {
    totalRequests: number;
    successfulRequests: number;
    failedRequests: number;
    totalRetries: number;
    rateLimitRetries: number;
    averageLatencyMs: number;
}
export interface ContextWindowValidation {
    valid: boolean;
    reason?: string;
    suggestedProvider?: string;
}
declare const DEFAULT_RETRY_CONFIG: RetryConfig;
export declare const DEFAULT_PROVIDER_CONFIG: ProviderRetryConfig;
declare const PROVIDER_CONTEXT_LIMITS: Record<string, number>;
export declare class ProviderRetryHandler {
    private configs;
    private stats;
    private customProviders;
    constructor(customConfigs?: ProviderRetryConfig);
    private initStats;
    /**
     * Configure or update a provider's retry settings
     */
    configureProvider(provider: string, config: Partial<{
        timeout: number;
        retry: Partial<RetryConfig>;
        rateLimitRetries: number;
    }>): void;
    /**
     * Get current config for a provider
     */
    getConfig(provider: string): {
        timeout: number;
        retry: RetryConfig;
        rateLimitRetries: number;
    };
    /**
     * Execute a function with retry logic.
     *
     * @param options.timeout    Per-attempt timeout in ms (default: provider config).
     * @param options.deadline   Overall request deadline (epoch ms). ONE deadline
     *                           bounds all attempts and backoff waits — when the
     *                           next attempt cannot fit inside it, the last
     *                           error is thrown immediately instead of starting
     *                           an attempt that is doomed to be cut off.
     * @param options.onRetry    Called before each retry with (attempt, error, delayMs).
     */
    executeWithRetry<T>(provider: string, fn: () => Promise<T>, options?: {
        timeout?: number;
        deadline?: number;
        onRetry?: (attempt: number, error: any, delayMs: number) => void;
    }): Promise<T>;
    /**
     * Execute with custom timeout wrapper
     */
    private executeWithTimeout;
    /**
     * Check if an error should trigger a retry.
     *
     * Policy (P1-B): ONLY transient failures are retryable — network errors,
     * timeouts, 5xx and 429. Authentication (401/403), invalid requests
     * (400/404/422), payment/quota hard stops and every other 4xx are
     * permanent and fail fast. Statuses are matched NUMERICALLY (never by
     * substring — a message containing "500" or a status like 1500 must not
     * classify as a 500).
     */
    isRetryableError(error: any): boolean;
    /**
     * Detect hard non-retryable account/policy states.
     * These should fail fast instead of wasting retries.
     */
    private isPermanentProviderStateError;
    /**
     * Check if error is a rate limit (429)
     */
    isRateLimitError(error: any): boolean;
    /**
     * Calculate backoff delay with exponential increase and jitter
     */
    calculateBackoffDelay(attempt: number, config: RetryConfig, error?: any): number;
    /**
     * Validate context window size before sending request
     */
    validateContextWindow(provider: string, prompt: string, expectedTokens?: number): ContextWindowValidation;
    /**
     * Get retry statistics for a provider
     */
    getStats(provider: string): RetryStats;
    /**
     * Get all provider stats
     */
    getAllStats(): Record<string, RetryStats>;
    /**
     * Reset stats for a provider
     */
    resetStats(provider?: string): void;
    private createTimeoutError;
    private sleep;
    private recordSuccess;
    private recordFailure;
    private recordRetry;
}
/**
 * Create a retry handler with optional custom configs
 */
export declare function createRetryHandler(customConfigs?: ProviderRetryConfig): ProviderRetryHandler;
export declare function getDefaultRetryHandler(): ProviderRetryHandler;
export { DEFAULT_RETRY_CONFIG, PROVIDER_CONTEXT_LIMITS, };
