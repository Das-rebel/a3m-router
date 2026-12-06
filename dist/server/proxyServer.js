"use strict";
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
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.constantTimeEqual = exports.extractApiKey = exports.authorizeRequest = exports.isLoopbackHost = exports.assertSecureStartup = exports.loadConfig = exports.validateCompletionRequest = exports.validateChatRequest = exports.isTimeoutError = exports.fetchWithGuards = exports.HttpBodyError = exports.readBodyLimited = exports.requestLogs = exports.costTracker = void 0;
exports.callProvider = callProvider;
exports.sseErrorPayload = sseErrorPayload;
exports.writeSseError = writeSseError;
exports.streamProviderResponse = streamProviderResponse;
exports.buildFallbackChain = buildFallbackChain;
exports.buildFallbackChainFromSeed = buildFallbackChainFromSeed;
exports.callWithFallback = callWithFallback;
exports.createProxyServer = createProxyServer;
const http = __importStar(require("http"));
const modelMapper_1 = require("./modelMapper");
const config_1 = require("./config");
const router_1 = require("./router");
const providerConfig_1 = require("../providers/providerConfig");
const router_2 = require("./router");
const providerHealth_1 = require("../routing/providerHealth");
const providerRetry_1 = require("../routing/providerRetry");
const advancedRouter_1 = require("../routing/advancedRouter");
const chatHandler_1 = require("./handlers/chatHandler");
const completionsHandler_1 = require("./handlers/completionsHandler");
const modelsHandler_1 = require("./handlers/modelsHandler");
const healthHandler_1 = require("./handlers/healthHandler");
const metricsHandler_1 = require("./handlers/metricsHandler");
const embeddingsHandler_1 = require("./handlers/embeddingsHandler");
// ============================================================
// HELPERS
// ============================================================
function generateId() {
    return "chatcmpl-" + Math.random().toString(36).substring(2, 14) + Date.now().toString(36);
}
/**
 * Validate that a URL is safe to fetch (http/https only).
 * Prevents SSRF via file://, javascript:, data:, etc.
 */
function isValidUrl(url) {
    try {
        const parsed = new URL(url);
        return ['http:', 'https:'].includes(parsed.protocol);
    }
    catch {
        return false;
    }
}
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
        req.on("error", reject);
    });
}
/**
 * Fetch an upstream provider with a timeout and client-disconnect
 * cancellation — implementation lives in router.ts (fetchWithGuards) so
 * handlers can share it without an import cycle.
 */
function jsonResponse(res, statusCode, body) {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end(payload);
}
function errorResponse(res, statusCode, message, errorType = "server_error") {
    jsonResponse(res, statusCode, {
        error: {
            message,
            type: errorType,
            code: statusCode,
        },
    });
}
/** An empty 200 (dead key returning blank content) is NOT a usable answer. */
function isUsableResult(r) {
    if (!r)
        return false;
    if (r.tool_calls && r.tool_calls.length > 0)
        return true;
    return !!(r.content && r.content.trim().length > 0);
}
/**
 * Call the actual LLM provider with the given messages.
 * Handles OpenAI-compatible APIs, Anthropic, Google, and local providers.
 */
async function callProvider(mapping, messages, options) {
    const { providerId, model, baseUrl, apiKey, type } = mapping;
    const maxTokens = options.max_tokens || 1024;
    // Local providers (Ollama, vLLM, LM Studio)
    if (type === "local" || type === "cli") {
        return callLocalProvider(mapping, messages, maxTokens, options);
    }
    // Anthropic has a different API format
    if (providerId === "anthropic") {
        return callAnthropicProvider(mapping, messages, options);
    }
    // Google Gemini has a different API format
    if (providerId === "google") {
        return callGoogleProvider(mapping, messages, options);
    }
    // Standard OpenAI-compatible API (Groq, Cerebras, Mistral, DeepSeek, OpenAI, etc.)
    return callOpenAICompatibleProvider(mapping, messages, options);
}
/**
 * Build a ProviderHttpError from a non-ok upstream Response. The body is
 * truncated and only the status and header NAMES/values needed by the retry
 * policy (e.g. Retry-After) are kept — never credentials.
 */
async function providerHttpErrorFromResponse(resp) {
    const headers = {};
    resp.headers?.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
    });
    let bodySnippet = '';
    try {
        bodySnippet = (await resp.text()).substring(0, 200);
    }
    catch {
        // body unreadable — the status line is still enough
    }
    return new providerRetry_1.ProviderHttpError(resp.status, `Upstream ${resp.status}: ${bodySnippet}`, headers);
}
/**
 * Standard OpenAI-compatible API call.
 */
