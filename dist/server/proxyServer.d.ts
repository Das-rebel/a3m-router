/**
 * A3M Router - OpenAI-Compatible Proxy Server
 *
 * Lightweight HTTP server that accepts OpenAI API requests and routes them
 * through the A3M Router engine. Uses only Node.js built-in http module.
 *
 * Endpoints:
 *   POST /v1/chat/completions   — OpenAI-compatible chat
 *   POST /v1/completions        — OpenAI completions
 *   GET  /v1/models             — List available models
 *   GET  /health                — Health check with provider status
 *
 * Build: npx tsc
 * Run:   npx a3m-router serve [--port 8787]
 */
import * as http from 'http';
import { ModelMapping } from './modelMapper';
import { ProviderHealthManager } from '../routing/providerHealth';
import { ProviderRetryHandler } from '../routing/providerRetry';
interface ChatMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string;
}
interface ProviderCallResult {
    content: string;
    model: string;
    usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
    };
    finish_reason: string;
    /** OpenAI-style function/tool calls, forwarded verbatim when the model emits them. */
    tool_calls?: any[];
}
/** Shared call options — tools/tool_choice forwarded for function-calling support. */
interface ProviderCallOptions {
    temperature?: number;
    max_tokens?: number;
    stream?: boolean;
    stop?: string | string[];
    tools?: any[];
    tool_choice?: any;
}
/**
 * Call the actual LLM provider with the given messages.
 * Handles OpenAI-compatible APIs, Anthropic, Google, and local providers.
 */
export declare function callProvider(mapping: ModelMapping, messages: ChatMessage[], options: ProviderCallOptions): Promise<ProviderCallResult>;
/**
 * SSE error event payload — the DOCUMENTED failure shape for streaming
 * responses. An upstream failure must NEVER be turned into a normal
 * assistant content chunk (e.g. "Error: ..." text): clients cannot
 * distinguish it from a real answer. Before any byte is written the stream
 * path returns a structured JSON error like the non-streaming path; once
 * the stream has started, failures are reported with this event:
 *
 *   data: {"id":...,"object":"chat.completion.chunk","created":...,
 *          "model":...,"error":{"message":...,"type":"upstream_error","code":...}}
 *
 *   data: [DONE]
 */
export declare function sseErrorPayload(requestId: string, model: string, message: string, code?: number): Record<string, unknown>;
/**
 * Emit the documented SSE error event and terminate the stream cleanly.
 * Only valid once the SSE headers are already sent.
 */
export declare function writeSseError(res: http.ServerResponse, requestId: string, model: string, message: string, code?: number): void;
/**
 * Stream a response with the SAME provider eligibility, retry, health and
 * failure policy as the non-streaming path (callWithFallback): candidates
 * are tried in fallback-chain order until one commits; circuit-open
 * providers are skipped; outcomes are recorded in the health manager.
 *
 * Returns the mapping of the provider that ACTUALLY served the stream, or
 * null when every candidate failed (a structured JSON error response is
 * written before headers, matching the non-streaming error shape).
 */
export declare function streamProviderResponse(res: http.ServerResponse, mapping: ModelMapping, messages: ChatMessage[], options: ProviderCallOptions, requestId: string, execOpts?: FallbackExecOptions): Promise<ModelMapping | null>;
/** Dependency-injectable collaborators for callWithFallback / streaming. */
export interface FallbackExecOptions {
    /** Health manager to consult and update (default: globalHealthManager). */
    health?: ProviderHealthManager;
    /** Retry policy handler (default: getDefaultRetryHandler()). */
    retry?: ProviderRetryHandler;
    /** Overall deadline for the WHOLE chain, in ms from now. */
    deadlineMs?: number;
}
/**
 * Build the explicit fallback chain for a model request:
 *   1. the router's primary nomination,
 *   2. for "auto"/"jev-auto": the router's own fallback order,
 *   3. every other credentialed API provider (priority order, intended model).
 * Circuit-open providers are skipped; the result is deterministic.
 */
export declare function buildFallbackChain(model: string, prompt: string, health?: ProviderHealthManager): ModelMapping[];
/**
 * Fallback chain for an already-resolved primary mapping (streaming path).
 */
export declare function buildFallbackChainFromSeed(primary: ModelMapping, health?: ProviderHealthManager): ModelMapping[];
/**
 * Try the primary mapping, then fall back through an explicit health-aware
 * chain. Every attempt goes through the retry handler (transient failures
 * only), and every outcome is recorded in the health manager against the
 * provider/model pair that actually served the attempt.
 */
export declare function callWithFallback(model: string, messages: ChatMessage[], options: ProviderCallOptions, prompt: string, execOpts?: FallbackExecOptions): Promise<{
    result: ProviderCallResult;
    mapping: ModelMapping;
}>;
/**
 * Create and start the A3M Router proxy server.
 *
 * Uses a route table pattern (router.ts) for pluggable endpoint registration.
 * To add a new endpoint:
 *   1. Create src/server/handlers/yourHandler.ts
 *   2. Import and register: registerRoute('GET', /^\/path$/, handleYourPath);
 *
 * Refuses to start (throws) when the configuration is insecure: a
 * non-loopback bind with no A3M_API_KEY and dev-mode off would expose an
 * unauthenticated provider-spending endpoint (see assertSecureStartup).
 *
 * @param port - Port to listen on (default: A3M_PORT, legacy PORT, else 8787)
 * @returns The http.Server instance
 */
export declare function createProxyServer(port?: number): http.Server;
export { costTracker, requestLogs } from './state';
export type { RequestLog } from './state';
export { readBodyLimited, HttpBodyError, fetchWithGuards, isTimeoutError } from './router';
export { validateChatRequest, validateCompletionRequest } from './validation';
export { loadConfig, assertSecureStartup, isLoopbackHost } from './config';
export type { GatewayConfig } from './config';
export { authorizeRequest, extractApiKey, constantTimeEqual } from './auth';
export default createProxyServer;
