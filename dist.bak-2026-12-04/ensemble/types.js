"use strict";
/**
 * Parallel Ensemble Execution Engine for A3M Router
 *
 * Dispatches a task prompt to N models concurrently, handles per-model
 * timeouts and retries, collects successful responses, and merges results
 * via confidence-weighted voting with Shapley credit assignment.
 *
 * Integration points:
 *   - providerRetry.ts: ProviderRetryHandler for per-model retry logic
 *   - shapleyValue.ts: calculateEnhancedShapley, applyCredit, summarize
 *   - jevRouter.ts: MIN_CONFIDENCE guard for confidence filtering
 *   - optionAttention.ts: optionTextForModel for candidate profiling
 *   - providerConfig.ts: getAvailableProviders for provider metadata
 *   - proxyServer.ts: callProvider for actual LLM calls
 *
 * Observability: X-Ensemble-Provenance header pattern for tracing.
 */
Object.defineProperty(exports, "__esModule", { value: true });
//# sourceMappingURL=types.js.map