"use strict";
/**
 * A3M Router - Per-Provider Retry Logic
 *
 * Implements exponential backoff with jitter for transient errors,
 * rate limit (429) handling with Retry-After header support,
 * and context window validation before sending requests.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PROVIDER_CONTEXT_LIMITS = exports.DEFAULT_RETRY_CONFIG = exports.ProviderRetryHandler = exports.DEFAULT_PROVIDER_CONFIG = exports.ProviderHttpError = void 0;
exports.createRetryHandler = createRetryHandler;
exports.getDefaultRetryHandler = getDefaultRetryHandler;
const tokenUtils_1 = require("../utils/tokenUtils");
// ============================================================
// TYPES
// ============================================================
/**
 * Structured upstream HTTP failure. Carries the numeric status and response
 * headers so the retry policy can classify the error exactly (5xx/429 →
 * retryable, 4xx → permanent) and honour `Retry-After` — plain `Error`
 * objects lose all of that.
 */
class ProviderHttpError extends Error {
    status;
    headers;
    constructor(status, message, headers) {
        super(message);
        this.name = 'ProviderHttpError';
        this.status = status;
        this.headers = headers || {};
    }
}
exports.ProviderHttpError = ProviderHttpError;
// ============================================================
// DEFAULT CONFIGURATION
// ============================================================
const DEFAULT_RETRY_CONFIG = {
    maxRetries: 3,
    initialDelayMs: 1000,
    maxDelayMs: 30000,
    backoffMultiplier: 2,
    retryableErrors: [
        'ECONNRESET',
        'ETIMEDOUT',
        'ECONNREFUSED',
        '503',
        '429',
        '500',
        '502',
        '504',
        'NETWORK_ERROR',
        'TIMEOUT',
        'SOCKET_HANG_UP',
        'EAI_AGAIN',
    ],
};
exports.DEFAULT_RETRY_CONFIG = DEFAULT_RETRY_CONFIG;
exports.DEFAULT_PROVIDER_CONFIG = {
    // Chinese providers need longer timeouts and more retries
    'deepseek': {
        timeout: 30000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 5,
            initialDelayMs: 2000,
        },
        rateLimitRetries: 3,
    },
    'zhipu': {
        timeout: 25000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 4,
            initialDelayMs: 1500,
        },
        rateLimitRetries: 3,
    },
    'qwen': {
        timeout: 25000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 4,
        },
        rateLimitRetries: 3,
    },
    'moonshot': {
        timeout: 25000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 4,
        },
        rateLimitRetries: 3,
    },
    'minimax': {
        timeout: 20000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 3,
        },
        rateLimitRetries: 2,
    },
    'yi': {
        timeout: 20000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 3,
        },
        rateLimitRetries: 2,
    },
    // US providers are faster
    'openai': {
        timeout: 15000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 3,
        },
        rateLimitRetries: 2,
    },
    'anthropic': {
        timeout: 15000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 3,
        },
        rateLimitRetries: 2,
    },
    'groq': {
        timeout: 10000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 2,
        },
        rateLimitRetries: 1,
    },
    'cerebras': {
        timeout: 10000,
        retry: {
            ...DEFAULT_RETRY_CONFIG,
            maxRetries: 2,
        },
        rateLimitRetries: 1,
    },
    // Default fallback for unknown providers
    'default': {
        timeout: 15000,
        retry: { ...DEFAULT_RETRY_CONFIG },
        rateLimitRetries: 2,
    },
};
// Provider context window limits (approximate)
const PROVIDER_CONTEXT_LIMITS = {
    'openai': 128000,
    'anthropic': 200000,
    'deepseek': 64000,
    'qwen': 32000,
    'zhipu': 128000,
    'moonshot': 128000,
    'minimax': 1000000,
    'yi': 16000,
    'groq': 32000,
    'cerebras': 8000,
    'default': 8192,
};
exports.PROVIDER_CONTEXT_LIMITS = PROVIDER_CONTEXT_LIMITS;
// ============================================================
// PROVIDER RETRY HANDLER
// ============================================================
/**
 * Exact network failure codes that are always transient.
 */