async function callOpenAICompatibleProvider(mapping, messages, options) {
    const { model, baseUrl, apiKey } = mapping;
    if (!isValidUrl(baseUrl)) {
        throw new Error('Invalid provider baseUrl: ' + baseUrl);
    }
    const body = {
        model,
        messages,
        max_tokens: options.max_tokens || 1024,
    };
    if (options.temperature !== undefined)
        body.temperature = options.temperature;
    if (options.stop)
        body.stop = options.stop;
    if (options.tools)
        body.tools = options.tools;
    if (options.tool_choice !== undefined)
        body.tool_choice = options.tool_choice;
    const headers = {
        "Content-Type": "application/json",
    };
    if (apiKey) {
        headers["Authorization"] = `Bearer ${apiKey}`;
    }
    const resp = await (0, router_1.fetchWithGuards)(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
    });
    // Non-2xx: raise a structured error carrying the status + headers so the
    // retry policy can classify it (retryable 5xx/429 vs permanent 4xx) and
    // honour Retry-After. (Previously the raw body was pushed through
    // resp.json() and surfaced as a status-less SyntaxError/generic Error.)
    if (!resp.ok) {
        throw await providerHttpErrorFromResponse(resp);
    }
    const data = await resp.json();
    if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
    }
    return {
        content: data.choices?.[0]?.message?.content || "",
        tool_calls: data.choices?.[0]?.message?.tool_calls || undefined,
        model: data.model || model,
        usage: data.usage || {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
        },
        finish_reason: data.choices?.[0]?.finish_reason || "stop",
    };
}
/**
 * Anthropic Messages API call.
 */
async function callAnthropicProvider(mapping, messages, options) {
    const { model, baseUrl, apiKey } = mapping;
    // Convert OpenAI format to Anthropic format
    let systemPrompt = "";
    const anthropicMessages = [];
    for (const msg of messages) {
        if (msg.role === "system") {
            systemPrompt += (systemPrompt ? "\n" : "") + msg.content;
        }
        else {
            anthropicMessages.push({ role: msg.role, content: msg.content });
        }
    }
    const body = {
        model,
        messages: anthropicMessages,
        max_tokens: options.max_tokens || 1024,
    };
    if (systemPrompt)
        body.system = systemPrompt;
    if (options.temperature !== undefined)
        body.temperature = options.temperature;
    if (options.stop)
        body.stop_sequences = Array.isArray(options.stop) ? options.stop : [options.stop];
    const resp = await (0, router_1.fetchWithGuards)(baseUrl, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey || "",
            "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
    });
    if (!resp.ok) {
        throw await providerHttpErrorFromResponse(resp);
    }
    const data = await resp.json();
    if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
    }
    const content = data.content?.[0]?.text || "";
    const inputTokens = data.usage?.input_tokens || 0;
    const outputTokens = data.usage?.output_tokens || 0;
    return {
        content,
        model: data.model || model,
        usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
        },
        finish_reason: data.stop_reason || "stop",
    };
}
/**
 * Google Gemini API call.
 */
async function callGoogleProvider(mapping, messages, options) {
    const { model, apiKey } = mapping;
    // Send the API key in the `x-goog-api-key` header instead of the query
    // string, so it cannot leak through URLs, proxies or error messages.
    const baseUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    // Convert OpenAI format to Gemini format
    const contents = [];
    let systemInstruction = null;
    for (const msg of messages) {
        if (msg.role === "system") {
            systemInstruction = { parts: [{ text: msg.content }] };
        }
        else {
            contents.push({
                role: msg.role === "assistant" ? "model" : "user",
                parts: [{ text: msg.content }],
            });
        }
    }
    const body = {
        contents,
        generationConfig: {
            maxOutputTokens: options.max_tokens || 1024,
        },
    };
    if (systemInstruction)
        body.systemInstruction = systemInstruction;
    if (options.temperature !== undefined)
        body.generationConfig.temperature = options.temperature;
    if (options.stop)
        body.generationConfig.stopSequences = Array.isArray(options.stop) ? options.stop : [options.stop];
    // Translate OpenAI-style tools → Gemini functionDeclarations, and map any
    // tool_choice="required" to Gemini's function-calling mode.
    if (options.tools && options.tools.length > 0) {
        body.tools = [{
                functionDeclarations: options.tools.map((t) => ({
                    name: t.function?.name || t.name,
                    description: t.function?.description || t.description || "",
                    parameters: t.function?.parameters || t.parameters || { type: "OBJECT", properties: {} },
                })),
            }];
    }
    if (options.tool_choice === "required" || options.tool_choice === "any") {
        body.toolConfig = { functionCallingConfig: { mode: "ANY" } };
    }
    const resp = await (0, router_1.fetchWithGuards)(baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey || "" },
        body: JSON.stringify(body),
    });
    if (!resp.ok) {
        throw await providerHttpErrorFromResponse(resp);
    }
    const data = await resp.json();
    if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
    }
    const parts = data.candidates?.[0]?.content?.parts || [];
    const content = parts.find((p) => typeof p.text === "string")?.text || "";
    // Map Gemini functionCall parts back to OpenAI-style tool_calls.
    const fcParts = parts.filter((p) => p.functionCall);
    let toolCalls;
    if (fcParts.length > 0) {
        toolCalls = fcParts.map((p, i) => ({
            id: `call_${requestIdSuffix()}_${i}`,
            type: "function",
            function: {
                name: p.functionCall.name,
                arguments: JSON.stringify(p.functionCall.args ?? {}),
            },
        }));
    }
    const tokensIn = data.usageMetadata?.promptTokenCount || 0;
    const tokensOut = data.usageMetadata?.candidatesTokenCount || 0;
    return {
        content,
        tool_calls: toolCalls,
        model,
        usage: {
            prompt_tokens: tokensIn,
            completion_tokens: tokensOut,
            total_tokens: tokensIn + tokensOut,
        },
        finish_reason: toolCalls ? "tool_calls" : (data.candidates?.[0]?.finishReason || "stop"),
    };
}
/** Short unique-ish suffix for synthesized tool_call ids. */
function requestIdSuffix() {
    return Math.random().toString(36).substring(2, 10);
}
/**
 * Local provider call (Ollama, vLLM, LM Studio).
 */
async function callLocalProvider(mapping, messages, maxTokens, options) {
    const { model, baseUrl, providerId } = mapping;
    // Ollama uses /api/chat
    if (providerId === "ollama") {
        const ollamaUrl = (baseUrl || "http://127.0.0.1:11439/api/chat").replace("/api/generate", "/api/chat");
        if (!isValidUrl(ollamaUrl) && !ollamaUrl.startsWith("http://127.0.0.1") && !ollamaUrl.startsWith("http://localhost")) {
            throw new Error('Invalid Ollama URL: ' + ollamaUrl);
        }
        const ollamaBody = { model, messages, stream: false, options: { num_predict: maxTokens } };
        if (options.tools)
            ollamaBody.tools = options.tools;
        const resp = await (0, router_1.fetchWithGuards)(ollamaUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(ollamaBody),
        });
        if (!resp.ok) {
            throw await providerHttpErrorFromResponse(resp);
        }
        const data = await resp.json();
        return {
            content: data.message?.content || "",
            tool_calls: data.message?.tool_calls || undefined,
            model,
            usage: { prompt_tokens: data.prompt_eval_count || 0, completion_tokens: data.eval_count || 0, total_tokens: (data.prompt_eval_count || 0) + (data.eval_count || 0) },
            finish_reason: "stop",
        };
    }
    // vLLM and LM Studio use OpenAI-compatible API
    const localBody = { model, messages, max_tokens: maxTokens };
    if (options.tools)
        localBody.tools = options.tools;
    const resp = await (0, router_1.fetchWithGuards)(baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(localBody),
    });
    if (!resp.ok) {
        throw await providerHttpErrorFromResponse(resp);
    }
    const data = await resp.json();
    if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
    }
    return {
        content: data.choices?.[0]?.message?.content || "",
        model: data.model || model,
        usage: data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        finish_reason: data.choices?.[0]?.finish_reason || "stop",
    };
}
// ============================================================
// STREAMING SUPPORT
// ============================================================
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
function sseErrorPayload(requestId, model, message, code = 502) {
    return {
        id: requestId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        error: { message, type: "upstream_error", code },
    };
}
/**
 * Emit the documented SSE error event and terminate the stream cleanly.
 * Only valid once the SSE headers are already sent.
 */