const NETWORK_RETRYABLE_CODES = [
    'ECONNRESET',
    'ETIMEDOUT',
    'ECONNREFUSED',
    'EAI_AGAIN',
    'NETWORK_ERROR',
    'SOCKET_HANG_UP',
    'UND_ERR_SOCKET',
];
/**
 * Conservative transient phrasing for errors that carry no numeric status
 * or code. Deliberately excludes bare numbers (substring "500" matching
 * misclassified unrelated messages as retryable).
 */
const RETRYABLE_MESSAGE_PATTERNS = [
    'econnreset',
    'etimedout',
    'econnrefused',
    'eai_again',
    'socket hang up',
    'network error',
    'timed out',
    'timeout',
    'temporarily unavailable',
    'service unavailable',
    'rate limit',
];
class ProviderRetryHandler {
    configs;
    stats;
    customProviders;
    constructor(customConfigs) {
        this.configs = new Map();
        this.stats = new Map();
        this.customProviders = new Set();
        // Initialize with defaults
        for (const [provider, config] of Object.entries(exports.DEFAULT_PROVIDER_CONFIG)) {
            this.configs.set(provider, {
                timeout: config.timeout,
                retry: { ...config.retry },
                rateLimitRetries: config.rateLimitRetries ?? 2,
            });
            this.initStats(provider);
        }
        // Apply custom configs
        if (customConfigs) {
            for (const [provider, config] of Object.entries(customConfigs)) {
                this.configureProvider(provider, config);
            }
        }
    }
    initStats(provider) {
        this.stats.set(provider, {
            totalRequests: 0,
            successfulRequests: 0,
            failedRequests: 0,
            totalRetries: 0,
            rateLimitRetries: 0,
            averageLatencyMs: 0,
        });
    }
    /**
     * Configure or update a provider's retry settings
     */
    configureProvider(provider, config) {
        const existing = this.configs.get(provider) || {
            timeout: 15000,
            retry: { ...DEFAULT_RETRY_CONFIG },
            rateLimitRetries: 2,
        };
        this.configs.set(provider, {
            timeout: config.timeout ?? existing.timeout,
            retry: {
                ...existing.retry,
                ...config.retry,
                retryableErrors: config.retry?.retryableErrors ?? existing.retry.retryableErrors,
            },
            rateLimitRetries: config.rateLimitRetries ?? existing.rateLimitRetries,
        });
        if (!this.stats.has(provider)) {
            this.initStats(provider);
        }
        this.customProviders.add(provider);
    }
    /**
     * Get current config for a provider
     */
    getConfig(provider) {
        return (this.configs.get(provider) ||
            this.configs.get('default'));
    }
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
    async executeWithRetry(provider, fn, options) {
        const config = this.getConfig(provider);
        const timeout = options?.timeout ?? config.timeout;
        let lastError;
        let attempts = 0;
        for (let retryAttempt = 0; retryAttempt <= config.retry.maxRetries; retryAttempt++) {
            attempts++;
            // Per-attempt timeout never exceeds the overall deadline.
            const remainingMs = options?.deadline ? options.deadline - Date.now() : Infinity;
            if (remainingMs <= 0) {
                break;
            }
            const attemptTimeout = Math.min(timeout, remainingMs);
            try {
                const result = await this.executeWithTimeout(fn, attemptTimeout);
                // Success - update stats
                this.recordSuccess(provider, 0);
                return result;
            }
            catch (error) {
                lastError = error;
                // Check if we've exhausted retries
                if (retryAttempt >= config.retry.maxRetries) {
                    break;
                }
                // Check if error is retryable
                if (!this.isRetryableError(error)) {
                    this.recordFailure(provider, attempts - 1);
                    throw error;
                }
                // Handle rate limiting (429)
                const isRateLimit = this.isRateLimitError(error);
                const rateLimitRetries = isRateLimit ? config.rateLimitRetries : 0;
                if (isRateLimit && retryAttempt >= rateLimitRetries) {
                    // Exceeded rate limit retries
                    this.recordFailure(provider, attempts - 1);
                    throw error;
                }
                // Calculate delay (Retry-After honoured for 429)
                const delayMs = this.calculateBackoffDelay(retryAttempt, config.retry, error);
                // One overall deadline: if the backoff wait plus a fresh attempt
                // cannot finish inside the remaining budget, stop here and surface
                // the last error rather than looping past the deadline.
                if (options?.deadline && Date.now() + delayMs >= options.deadline) {
                    this.recordFailure(provider, attempts - 1);
                    throw error;
                }
                // Notify callback if provided
                if (options?.onRetry) {
                    options.onRetry(retryAttempt + 1, error, delayMs);
                }
                // Wait before retry
                await this.sleep(delayMs);
                this.recordRetry(provider, isRateLimit);
            }
        }
        this.recordFailure(provider, attempts - 1);
        throw lastError;
    }
    /**
     * Execute with custom timeout wrapper
     */
    async executeWithTimeout(fn, timeoutMs) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(this.createTimeoutError(timeoutMs));
            }, timeoutMs);
            fn()
                .then((result) => {
                clearTimeout(timer);
                resolve(result);
            })
                .catch((error) => {
                clearTimeout(timer);
                reject(error);
            });
        });
    }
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
    isRetryableError(error) {
        if (!error)
            return false;
        // Known non-retryable account/quota/policy states seen in Chinese provider APIs.
        if (this.isPermanentProviderStateError(error)) {
            return false;
        }
        // Numeric status — exact classification.
        const status = Number(error.status ?? error.statusCode ?? 0);
        if (Number.isFinite(status) && status > 0) {
            if (status === 408 || status === 429)
                return true; // timeout / rate limit
            if (status >= 500 && status < 600)
                return true; // server-side, transient
            if (status >= 400 && status < 500)
                return false; // client error — permanent
        }
        // Network-level failure codes — exact match on code/errno.
        const code = String(error.code ?? error.errno ?? '').toUpperCase();
        if (code && NETWORK_RETRYABLE_CODES.includes(code))
            return true;
        // Configured extension codes (non-numeric entries only; numeric ones are
        // superseded by the exact status logic above).
        const config = this.configs.get('default').retry;
        const retryableErrors = config.retryableErrors || DEFAULT_RETRY_CONFIG.retryableErrors;
        for (const retryable of retryableErrors) {
            if (/\d/.test(retryable))
                continue;
            if (code === retryable.toUpperCase())
                return true;
        }
        // Message heuristics for errors that carry no status/code (conservative
        // transient phrasing only — never numeric substrings).
        const message = String(error.message || '').toLowerCase();
        if (message && RETRYABLE_MESSAGE_PATTERNS.some((p) => message.includes(p))) {
            return true;
        }
        return false;
    }
    /**
     * Detect hard non-retryable account/policy states.
     * These should fail fast instead of wasting retries.
     */
    isPermanentProviderStateError(error) {
        const status = Number(error?.status ?? error?.statusCode ?? 0);
        const message = String(error?.message || '').toLowerCase();
        const code = String(error?.code || '').toLowerCase();
        // Payment/balance/account states are generally non-retryable without human action.
        if (status === 402)
            return true;
        if (status === 401 || status === 403)
            return true;
        const hardPatterns = [
            'insufficient',
            'balance',
            'invalid api key',
            'incorrect api key',
            'access terminated',
            'account abnormal',
            '违规',
            'quota exhausted',
            'hour allocated quota exceeded',
            'week allocated quota exceeded',
            'month allocated quota exceeded',
            'tpd rate limit'
        ];
        for (const p of hardPatterns) {
            if (message.includes(p) || code.includes(p))
                return true;
        }
        return false;
    }
    /**
     * Check if error is a rate limit (429)
     */
    isRateLimitError(error) {
        return error?.status === 429 || error?.statusCode === 429;
    }
    /**
     * Calculate backoff delay with exponential increase and jitter
     */
    calculateBackoffDelay(attempt, config, error) {
        // Check for Retry-After header on 429
        if (error && this.isRateLimitError(error)) {
            const retryAfter = error.headers?.['retry-after'] || error.headers?.['Retry-After'];
            if (retryAfter) {
                const retryAfterMs = parseInt(String(retryAfter), 10) * 1000;
                if (!isNaN(retryAfterMs) && retryAfterMs > 0) {
                    return Math.min(retryAfterMs, config.maxDelayMs);
                }
                // Could also be a date string - handle that case too
                const retryAfterDate = new Date(retryAfter);
                if (!isNaN(retryAfterDate.getTime())) {
                    const diffMs = retryAfterDate.getTime() - Date.now();
                    if (diffMs > 0) {
                        return Math.min(diffMs, config.maxDelayMs);
                    }
                }
            }
        }
        // Exponential backoff: initialDelay * (multiplier ^ attempt)
        const baseDelay = config.initialDelayMs * Math.pow(config.backoffMultiplier, attempt);
        // Cap at max delay
        const cappedDelay = Math.min(baseDelay, config.maxDelayMs);
        // Add jitter: delay *= (0.5 + random * 0.5) = delay * [0.5, 1.0]
        const jitter = 0.5 + Math.random() * 0.5;
        return Math.floor(cappedDelay * jitter);
    }
    /**
     * Validate context window size before sending request
     */
    validateContextWindow(provider, prompt, expectedTokens) {
        // Use actual token count or estimate
        const actualTokens = expectedTokens || (0, tokenUtils_1.estimateTokens)(prompt);
        // Get provider's context limit
        const contextLimit = PROVIDER_CONTEXT_LIMITS[provider] || PROVIDER_CONTEXT_LIMITS['default'];
        // Estimate output tokens (rough guess: 25% of input for responses)
        const estimatedOutputTokens = Math.floor(actualTokens * 0.25);
        const totalTokens = actualTokens + estimatedOutputTokens;
        if (totalTokens > contextLimit) {
            // Find alternative providers with larger context
            const largerProviders = Object.entries(PROVIDER_CONTEXT_LIMITS)
                .filter(([name, limit]) => name !== provider && limit > contextLimit)
                .sort(([, a], [, b]) => b - a);
            const suggested = largerProviders.length > 0 ? largerProviders[0][0] : undefined;
            return {
                valid: false,
                reason: `Context window exceeded: ${totalTokens} tokens (estimated) > ${contextLimit} limit for ${provider}`,
                suggestedProvider: suggested,
            };
        }
        return { valid: true };
    }
    /**
     * Get retry statistics for a provider
     */
    getStats(provider) {
        return this.stats.get(provider) || this.initStats(provider);
    }
    /**
     * Get all provider stats
     */
    getAllStats() {
        const result = {};
        for (const [provider, stats] of this.stats.entries()) {
            result[provider] = stats;
        }
        return result;
    }
    /**
     * Reset stats for a provider
     */
    resetStats(provider) {
        if (provider) {
            this.initStats(provider);
        }
        else {
            for (const provider of this.configs.keys()) {
                this.initStats(provider);
            }
        }
    }
    // ============================================================
    // PRIVATE HELPERS
    // ============================================================
    createTimeoutError(timeoutMs) {
        const error = new Error(`Request timed out after ${timeoutMs}ms`);
        error.code = 'ETIMEDOUT';
        error.status = 408;
        error.statusCode = 408;
        return error;
    }
    sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
    recordSuccess(provider, latencyMs) {
        const stats = this.stats.get(provider);
        if (!stats)
            return;
        stats.totalRequests++;
        stats.successfulRequests++;
        // Running average for latency
        if (latencyMs > 0) {
            const totalLatency = stats.averageLatencyMs * (stats.totalRequests - 1) + latencyMs;
            stats.averageLatencyMs = totalLatency / stats.totalRequests;
        }
    }
    recordFailure(provider, retryCount) {
        const stats = this.stats.get(provider);
        if (!stats)
            return;
        stats.totalRequests++;
        stats.failedRequests++;
        stats.totalRetries += retryCount;
    }
    recordRetry(provider, isRateLimit) {
        const stats = this.stats.get(provider);
        if (!stats)
            return;
        stats.totalRetries++;
        if (isRateLimit) {
            stats.rateLimitRetries++;
        }
    }
}
exports.ProviderRetryHandler = ProviderRetryHandler;
// ============================================================
// CONVENIENCE FUNCTIONS
// ============================================================
/**
 * Create a retry handler with optional custom configs
 */
function createRetryHandler(customConfigs) {
    return new ProviderRetryHandler(customConfigs);
}
/**
 * Default retry handler instance (singleton)
 */
let defaultHandler = null;
function getDefaultRetryHandler() {
    if (!defaultHandler) {
        defaultHandler = new ProviderRetryHandler();
    }
    return defaultHandler;
}
//# sourceMappingURL=providerRetry.js.map