function writeSseError(res, requestId, model, message, code = 502) {
    res.write(`data: ${JSON.stringify(sseErrorPayload(requestId, model, message, code))}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
}
/**
 * Stream a single provider response as SSE chunks.
 *
 * Failure semantics:
 *  - connect/HTTP-status failures happen BEFORE the SSE headers are written
 *    (committed=false) so the caller can fall through to the next candidate
 *    or answer with a structured JSON error;
 *  - failures after the stream started are reported with the documented SSE
 *    error event (writeSseError) — never a fake content chunk.
 */
async function streamFromProvider(res, mapping, messages, options, requestId) {
    const { model, baseUrl, apiKey, type, providerId } = mapping;
    const maxTokens = options.max_tokens || 1024;
    try {
        // Google doesn't support SSE streaming in the same way; buffer via the
        // non-streaming call. Failures here are pre-commit.
        if (providerId === "google") {
            const result = await callProvider(mapping, messages, { ...options, stream: false });
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
            });
            const chunk = {
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: result.model,
                choices: [{ index: 0, delta: { content: result.content }, finish_reason: null }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            const doneChunk = {
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: result.model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            };
            res.write(`data: ${JSON.stringify(doneChunk)}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return { ok: true, committed: true };
        }
        // Build request body
        const body = { model, messages, max_tokens: maxTokens, stream: true };
        if (options.temperature !== undefined)
            body.temperature = options.temperature;
        if (options.stop)
            body.stop = options.stop;
        const headers = { "Content-Type": "application/json" };
        // Provider-specific header setup
        if (providerId === "anthropic") {
            headers["x-api-key"] = apiKey || "";
            headers["anthropic-version"] = "2023-06-01";
        }
        else if (apiKey) {
            headers["Authorization"] = `Bearer ${apiKey}`;
        }
        // Determine the correct URL for streaming
        let streamUrl = baseUrl;
        // Anthropic streaming URL is the same but we need to set stream: true
        if (providerId === "anthropic") {
            body.stream = true;
        }
        // Ollama streaming
        if (providerId === "ollama") {
            streamUrl = (baseUrl || "http://127.0.0.1:11439/api/chat").replace("/api/generate", "/api/chat");
            body.stream = true;
        }
        if (!isValidUrl(streamUrl) && !streamUrl.startsWith("http://127.0.0.1") && !streamUrl.startsWith("http://localhost")) {
            throw new Error('Invalid stream URL: ' + streamUrl);
        }
        const resp = await (0, router_1.fetchWithGuards)(streamUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
        });
        // Non-2xx is a pre-commit failure: status + headers travel in a
        // ProviderHttpError so the caller can retry/fall back or answer with a
        // structured JSON error — never a fake content chunk.
        if (!resp.ok) {
            throw await providerHttpErrorFromResponse(resp);
        }
        // Commit point: SSE headers go out only after a healthy upstream
        // connection (the router enforces the configured CORS policy on every
        // writeHead, including this one).
        res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
        });
        if (!resp.body) {
            // No streaming body available; fall back to reading full response
            const text = await resp.text();
            try {
                const data = JSON.parse(text);
                const content = providerId === "anthropic"
                    ? (data.content?.map((c) => c.text).join("") || "")
                    : (data.choices?.[0]?.message?.content || text);
                const chunk = {
                    id: requestId,
                    object: "chat.completion.chunk",
                    created: Math.floor(Date.now() / 1000),
                    model,
                    choices: [{ index: 0, delta: { content }, finish_reason: null }],
                };
                res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            }
            catch {
                const chunk = {
                    id: requestId,
                    object: "chat.completion.chunk",
                    created: Math.floor(Date.now() / 1000),
                    model,
                    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
                };
                res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            }
            const doneChunk = {
                id: requestId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            };
            res.write(`data: ${JSON.stringify(doneChunk)}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return { ok: true, committed: true };
        }
        // Stream the response through
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            // Process SSE lines from the upstream provider
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";
            for (const line of lines) {
                const trimmed = line.trim();
                // Skip empty lines and comments
                if (!trimmed || trimmed.startsWith(":"))
                    continue;
                // If the upstream is already sending SSE format, relay it (replacing the ID)
                if (trimmed.startsWith("data: ")) {
                    const payload = trimmed.substring(6);
                    // Check for [DONE]
                    if (payload === "[DONE]") {
                        res.write("data: [DONE]\n\n");
                        continue;
                    }
                    try {
                        const parsed = JSON.parse(payload);
                        // Normalize the chunk to OpenAI format
                        const normalizedChunk = {
                            id: requestId,
                            object: "chat.completion.chunk",
                            created: Math.floor(Date.now() / 1000),
                            model: parsed.model || model,
                            choices: [],
                        };
                        // OpenAI/Groq/Cerebras format
                        if (parsed.choices?.[0]?.delta) {
                            normalizedChunk.choices = parsed.choices;
                        }
                        else if (parsed.choices?.[0]?.text) {
                            normalizedChunk.choices = [{
                                    index: 0,
                                    delta: { content: parsed.choices[0].text },
                                    finish_reason: null,
                                }];
                        }
                        // Anthropic streaming format
                        else if (parsed.type === "content_block_delta" && parsed.delta?.text) {
                            normalizedChunk.choices = [{
                                    index: 0,
                                    delta: { content: parsed.delta.text },
                                    finish_reason: null,
                                }];
                        }
                        else if (parsed.type === "message_stop") {
                            normalizedChunk.choices = [{ index: 0, delta: {}, finish_reason: "stop" }];
                        }
                        // Ollama streaming format
                        else if (parsed.message?.content) {
                            normalizedChunk.choices = [{
                                    index: 0,
                                    delta: { content: parsed.message.content },
                                    finish_reason: parsed.done ? "stop" : null,
                                }];
                        }
                        else {
                            // Unknown format — relay as-is with our ID
                            normalizedChunk.choices = [{
                                    index: 0,
                                    delta: { content: JSON.stringify(parsed) },
                                    finish_reason: null,
                                }];
                        }
                        res.write(`data: ${JSON.stringify(normalizedChunk)}\n\n`);
                    }
                    catch {
                        // Non-JSON data — relay as content
                        const fallbackChunk = {
                            id: requestId,
                            object: "chat.completion.chunk",
                            created: Math.floor(Date.now() / 1000),
                            model,
                            choices: [{ index: 0, delta: { content: payload }, finish_reason: null }],
                        };
                        res.write(`data: ${JSON.stringify(fallbackChunk)}\n\n`);
                    }
                }
            }
        }
        // Ensure [DONE] is sent
        res.write("data: [DONE]\n\n");
        res.end();
        return { ok: true, committed: true };
    }
    catch (err) {
        if (res.headersSent) {
            // The stream already started — report with the documented SSE error
            // event and terminate cleanly. NEVER emit a fake content chunk.
            const status = (0, router_1.isTimeoutError)(err) ? 504 : 502;
            writeSseError(res, requestId, mapping.model, err.message, status);
            return { ok: false, committed: true, error: err };
        }
        // Pre-commit failure — the caller may fall through to the next candidate.
        return { ok: false, committed: false, error: err };
    }
}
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
async function streamProviderResponse(res, mapping, messages, options, requestId, execOpts) {
    const health = execOpts?.health ?? providerHealth_1.globalHealthManager;
    const retry = execOpts?.retry ?? (0, providerRetry_1.getDefaultRetryHandler)();
    const deadline = execOpts?.deadlineMs ? Date.now() + execOpts.deadlineMs : undefined;
    const chain = buildFallbackChainFromSeed(mapping, health);
    let timeoutError = null;
    let lastError = null;
    for (const candidate of chain) {
        const key = providerHealthKey(candidate);
        const startedAt = Date.now();
        // Retry policy for the connection phase (pre-commit): only transient
        // failures are retried, bounded by the shared deadline.
        let attempt;
        try {
            await retry.executeWithRetry(candidate.providerId, async () => {
                attempt = await streamFromProvider(res, candidate, messages, options, requestId);
                if (!attempt.ok && !attempt.committed) {
                    throw attempt.error;
                }
                return true;
            }, { deadline });
        }
        catch (err) {
            // Pre-commit failure after retries (or permanent): record and try the
            // next candidate.
            health.recordFailure(key, String(err?.message || err));
            if ((0, router_1.isTimeoutError)(err) && !timeoutError)
                timeoutError = err;
            lastError = err;
            console.error(`[a3m-router] ${requestId} stream provider ${key} failed: ${err?.message || err}`);
            if (String(err?.message || '').includes('Client disconnected')) {
                throw err; // client is gone — do not start any further upstream spend
            }
            continue;
        }
        if (attempt && attempt.ok) {
            const latencyMs = Date.now() - startedAt;
            health.recordSuccess(key, latencyMs, 0);
            console.log(`[a3m-router] ${requestId} stream provider=${candidate.providerId}/${candidate.model} latency=${latencyMs}ms`);
            return candidate;
        }
        // attempt committed but reported not-ok: SSE error event already sent.
        if (attempt && attempt.committed) {
            health.recordFailure(key, String(attempt.error?.message || 'stream failed'));
            return null;
        }
    }
    // Every candidate failed before the SSE headers were sent — answer with a
    // normal structured JSON error response (same shape as non-streaming).
    if (lastError && String(lastError.message || '').includes('Client disconnected')) {
        throw lastError;
    }
    const status = timeoutError ? 504 : 502;
    const message = timeoutError
        ? timeoutError.message
        : (lastError?.message || `All providers failed for model "${mapping.model}".`);
    jsonResponse(res, status, { error: { message, type: "upstream_error", code: status } });
    return null;
}
/** Health-manager key for a concrete provider/model pair. */
function providerHealthKey(mapping) {
    return `${mapping.providerId}/${mapping.model}`;
}
/**
 * Eligibility for a chain candidate: credentialed (for API providers) and
 * not circuit-open in the health manager. Providers with no history are
 * eligible (optimistic — getHealth materializes their default state first,
 * since isAvailable reports false for completely unknown keys).
 */
function isCandidateEligible(mapping, health) {
    if (mapping.type === "api" && !mapping.apiKey)
        return false;
    if (mapping.type === "local" || mapping.type === "cli")
        return true;
    const key = providerHealthKey(mapping);
    health.getHealth(key);
    return health.isAvailable(key);
}
/** Append a candidate unless it duplicates an earlier key or is ineligible. */
function pushCandidate(chain, seen, mapping, health) {
    if (!mapping)
        return;
    const key = providerHealthKey(mapping);
    if (seen.has(key))
        return;
    seen.add(key);
    // Circuit-open providers are skipped, never retried into.
    if (!isCandidateEligible(mapping, health))
        return;
    chain.push(mapping);
}
/**
 * Deterministic sweep of the remaining credentialed API providers
 * (getAvailableProviders is priority-sorted), each with its INTENDED model:
 * the requested model when the provider serves it, otherwise the provider's
 * first configured model.
 */
function appendProviderSweep(chain, seen, requestedModel, health) {
    for (const [providerId, provider] of Object.entries((0, providerConfig_1.getAvailableProviders)())) {
        if (provider.type !== "api")
            continue;
        if (!provider.apiKey)
            continue;
        const models = provider.models || [];
        const intended = models.includes(requestedModel) ? requestedModel : models[0];
        if (!intended)
            continue;
        pushCandidate(chain, seen, {
            providerId,
            model: intended,
            baseUrl: provider.baseUrl || "",
            apiKey: provider.apiKey || null,
            costPerK: provider.costPerK || { input: 0, output: 0 },
            type: provider.type || "api",
        }, health);
    }
}
/**
 * Build the explicit fallback chain for a model request:
 *   1. the router's primary nomination,
 *   2. for "auto"/"jev-auto": the router's own fallback order,
 *   3. every other credentialed API provider (priority order, intended model).
 * Circuit-open providers are skipped; the result is deterministic.
 */
function buildFallbackChain(model, prompt, health = providerHealth_1.globalHealthManager) {
    const chain = [];
    const seen = new Set();
    // Router intent: primary first, then the router's own fallback order.
    pushCandidate(chain, seen, (0, modelMapper_1.resolveModel)(model, prompt), health);
    if (model === "auto" || model === "jev-auto") {
        try {
            const route = (0, advancedRouter_1.routeQuery)(prompt || "");
            for (const fallback of route.fallback_models || []) {
                pushCandidate(chain, seen, (0, modelMapper_1.resolveModel)(fallback, prompt), health);
            }
        }
        catch {
            // Router unavailable — the provider sweep below still applies.
        }
    }
    const requestedModel = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
    appendProviderSweep(chain, seen, requestedModel, health);
    return chain;
}
/**
 * Fallback chain for an already-resolved primary mapping (streaming path).
 */
function buildFallbackChainFromSeed(primary, health = providerHealth_1.globalHealthManager) {
    const chain = [];
    const seen = new Set();
    pushCandidate(chain, seen, primary, health);
    appendProviderSweep(chain, seen, primary.model, health);
    return chain;
}
/**
 * Try the primary mapping, then fall back through an explicit health-aware
 * chain. Every attempt goes through the retry handler (transient failures
 * only), and every outcome is recorded in the health manager against the
 * provider/model pair that actually served the attempt.
 */
async function callWithFallback(model, messages, options, prompt, execOpts) {
    const health = execOpts?.health ?? providerHealth_1.globalHealthManager;
    const retry = execOpts?.retry ?? (0, providerRetry_1.getDefaultRetryHandler)();
    const deadline = execOpts?.deadlineMs ? Date.now() + execOpts.deadlineMs : undefined;
    const chain = buildFallbackChain(model, prompt, health);
    if (chain.length === 0) {
        throw new Error(`No provider available for model "${model}". Check your API keys and provider configuration.`);
    }
    const primaryKey = providerHealthKey(chain[0]);
    // Empty 200s (dead key returning blank content) count as failures so the
    // caller falls through to a working provider.
    let lastEmpty = null;
    // Upstream timeouts are surfaced verbatim (504-style) instead of being
    // masked by the generic "all providers failed" message.
    let timeoutError = null;
    let lastError = null;
    for (const mapping of chain) {
        const key = providerHealthKey(mapping);
        const startedAt = Date.now();
        try {
            const result = await retry.executeWithRetry(mapping.providerId, () => callProvider(mapping, messages, options), { deadline });
            const latencyMs = Date.now() - startedAt;
            if (isUsableResult(result)) {
                health.recordSuccess(key, latencyMs, result.usage.total_tokens);
                const isFallback = key !== primaryKey;
                console.log(`[a3m-proxy] provider=${mapping.providerId}/${mapping.model} latency=${latencyMs}ms` +
                    (isFallback ? " (fallback)" : ""));
                return { result, mapping };
            }
            health.recordFailure(key, "empty_response");
            lastEmpty = { result, mapping };
            console.error(`[a3m-proxy] provider ${key} returned empty content — trying next candidate`);
        }
        catch (attemptError) {
            // Permanent failures (auth, invalid request, quota) arrive here
            // un-retried; transient failures arrive only after the retry policy
            // gave up. Either way: record, log, move to the next candidate.
            health.recordFailure(key, String(attemptError?.message || attemptError));
            if ((0, router_1.isTimeoutError)(attemptError) && !timeoutError)
                timeoutError = attemptError;
            lastError = attemptError;
            console.error(`[a3m-proxy] provider ${key} failed: ${attemptError?.message || attemptError}`);
            if (String(attemptError?.message || "").includes("Client disconnected")) {
                // Client is gone — do not start any further upstream spend.
                throw attemptError;
            }
        }
    }
    // Every provider answered but returned empty — return the best (last) empty
    // result rather than a hard error, so callers degrade gracefully.
    if (lastEmpty)
        return lastEmpty;
    // A provider timeout is more actionable than the generic message.
    if (timeoutError)
        throw timeoutError;
    throw lastError ?? new Error(`All providers failed for model "${model}". Check your API keys.`);
}
// ============================================================
// SERVER CREATION
// ============================================================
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
function createProxyServer(port) {
    const cfg = (0, config_1.loadConfig)();
    // Fail fast and loudly BEFORE binding anything.
    (0, config_1.assertSecureStartup)(cfg);
    const listenPort = port ?? cfg.port;
    const listenHost = cfg.host;
    // ── Register all routes ────────────────────────────────────────────────
    // Routes are matched in registration order.
    // Adding a new endpoint = add 1 import + 1 registerRoute() call.
    (0, router_2.registerRoute)('POST', /^\/v1\/chat\/completions$/, chatHandler_1.handleChatCompletions, 'POST /v1/chat/completions');
    (0, router_2.registerRoute)('POST', /^\/v1\/completions$/, completionsHandler_1.handleCompletions, 'POST /v1/completions');
    (0, router_2.registerRoute)('POST', /^\/v1\/embeddings$/, embeddingsHandler_1.handleEmbeddings, 'POST /v1/embeddings');
    (0, router_2.registerRoute)('GET', /^\/v1\/models$/, modelsHandler_1.handleModels, 'GET /v1/models');
    (0, router_2.registerRoute)('GET', /^\/health$/, healthHandler_1.handleHealth, 'GET /health');
    (0, router_2.registerRoute)('GET', /^\/metrics$/, metricsHandler_1.handleMetrics, 'GET /metrics');
    // ── Create request handler ─────────────────────────────────────────────
    const requestHandler = (0, router_2.createRequestHandler)();
    const server = http.createServer(async (req, res) => {
        try {
            await requestHandler(req, res);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`[a3m-router] Unhandled error: ${message}`);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message, type: 'server_error' } }));
            }
        }
    });
    server.listen(listenPort, listenHost, () => {
        console.log('');
        console.log('  A3M Router Proxy Server');
        console.log('  ─────────────────────────────────────────');
        console.log(`  Listening:  http://${listenHost}:${listenPort}`);
        console.log(`  Auth:       ${cfg.apiKey ? 'A3M_API_KEY required on protected routes' : 'none (loopback development mode)'}`);
        console.log('  Endpoints:');
        console.log('    POST /v1/chat/completions  (OpenAI chat)');
        console.log('    POST /v1/completions       (OpenAI completions)');
        console.log('    POST /v1/embeddings       (OpenAI embeddings)');
        console.log('    GET  /v1/models            (List models)');
        console.log('    GET  /health              (Health check)');
        console.log('    GET  /metrics             (Prometheus metrics)');
        console.log('');
        console.log('  Example:');
        console.log("    curl http://localhost:" + listenPort + "/v1/chat/completions \\'");
        console.log('      -H "Content-Type: application/json" \'');
        console.log("      -d '{\"model\":\"auto\",\"messages\":[{\"role\":\"user\",\"content\":\"Hello\"}]}'");
        console.log('');
    });
    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`[a3m-router] Port ${listenPort} is already in use. Use --port or PORT env var.`);
            process.exit(1);
        }
        else {
            console.error(`[a3m-router] Server error: ${err.message}`);
        }
    });
    // Graceful shutdown
    const shutdown = () => {
        console.log('\n[a3m-router] Shutting down...');
        server.close(() => {
            console.log('[a3m-router] Server closed.');
            process.exit(0);
        });
        setTimeout(() => {
            console.error('[a3m-router] Forced shutdown after timeout.');
            process.exit(1);
        }, 5000);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    // Remove the process-level listeners when this server closes, so creating
    // multiple servers (e.g. in tests) does not leak listeners / trip the
    // MaxListenersExceededWarning.
    server.once('close', () => {
        process.removeListener('SIGINT', shutdown);
        process.removeListener('SIGTERM', shutdown);
    });
    return server;
}
// ============================================================
// EXPORTS
// ============================================================
// Re-export shared state and types for backward compatibility
var state_1 = require("./state");
Object.defineProperty(exports, "costTracker", { enumerable: true, get: function () { return state_1.costTracker; } });
Object.defineProperty(exports, "requestLogs", { enumerable: true, get: function () { return state_1.requestLogs; } });
// Security surface: shared limited body reader (handlers should adopt it in
// place of their local unlimited readBody), payload validation, config, and
// auth helpers.
var router_3 = require("./router");
Object.defineProperty(exports, "readBodyLimited", { enumerable: true, get: function () { return router_3.readBodyLimited; } });
Object.defineProperty(exports, "HttpBodyError", { enumerable: true, get: function () { return router_3.HttpBodyError; } });
Object.defineProperty(exports, "fetchWithGuards", { enumerable: true, get: function () { return router_3.fetchWithGuards; } });
Object.defineProperty(exports, "isTimeoutError", { enumerable: true, get: function () { return router_3.isTimeoutError; } });
var validation_1 = require("./validation");
Object.defineProperty(exports, "validateChatRequest", { enumerable: true, get: function () { return validation_1.validateChatRequest; } });
Object.defineProperty(exports, "validateCompletionRequest", { enumerable: true, get: function () { return validation_1.validateCompletionRequest; } });
var config_2 = require("./config");
Object.defineProperty(exports, "loadConfig", { enumerable: true, get: function () { return config_2.loadConfig; } });
Object.defineProperty(exports, "assertSecureStartup", { enumerable: true, get: function () { return config_2.assertSecureStartup; } });
Object.defineProperty(exports, "isLoopbackHost", { enumerable: true, get: function () { return config_2.isLoopbackHost; } });
var auth_1 = require("./auth");
Object.defineProperty(exports, "authorizeRequest", { enumerable: true, get: function () { return auth_1.authorizeRequest; } });
Object.defineProperty(exports, "extractApiKey", { enumerable: true, get: function () { return auth_1.extractApiKey; } });
Object.defineProperty(exports, "constantTimeEqual", { enumerable: true, get: function () { return auth_1.constantTimeEqual; } });
exports.default = createProxyServer;
//# sourceMappingURL=proxyServer.js.map