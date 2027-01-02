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
import { resolveModel, ModelMapping } from './modelMapper';
import { loadConfig, assertSecureStartup } from './config';
import { fetchWithGuards, isTimeoutError, isClientDisconnectError } from './router';
import { getAvailableProviders } from '../providers/providerConfig';
import { registerRoute, createRequestHandler } from './router';
import { globalHealthManager, ProviderHealthManager } from '../routing/providerHealth';
import { getDefaultRetryHandler, ProviderHttpError, ProviderRetryHandler } from '../routing/providerRetry';
import { routeQuery } from '../routing/advancedRouter';
import { UNKNOWN_MODEL_VERSION, candidateIdentity } from '../identity/candidateIdentity';
import { getGatewayMemory, type AttemptInput } from '../learning/durableMemory';
import type {RequestRecord, AttemptEconomics } from '../learning/episodeStore';
import { calculateCost, findRatesForModel } from '../utils/costCalc';
import type { TransportOutcome } from '../learning/eventLedger';
import { extractRequestedToolNames, verifyGatewayResponse, MAX_GATEWAY_VERIFICATION_CHARS, unverifiedGatewayVerification } from '../evaluation/gatewayVerifiers';
import { handleChatCompletions } from './handlers/chatHandler';
import { handleCompletions } from './handlers/completionsHandler';
import { handleModels } from './handlers/modelsHandler';
import { handleHealth } from './handlers/healthHandler';
import { handleMetrics } from './handlers/metricsHandler';
import { handleEmbeddings } from './handlers/embeddingsHandler';

// ============================================================
// TYPES
// ============================================================

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
}



// ============================================================
// HELPERS
// ============================================================

/**
 * Validate that a URL is safe to fetch (http/https only).
 * Prevents SSRF via file://, javascript:, data:, etc.
 */
function isValidUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

/**
 * Fetch an upstream provider with a timeout and client-disconnect
 * cancellation — implementation lives in router.ts (fetchWithGuards) so
 * handlers can share it without an import cycle.
 */

function jsonResponse(res: http.ServerResponse, statusCode: number, body: any): void {
  const payload = JSON.stringify(body);
  // CORS headers are added by the router's CORS policy (src/server/router.ts);
  // handlers never hardcode Access-Control-Allow-Origin.
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(payload);
}

// ============================================================
// PROVIDER CALL
// ============================================================

interface ProviderCallResult {
  content: string;
  model: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** Tokens served from the provider's prompt cache, when reported. */
    cache_read_tokens?: number | null;
    /** Tokens written into the provider's prompt cache, when reported. */
    cache_write_tokens?: number | null;
    /** Hidden reasoning tokens, priced as output tokens by most providers. */
    reasoning_tokens?: number | null;
  };
  finish_reason: string;
  /** OpenAI-style function/tool calls, forwarded verbatim when the model emits them. */
  tool_calls?: any[];
}

/**
 * Extract token usage from a provider payload, across provider shapes.
 *
 * Cache and reasoning tokens are reported inconsistently: OpenAI reports
 * cached prompt tokens in `prompt_tokens_details.cached_tokens`, Anthropic
 * reports `cache_read_input_tokens` / `cache_creation_input_tokens`, Gemini
 * reports `cachedContentTokenCount`, and DeepSeek reports
 * `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`.
 *
 * Anything a provider does not report is left undefined, never zero: a
 * missing cache-read count must not be recorded as "no cache hit".
 */
export function extractProviderUsage(raw: any): {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  reasoning_tokens?: number | null;
} {
  const usage = raw?.usage ?? raw?.usageMetadata ?? raw ?? {};
  const num = (v: any): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;

  const promptTokens =
    num(usage.prompt_tokens) ??
    num(usage.input_tokens) ??
    num(usage.promptTokenCount) ??
    num(usage.prompt_eval_count) ??
    0;
  const completionTokens =
    num(usage.completion_tokens) ??
    num(usage.output_tokens) ??
    num(usage.candidatesTokenCount) ??
    num(usage.eval_count) ??
    0;

  const cacheRead =
    num(usage.prompt_tokens_details?.cached_tokens) ??
    num(usage.cache_read_input_tokens) ??
    num(usage.cachedContentTokenCount) ??
    num(usage.prompt_cache_hit_tokens);

  const cacheWrite =
    num(usage.cache_creation_input_tokens) ??
    num(usage.prompt_cache_miss_tokens);

  const reasoning =
    num(usage.completion_tokens_details?.reasoning_tokens) ??
    num(usage.thoughtsTokenCount);

  const total =
    num(usage.total_tokens) ?? promptTokens + completionTokens;

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: total,
    ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoning_tokens: reasoning } : {}),
  };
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

/** An empty 200 (dead key returning blank content) is NOT a usable answer. */
function isUsableResult(r: ProviderCallResult | null | undefined): boolean {
  if (!r) return false;
  if (r.tool_calls && r.tool_calls.length > 0) return true;
  return !!(r.content && r.content.trim().length > 0);
}

/**
 * Call the actual LLM provider with the given messages.
 * Handles OpenAI-compatible APIs, Anthropic, Google, and local providers.
 */
export async function callProvider(
  mapping: ModelMapping,
  messages: ChatMessage[],
  options: ProviderCallOptions
): Promise<ProviderCallResult> {
  const { providerId, type } = mapping;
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
async function providerHttpErrorFromResponse(resp: Response): Promise<Error> {
  const headers: Record<string, string> = {};
  resp.headers?.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  let bodySnippet = '';
  try {
    bodySnippet = (await resp.text()).substring(0, 200);
  } catch {
    // body unreadable — the status line is still enough
  }
  return new ProviderHttpError(resp.status, `Upstream ${resp.status}: ${bodySnippet}`, headers);
}

/**
 * Standard OpenAI-compatible API call.
 */
async function callOpenAICompatibleProvider(
  mapping: ModelMapping,
  messages: ChatMessage[],
  options: ProviderCallOptions
): Promise<ProviderCallResult> {
  const { model, baseUrl, apiKey } = mapping;

  if (!isValidUrl(baseUrl)) {
    throw new Error('Invalid provider baseUrl: ' + baseUrl);
  }

  const body: any = {
    model,
    messages,
    max_tokens: options.max_tokens || 1024,
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.stop) body.stop = options.stop;
  if (options.tools) body.tools = options.tools;
  if (options.tool_choice !== undefined) body.tool_choice = options.tool_choice;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  const resp = await fetchWithGuards(baseUrl, {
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

  const data = await resp.json() as any;

  if (data.error) {
    throw new Error(data.error.message || JSON.stringify(data.error));
  }

  return {
    content: data.choices?.[0]?.message?.content || "",
    tool_calls: data.choices?.[0]?.message?.tool_calls || undefined,
    model: data.model || model,
    usage: extractProviderUsage(data),
    finish_reason: data.choices?.[0]?.finish_reason || "stop",
  };
}

/**
 * Anthropic Messages API call.
 */
async function callAnthropicProvider(
  mapping: ModelMapping,
  messages: ChatMessage[],
  options: ProviderCallOptions
): Promise<ProviderCallResult> {
  const { model, baseUrl, apiKey } = mapping;

  // Convert OpenAI format to Anthropic format
  let systemPrompt = "";
  const anthropicMessages: any[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      systemPrompt += (systemPrompt ? "\n" : "") + msg.content;
    } else {
      anthropicMessages.push({ role: msg.role, content: msg.content });
    }
  }

  const body: any = {
    model,
    messages: anthropicMessages,
    max_tokens: options.max_tokens || 1024,
  };
  if (systemPrompt) body.system = systemPrompt;
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.stop) body.stop_sequences = Array.isArray(options.stop) ? options.stop : [options.stop];

  const resp = await fetchWithGuards(baseUrl, {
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

  const data = await resp.json() as any;

  if (data.error) {
    throw new Error(data.error.message || JSON.stringify(data.error));
  }

  const content = data.content?.[0]?.text || "";
  return {
    content,
    model: data.model || model,
    usage: extractProviderUsage(data),
    finish_reason: data.stop_reason || "stop",
  };
}

/**
 * Google Gemini API call.
 */
async function callGoogleProvider(
  mapping: ModelMapping,
  messages: ChatMessage[],
  options: ProviderCallOptions
): Promise<ProviderCallResult> {
  const { model, apiKey } = mapping;
  // Send the API key in the `x-goog-api-key` header instead of the query
  // string, so it cannot leak through URLs, proxies or error messages.
  const baseUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  // Convert OpenAI format to Gemini format
  const contents: any[] = [];
  let systemInstruction: any = null;

  for (const msg of messages) {
    if (msg.role === "system") {
      systemInstruction = { parts: [{ text: msg.content }] };
    } else {
      contents.push({
        role: msg.role === "assistant" ? "model" : "user",
        parts: [{ text: msg.content }],
      });
    }
  }

  const body: any = {
    contents,
    generationConfig: {
      maxOutputTokens: options.max_tokens || 1024,
    },
  };
  if (systemInstruction) body.systemInstruction = systemInstruction;
  if (options.temperature !== undefined) body.generationConfig.temperature = options.temperature;
  if (options.stop) body.generationConfig.stopSequences = Array.isArray(options.stop) ? options.stop : [options.stop];

  // Translate OpenAI-style tools → Gemini functionDeclarations, and map any
  // tool_choice="required" to Gemini's function-calling mode.
  if (options.tools && options.tools.length > 0) {
    body.tools = [{
      functionDeclarations: options.tools.map((t: any) => ({
        name: t.function?.name || t.name,
        description: t.function?.description || t.description || "",
        parameters: t.function?.parameters || t.parameters || { type: "OBJECT", properties: {} },
      })),
    }];
  }
  if (options.tool_choice === "required" || options.tool_choice === "any") {
    body.toolConfig = { functionCallingConfig: { mode: "ANY" } };
  }

  const resp = await fetchWithGuards(baseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey || "" },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    throw await providerHttpErrorFromResponse(resp);
  }

  const data = await resp.json() as any;

  if (data.error) {
    throw new Error(data.error.message || JSON.stringify(data.error));
  }

  const parts = data.candidates?.[0]?.content?.parts || [];
  const content = parts.find((p: any) => typeof p.text === "string")?.text || "";

  // Map Gemini functionCall parts back to OpenAI-style tool_calls.
  const fcParts = parts.filter((p: any) => p.functionCall);
  let toolCalls: any[] | undefined;
  if (fcParts.length > 0) {
    toolCalls = fcParts.map((p: any, i: number) => ({
      id: `call_${requestIdSuffix()}_${i}`,
      type: "function",
      function: {
        name: p.functionCall.name,
        arguments: JSON.stringify(p.functionCall.args ?? {}),
      },
    }));
  }

  return {
    content,
    tool_calls: toolCalls,
    model,
    usage: extractProviderUsage(data),
    finish_reason: toolCalls ? "tool_calls" : (data.candidates?.[0]?.finishReason || "stop"),
  };
}

/** Short unique-ish suffix for synthesized tool_call ids. */
function requestIdSuffix(): string {
  return Math.random().toString(36).substring(2, 10);
}

/**
 * Local provider call (Ollama, vLLM, LM Studio).
 */
async function callLocalProvider(
  mapping: ModelMapping,
  messages: ChatMessage[],
  maxTokens: number,
  options: ProviderCallOptions
): Promise<ProviderCallResult> {
  const { model, baseUrl, providerId } = mapping;

  // Ollama uses /api/chat
  if (providerId === "ollama") {
    const ollamaUrl = (baseUrl || "http://127.0.0.1:11439/api/chat").replace("/api/generate", "/api/chat");
    if (!isValidUrl(ollamaUrl) && !ollamaUrl.startsWith("http://127.0.0.1") && !ollamaUrl.startsWith("http://localhost")) {
      throw new Error('Invalid Ollama URL: ' + ollamaUrl);
    }
    const ollamaBody: any = { model, messages, stream: false, options: { num_predict: maxTokens } };
    if (options.tools) ollamaBody.tools = options.tools;
    const resp = await fetchWithGuards(ollamaUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ollamaBody),
    });
    if (!resp.ok) {
      throw await providerHttpErrorFromResponse(resp);
    }
    const data = await resp.json() as any;
    return {
      content: data.message?.content || "",
      tool_calls: data.message?.tool_calls || undefined,
      model,
      usage: extractProviderUsage(data),
      finish_reason: "stop",
    };
  }

  // vLLM and LM Studio use OpenAI-compatible API
  const localBody: any = { model, messages, max_tokens: maxTokens };
  if (options.tools) localBody.tools = options.tools;
  const resp = await fetchWithGuards(baseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(localBody),
  });
  if (!resp.ok) {
    throw await providerHttpErrorFromResponse(resp);
  }
  const data = await resp.json() as any;

  if (data.error) {
    throw new Error(data.error.message || JSON.stringify(data.error));
  }

  return {
    content: data.choices?.[0]?.message?.content || "",
    model: data.model || model,
    usage: extractProviderUsage(data),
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
export function sseErrorPayload(
  requestId: string,
  model: string,
  message: string,
  code: number = 502
): Record<string, unknown> {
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
export function writeSseError(
  res: http.ServerResponse,
  requestId: string,
  model: string,
  message: string,
  code: number = 502
): void {
  res.write(`data: ${JSON.stringify(sseErrorPayload(requestId, model, message, code))}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

/** Result of one provider streaming attempt. */
interface StreamAttemptResult {
  ok: boolean;
  /** True once the SSE headers were sent — no other provider may be tried. */
  committed: boolean;
  error?: any;
  /** Assembled streamed content, used ONLY for deterministic verification (never persisted). */
  content?: string;
  /** Terminal finish reason observed in the stream, if any. */
  finishReason?: string;
  /** Assembled tool calls, used ONLY for deterministic verification. */
  toolCalls?: any[];
  /**
   * True when the assembled stream exceeded the verification buffer limit.
   * The response was still delivered; verification is explicitly unverified.
   */
  verificationOverflow?: boolean;
  /**
   * Token usage observed in the stream, when the provider reported it.
   *
   * Streaming providers report usage in a final chunk (OpenAI), in
   * `message_start` / `message_delta` (Anthropic), or in `usageMetadata`
   * (Gemini). Without this, a streamed request recorded no token economics
   * at all, even though streamed requests dominate agent workflows.
   */
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cache_read_tokens?: number | null;
    cache_write_tokens?: number | null;
    reasoning_tokens?: number | null;
  };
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
async function streamFromProvider(
  res: http.ServerResponse,
  mapping: ModelMapping,
  messages: ChatMessage[],
  options: ProviderCallOptions,
  requestId: string,
  maxVerificationChars: number = MAX_GATEWAY_VERIFICATION_CHARS
): Promise<StreamAttemptResult> {
  const { model, baseUrl, apiKey, providerId } = mapping;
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
      return {
        ok: true,
        committed: true,
        content: result.content,
        finishReason: "stop",
        toolCalls: result.tool_calls,
      };
    }

    // Build request body
    const body: any = { model, messages, max_tokens: maxTokens, stream: true };
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.stop) body.stop = options.stop;

    const headers: Record<string, string> = { "Content-Type": "application/json" };

    // Provider-specific header setup
    if (providerId === "anthropic") {
      headers["x-api-key"] = apiKey || "";
      headers["anthropic-version"] = "2023-06-01";
    } else if (apiKey) {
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

    const resp = await fetchWithGuards(streamUrl, {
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
      let assembled = text;
      let assembledToolCalls: any[] | undefined;
      try {
        const data = JSON.parse(text);
        assembled = providerId === "anthropic"
          ? (data.content?.map((c: any) => c.text).join("") || "")
          : (data.choices?.[0]?.message?.content || text);
        assembledToolCalls = data.choices?.[0]?.message?.tool_calls;
        if (providerId === "anthropic" && Array.isArray(data.content)) {
          const toolUses = data.content
            .filter((c: any) => c?.type === "tool_use")
            .map((c: any) => ({
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
            }));
          if (toolUses.length > 0) assembledToolCalls = toolUses;
        }
        const chunk = {
          id: requestId,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: { content: assembled }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      } catch {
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
      return {
        ok: true,
        committed: true,
        content: assembled,
        finishReason: "stop",
        toolCalls: assembledToolCalls,
      };
    }

    // Stream the response through
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    // Assembled ONLY for deterministic verification; never stored or logged.
    let assembledContent = "";
    let assembledChars = 0;
    let verificationOverflow = false;
    let finishReason: string | undefined;
    const toolCallParts = new Map<number, { id?: string; type?: string; name: string; arguments: string }>();
    /** Token usage accumulated across the stream's usage-bearing chunks. */
    let streamUsage: StreamAttemptResult['usage'] | undefined;

    /** Append to a verification buffer only while under the cap. */
    const appendBounded = (current: string, piece: string): string => {
      if (!piece) return current;
      const remaining = maxVerificationChars - assembledChars;
      if (remaining <= 0) {
        verificationOverflow = true;
        return current;
      }
      const slice = piece.length > remaining ? piece.slice(0, remaining) : piece;
      assembledChars += slice.length;
      if (slice.length < piece.length) verificationOverflow = true;
      return current + slice;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // Process SSE lines from the upstream provider
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();

        // Skip empty lines and comments
        if (!trimmed || trimmed.startsWith(":")) continue;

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

            // Accumulate token usage wherever the provider reports it.
            const usagePayload =
              parsed.usage ?? parsed.message?.usage ?? parsed.usageMetadata;
            if (usagePayload) {
              streamUsage = mergeStreamUsage(streamUsage, extractProviderUsage(usagePayload));
            }

            // Normalize the chunk to OpenAI format
            const normalizedChunk: any = {
              id: requestId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: parsed.model || model,
              choices: [],
            };

            // OpenAI/Groq/Cerebras format
            if (parsed.choices?.[0]?.delta) {
              normalizedChunk.choices = parsed.choices;
            } else if (parsed.choices?.[0]?.text) {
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
            } else if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
              const idx = typeof parsed.index === "number" ? parsed.index : 0;
              const cur = toolCallParts.get(idx) ?? { name: "", arguments: "" };
              cur.id = parsed.content_block.id;
              cur.type = "function";
              cur.name = parsed.content_block.name || "";
              toolCallParts.set(idx, cur);
            } else if (parsed.type === "content_block_delta" && parsed.delta?.type === "input_json_delta") {
              const idx = typeof parsed.index === "number" ? parsed.index : 0;
              const cur = toolCallParts.get(idx) ?? { name: "", arguments: "" };
              cur.arguments += parsed.delta.partial_json || "";
              toolCallParts.set(idx, cur);
            } else if (parsed.type === "message_stop") {
              normalizedChunk.choices = [{ index: 0, delta: {}, finish_reason: "stop" }];
            }
            // Ollama streaming format
            else if (parsed.message?.content) {
              normalizedChunk.choices = [{
                index: 0,
                delta: { content: parsed.message.content },
                finish_reason: parsed.done ? "stop" : null,
              }];
            } else {
              // Unknown format — relay as-is with our ID
              normalizedChunk.choices = [{
                index: 0,
                delta: { content: JSON.stringify(parsed) },
                finish_reason: null,
              }];
            }

            // Accumulate assembled content / tool calls / finish reason for
            // deterministic verification only (never persisted or logged).
            // The buffer is bounded: exceeding the limit never interrupts the
            // stream and results in an explicit unverified outcome.
            for (const ch of normalizedChunk.choices || []) {
              if (typeof ch?.delta?.content === "string") {
                assembledContent = appendBounded(assembledContent, ch.delta.content);
              }
              if (ch?.finish_reason) finishReason = ch.finish_reason;
            }
            const deltaToolCalls = parsed.choices?.[0]?.delta?.tool_calls;
            if (Array.isArray(deltaToolCalls)) {
              for (const tc of deltaToolCalls) {
                const idx = typeof tc.index === "number" ? tc.index : 0;
                const cur = toolCallParts.get(idx) ?? { name: "", arguments: "" };
                if (tc.id) cur.id = tc.id;
                if (tc.type) cur.type = tc.type;
                if (typeof tc.function?.name === "string") {
                  cur.name = appendBounded(cur.name, tc.function.name);
                }
                if (typeof tc.function?.arguments === "string") {
                  cur.arguments = appendBounded(cur.arguments, tc.function.arguments);
                }
                toolCallParts.set(idx, cur);
              }
            }

            res.write(`data: ${JSON.stringify(normalizedChunk)}\n\n`);
          } catch {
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
    const assembledToolCalls =
      toolCallParts.size > 0
        ? [...toolCallParts.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, tc]) => ({
              id: tc.id,
              type: tc.type ?? "function",
              function: { name: tc.name, arguments: tc.arguments },
            }))
        : undefined;
    return {
      ok: true,
      committed: true,
      content: assembledContent,
      finishReason,
      toolCalls: assembledToolCalls,
      verificationOverflow,
      ...(streamUsage ? { usage: streamUsage } : {}),
    };
  } catch (err: any) {
    if (res.headersSent) {
      // The stream already started — report with the documented SSE error
      // event and terminate cleanly. NEVER emit a fake content chunk.
      const status = isTimeoutError(err) ? 504 : 502;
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
export async function streamProviderResponse(
  res: http.ServerResponse,
  mapping: ModelMapping,
  messages: ChatMessage[],
  options: ProviderCallOptions,
  requestId: string,
  execOpts?: FallbackExecOptions
): Promise<ModelMapping | null> {
  const health = execOpts?.health ?? globalHealthManager;
  const retry = execOpts?.retry ?? getDefaultRetryHandler();
  const deadline = execOpts?.deadlineMs ? Date.now() + execOpts.deadlineMs : undefined;

  const chain = buildFallbackChainFromSeed(mapping, health);
  let timeoutError: Error | null = null;
  let lastError: any = null;

  // Durable memory (Phase 2): record the logical request + each stream attempt.
  // Recording is optional and never affects selection.
  const memory = getGatewayMemory();
  let memoryRequest: RequestRecord | null = null;
  if (memory) {
    const selectedId = canonicalCandidateIdOf(mapping);
    const candidateIds = chain.map(canonicalCandidateIdOf);
    if (!candidateIds.includes(selectedId)) candidateIds.unshift(selectedId);
    memoryRequest = memory.recordRequest({
      requestId,
      prompt: messages.map((m) => m.content).join(' '),
      candidateSet: candidateIds,
      selectedCandidate: selectedId,
      endpoint: execOpts?.endpoint ?? '/v1/chat/completions',
      streaming: true,
      requestedModel: mapping.model,
      decisionProvenance: { policy: 'legacy', candidates: chain.length, streaming: true },
    });
  }
  const memorySignature = memoryRequest?.taskSignature;
  let memoryAttemptIndex = 0;
  let previousAttemptId: string | undefined;

  for (const candidate of chain) {
    const key = providerHealthKey(candidate);
    const startedAt = Date.now();

    memoryAttemptIndex++;
    const memoryAttemptId = memory ? `${requestId}:a${memoryAttemptIndex}` : undefined;
    const memoryAttemptBase: AttemptInput | null =
      memory && memorySignature && memoryAttemptId
        ? {
            requestId,
            attemptId: memoryAttemptId,
            attemptIndex: memoryAttemptIndex,
            candidateId: canonicalCandidateIdOf(candidate),
            provider: candidate.providerId,
            model: candidate.model,
            modelVersion: candidate.modelVersion?.trim() || UNKNOWN_MODEL_VERSION,
            modelVersionSource: candidate.modelVersionSource,
            parentAttemptId: previousAttemptId,
            fallbackUsed: memoryAttemptIndex > 1,
            taskNiche: memorySignature.taskNiche,
            featureSchemaVersion: memorySignature.featureSchemaVersion,
            executionMode: 'stream',
            startedAt: new Date(startedAt).toISOString(),
          }
        : null;
    if (memory && memoryAttemptBase) {
      memory.recordAttemptStart(memoryAttemptBase);
      if (memoryAttemptIndex > 1) {
        memory.recordFallback(
          requestId,
          memoryAttemptBase.attemptId,
          memoryAttemptBase.candidateId,
          memoryAttemptIndex,
          previousAttemptId
        );
      }
    }

    // Retry policy for the connection phase (pre-commit): only transient
    // failures are retried, bounded by the shared deadline.
    let attempt: StreamAttemptResult | undefined;
    let attemptRetries = 0;
    try {
      await retry.executeWithRetry(
        candidate.providerId,
        async () => {
          attempt = await streamFromProvider(
            res,
            candidate,
            messages,
            options,
            requestId,
            execOpts?.maxVerificationChars ?? MAX_GATEWAY_VERIFICATION_CHARS
          );
          if (!attempt.ok && !attempt.committed) {
            throw attempt.error;
          }
          return true;
        },
        {
          deadline,
          onRetry: () => {
            attemptRetries++;
          },
        }
      );
    } catch (err: any) {
      // Pre-commit failure after retries (or permanent): record and try the
      // next candidate.
      health.recordFailure(key, String(err?.message || err));
      if (memory && memoryAttemptBase) {
        const classified = classifyTransportError(err);
        memory.recordAttemptFinish({
          ...memoryAttemptBase,
          retryCount: attemptRetries,
          transportOutcome: classified.outcome,
          latencyMs: Date.now() - startedAt,
          failureClassification: classified.failureClassification,
          completedAt: new Date().toISOString(),
        });
      }
      previousAttemptId = memoryAttemptId;
      if (isTimeoutError(err) && !timeoutError) timeoutError = err;
      lastError = err;
      console.error(`[a3m-router] ${requestId} stream provider ${key} failed: ${err?.message || err}`);
      if (isClientDisconnectError(err)) {
        throw err; // client is gone — do not start any further upstream spend
      }
      continue;
    }

    if (attempt && attempt.ok) {
      const latencyMs = Date.now() - startedAt;
      health.recordSuccess(key, latencyMs, 0);
      if (memory && memoryAttemptBase) {
        // Deterministic verification over the ASSEMBLED streamed content
        // (JSON / tool-call schema / truncation); plain text stays unverified.
        // If the bounded verification buffer overflowed, the response is
        // delivered but explicitly recorded as unverified.
        const verification = attempt.verificationOverflow
          ? unverifiedGatewayVerification('size_limit')
          : verifyGatewayResponse({
              content: attempt.content ?? '',
              toolCalls: attempt.toolCalls,
              finishReason: attempt.finishReason,
              requestedToolNames: extractRequestedToolNames(options.tools),
            });
        memory.recordAttemptFinish({
          ...memoryAttemptBase,
          retryCount: attemptRetries,
          transportOutcome: 'success',
          responseUsability: 'usable',
          latencyMs,
          verification: verification ?? undefined,
          economics: attemptEconomicsFor({
            sessionId: execOpts?.sessionId ?? null,
            model: candidate.model,
            previousModel: null,
            usage: attempt.usage,
          }),
          completedAt: new Date().toISOString(),
        });
        memory.recordStreamTerminal({
          requestId,
          attemptId: memoryAttemptBase.attemptId,
          candidateIdentityId: memoryAttemptBase.candidateId,
          type: 'stream_completed',
          taskNiche: memoryAttemptBase.taskNiche,
          featureSchemaVersion: memoryAttemptBase.featureSchemaVersion,
          latencyMs,
        });
      }
      console.log(`[a3m-router] ${requestId} stream provider=${candidate.providerId}/${candidate.model} latency=${latencyMs}ms`);
      return candidate;
    }

    // attempt committed but reported not-ok: SSE error event already sent.
    if (attempt && attempt.committed) {
      health.recordFailure(key, String(attempt.error?.message || 'stream failed'));
      if (memory && memoryAttemptBase) {
        const classified = classifyTransportError(attempt.error);
        memory.recordAttemptFinish({
          ...memoryAttemptBase,
          retryCount: attemptRetries,
          transportOutcome: classified.outcome,
          latencyMs: Date.now() - startedAt,
          failureClassification: classified.failureClassification,
          completedAt: new Date().toISOString(),
        });
        memory.recordStreamTerminal({
          requestId,
          attemptId: memoryAttemptBase.attemptId,
          candidateIdentityId: memoryAttemptBase.candidateId,
          type: 'stream_aborted',
          taskNiche: memoryAttemptBase.taskNiche,
          featureSchemaVersion: memoryAttemptBase.featureSchemaVersion,
          latencyMs: Date.now() - startedAt,
        });
      }
      return null;
    }
  }

  // Every candidate failed before the SSE headers were sent — answer with a
  // normal structured JSON error response (same shape as non-streaming).
  if (lastError && isClientDisconnectError(lastError)) {
    throw lastError;
  }
  const status = timeoutError ? 504 : 502;
  const message = timeoutError
    ? timeoutError.message
    : (lastError?.message || `All providers failed for model "${mapping.model}".`);
  jsonResponse(res, status, { error: { message, type: "upstream_error", code: status } });
  return null;
}

// ============================================================
// FALLBACK CHAIN (health-aware, deterministic)
// ============================================================
//
// Request lifecycle (P1-B):
//   route selection (modelMapper.resolveModel / advancedRouter.routeQuery)
//     -> fallback chain build (buildFallbackChain: router intent, then
//        remaining credentialed providers, filtered by circuit-breaker state)
//     -> per-provider retry (ProviderRetryHandler.executeWithRetry: only
//        transient failures retried, bounded backoff honouring Retry-After,
//        ONE overall deadline across the whole chain)
//     -> health update (ProviderHealthManager records success/failure for the
//        provider/model pair that ACTUALLY served the attempt)
//     -> fall through to the next candidate on permanent failure
//     -> response (actual provider observable in the response metadata,
//        the request log and the console log).
//
// Before this change the fallback loop ignored the router's fallback order,
// the health/circuit state and the retry handler entirely, and always used
// `provider.models[0]` for every fallback provider.

/** Dependency-injectable collaborators for callWithFallback / streaming. */
export interface FallbackExecOptions {
  /** Health manager to consult and update (default: globalHealthManager). */
  health?: ProviderHealthManager;
  /** Retry policy handler (default: getDefaultRetryHandler()). */
  retry?: ProviderRetryHandler;
  /** Overall deadline for the WHOLE chain, in ms from now. */
  deadlineMs?: number;
  /** Logical request id. When set (and durable memory is enabled) the request and every attempt are recorded. */
  requestId?: string;
  /** HTTP endpoint label for memory records (default '/v1/chat/completions'). */
  endpoint?: string;
  /**
   * The caller's session/conversation id, when supplied.
   *
   * Used only to group a session's attempts so that model switches and cache
   * effects are observable. It is an opaque identifier supplied by the
   * caller; the gateway never derives one from message content.
   */
  sessionId?: string | null;
  /** Cap on streamed characters assembled for verification (default 1,000,000). */
  maxVerificationChars?: number;
}

/** Canonical candidate identity for a gateway mapping (`provider/model@version`, `unknown` when not configured). */
function canonicalCandidateIdOf(mapping: ModelMapping): string {
  const version = mapping.modelVersion?.trim() || UNKNOWN_MODEL_VERSION;
  try {
    return candidateIdentity(mapping.providerId, mapping.model, version);
  } catch {
    return `${mapping.providerId}/${mapping.model}@${version}`;
  }
}

/** Classify a provider error into an explicit transport outcome + failure class. */
function classifyTransportError(err: unknown): { outcome: TransportOutcome; failureClassification: string } {
  if (isTimeoutError(err)) return { outcome: 'timeout', failureClassification: 'timeout' };
  if (isClientDisconnectError(err)) return { outcome: 'cancelled', failureClassification: 'client_disconnect' };
  const msg = String((err as Error)?.message ?? err).toLowerCase();
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('too many requests')) {
    return { outcome: 'rate_limited', failureClassification: 'rate_limited' };
  }
  if (
    msg.includes('401') ||
    msg.includes('403') ||
    msg.includes('unauthorized') ||
    msg.includes('forbidden') ||
    msg.includes('invalid api key') ||
    msg.includes('authentication')
  ) {
    return { outcome: 'provider_error', failureClassification: 'auth' };
  }
  if (msg.includes('quota') || msg.includes('credit') || msg.includes('billing')) {
    return { outcome: 'provider_error', failureClassification: 'quota' };
  }
  if (msg.includes('abort') || msg.includes('cancel')) {
    return { outcome: 'cancelled', failureClassification: 'cancelled' };
  }
  return { outcome: 'provider_error', failureClassification: 'provider_error' };
}

/** Estimated actual cost for an attempt, only when pricing is known (never guessed). */
function attemptCostUsd(
  mapping: ModelMapping,
  usage: { prompt_tokens?: number; completion_tokens?: number } | undefined
): number | undefined {
  if (!usage) return undefined;
  const rates = findRatesForModel(mapping.providerId, mapping.model);
  if (!rates) return undefined;
  const cost = calculateCost(
    { inputTokens: usage.prompt_tokens ?? 0, outputTokens: usage.completion_tokens ?? 0 },
    rates
  );
  return cost.known ? cost.total : undefined;
}

/**
 * Build the observed economics for one provider attempt.
 *
 * Every field is optional and defaults to null/undefined, never zero: an
 * unreported cache-read count must not be recorded as "no cache hit".
 *
 * `coldCacheRebuild` is true when the provider wrote to its prompt cache but
 * served nothing from it — the operational signature of a cold cache.
 */
function attemptEconomicsFor(input: {
  sessionId: string | null;
  model: string;
  previousModel: string | null;
  usage:
    | {
        prompt_tokens: number;
        completion_tokens: number;
        cache_read_tokens?: number | null;
        cache_write_tokens?: number | null;
        reasoning_tokens?: number | null;
      }
    | undefined;
}): AttemptEconomics {
  const usage = input.usage;
  const cacheRead = usage?.cache_read_tokens ?? null;
  const cacheWrite = usage?.cache_write_tokens ?? null;
  return {
    sessionId: input.sessionId,
    previousModel: input.previousModel,
    modelChangedInSession: input.previousModel !== null && input.previousModel !== input.model,
    promptTokens: usage ? usage.prompt_tokens : null,
    completionTokens: usage ? usage.completion_tokens : null,
    reasoningTokens: usage?.reasoning_tokens ?? null,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    cacheMissTokens: null,
    coldCacheRebuild:
      cacheWrite !== null && cacheWrite > 0 && (cacheRead === null || cacheRead === 0),
  };
}

/**
 * Merge a newly observed usage payload into the accumulated stream usage.
 *
 * Providers report usage across several chunks and different fields, so the
 * merge takes the last KNOWN value for each field. A field the provider never
 * reports stays undefined rather than becoming zero.
 */
export function mergeStreamUsage(
  current: StreamAttemptResult['usage'],
  next: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cache_read_tokens?: number | null;
    cache_write_tokens?: number | null;
    reasoning_tokens?: number | null;
  }
): NonNullable<StreamAttemptResult['usage']> {
  const pick = (
    a: number | null | undefined,
    b: number | null | undefined
  ): number | undefined => {
    if (typeof b === 'number' && Number.isFinite(b)) return b;
    if (typeof a === 'number' && Number.isFinite(a)) return a;
    return undefined;
  };
  const prompt = pick(current?.prompt_tokens, next.prompt_tokens) ?? 0;
  const completion = pick(current?.completion_tokens, next.completion_tokens) ?? 0;
  const cacheRead = pick(current?.cache_read_tokens, next.cache_read_tokens ?? undefined);
  const cacheWrite = pick(current?.cache_write_tokens, next.cache_write_tokens ?? undefined);
  const reasoning = pick(current?.reasoning_tokens, next.reasoning_tokens ?? undefined);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: pick(current?.total_tokens, next.total_tokens) ?? prompt + completion,
    ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoning_tokens: reasoning } : {}),
  };
}

/** Health-manager key for a concrete provider/model pair. */
function providerHealthKey(mapping: ModelMapping): string {
  return `${mapping.providerId}/${mapping.model}`;
}

/**
 * Eligibility for a chain candidate: credentialed (for API providers) and
 * not circuit-open in the health manager. Providers with no history are
 * eligible (optimistic — getHealth materializes their default state first,
 * since isAvailable reports false for completely unknown keys).
 */
function isCandidateEligible(mapping: ModelMapping, health: ProviderHealthManager): boolean {
  if (mapping.type === "api" && !mapping.apiKey) return false;
  if (mapping.type === "local" || mapping.type === "cli") return true;
  const key = providerHealthKey(mapping);
  health.getHealth(key);
  return health.isAvailable(key);
}

/** Append a candidate unless it duplicates an earlier key or is ineligible. */
function pushCandidate(
  chain: ModelMapping[],
  seen: Set<string>,
  mapping: ModelMapping | null | undefined,
  health: ProviderHealthManager
): void {
  if (!mapping) return;
  const key = providerHealthKey(mapping);
  if (seen.has(key)) return;
  seen.add(key);
  // Circuit-open providers are skipped, never retried into.
  if (!isCandidateEligible(mapping, health)) return;
  chain.push(mapping);
}

/**
 * Deterministic sweep of the remaining credentialed API providers
 * (getAvailableProviders is priority-sorted), each with its INTENDED model:
 * the requested model when the provider serves it, otherwise the provider's
 * first configured model.
 */
function appendProviderSweep(
  chain: ModelMapping[],
  seen: Set<string>,
  requestedModel: string,
  health: ProviderHealthManager
): void {
  for (const [providerId, provider] of Object.entries(getAvailableProviders())) {
    if (provider.type !== "api") continue;
    if (!provider.apiKey) continue;
    const models = provider.models || [];
    const intended = models.includes(requestedModel) ? requestedModel : models[0];
    if (!intended) continue;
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
export function buildFallbackChain(
  model: string,
  prompt: string,
  health: ProviderHealthManager = globalHealthManager
): ModelMapping[] {
  const chain: ModelMapping[] = [];
  const seen = new Set<string>();

  // Router intent: primary first, then the router's own fallback order.
  pushCandidate(chain, seen, resolveModel(model, prompt), health);
  if (model === "auto" || model === "jev-auto") {
    try {
      const route = routeQuery(prompt || "");
      for (const fallback of route.fallback_models || []) {
        pushCandidate(chain, seen, resolveModel(fallback, prompt), health);
      }
    } catch {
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
export function buildFallbackChainFromSeed(
  primary: ModelMapping,
  health: ProviderHealthManager = globalHealthManager
): ModelMapping[] {
  const chain: ModelMapping[] = [];
  const seen = new Set<string>();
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
export async function callWithFallback(
  model: string,
  messages: ChatMessage[],
  options: ProviderCallOptions,
  prompt: string,
  execOpts?: FallbackExecOptions
): Promise<{ result: ProviderCallResult; mapping: ModelMapping }> {
  const health = execOpts?.health ?? globalHealthManager;
  const retry = execOpts?.retry ?? getDefaultRetryHandler();
  const deadline = execOpts?.deadlineMs ? Date.now() + execOpts.deadlineMs : undefined;

  const chain = buildFallbackChain(model, prompt, health);
  if (chain.length === 0) {
    const emptyMem = execOpts?.requestId ? getGatewayMemory() : null;
    if (emptyMem && execOpts?.requestId) {
      emptyMem.recordRequest({
        requestId: execOpts.requestId,
        prompt,
        candidateSet: [],
        selectedCandidate: null,
        endpoint: execOpts.endpoint ?? '/v1/chat/completions',
        streaming: false,
        requestedModel: model,
        decisionProvenance: { policy: 'legacy', candidates: 0 },
      });
    }
    throw new Error(`No provider available for model "${model}". Check your API keys and provider configuration.`);
  }

  const primaryKey = providerHealthKey(chain[0]);

  // Durable memory (Phase 2): record the logical request and each provider
  // attempt separately. Recording is optional and never affects selection.
  const memoryRequestId = execOpts?.requestId;
  const memory = memoryRequestId ? getGatewayMemory() : null;
  const memorySessionId = execOpts?.sessionId ?? null;
  /** The model that served the previous attempt in this chain. */
  let previousServedModel: string | null = null;
  let memoryRequest: RequestRecord | null = null;
  if (memory && memoryRequestId) {
    const candidateIds = chain.map(canonicalCandidateIdOf);
    memoryRequest = memory.recordRequest({
      requestId: memoryRequestId,
      prompt,
      candidateSet: candidateIds,
      selectedCandidate: candidateIds[0] ?? null,
      endpoint: execOpts?.endpoint ?? '/v1/chat/completions',
      streaming: false,
      requestedModel: model,
      decisionProvenance: { policy: 'legacy', candidates: chain.length },
    });
  }
  const memorySignature = memoryRequest?.taskSignature;
  let memoryAttemptIndex = 0;
  let previousAttemptId: string | undefined;

  // Empty 200s (dead key returning blank content) count as failures so the
  // caller falls through to a working provider.
  let lastEmpty: { result: ProviderCallResult; mapping: ModelMapping } | null = null;
  // Upstream timeouts are surfaced verbatim (504-style) instead of being
  // masked by the generic "all providers failed" message.
  let timeoutError: Error | null = null;
  let lastError: any = null;

  for (const mapping of chain) {
    const key = providerHealthKey(mapping);
    const startedAt = Date.now();
    memoryAttemptIndex++;
    const memoryAttemptId =
      memory && memoryRequestId ? `${memoryRequestId}:a${memoryAttemptIndex}` : undefined;
    const memoryAttemptBase: AttemptInput | null =
      memory && memoryRequestId && memorySignature && memoryAttemptId
        ? {
            requestId: memoryRequestId,
            attemptId: memoryAttemptId,
            attemptIndex: memoryAttemptIndex,
            candidateId: canonicalCandidateIdOf(mapping),
            provider: mapping.providerId,
            model: mapping.model,
            modelVersion: mapping.modelVersion?.trim() || UNKNOWN_MODEL_VERSION,
            modelVersionSource: mapping.modelVersionSource,
            parentAttemptId: previousAttemptId,
            fallbackUsed: memoryAttemptIndex > 1,
            taskNiche: memorySignature.taskNiche,
            featureSchemaVersion: memorySignature.featureSchemaVersion,
            executionMode: 'non_stream',
            startedAt: new Date(startedAt).toISOString(),
          }
        : null;
    if (memory && memoryRequestId && memoryAttemptBase) {
      memory.recordAttemptStart(memoryAttemptBase);
      if (memoryAttemptIndex > 1) {
        memory.recordFallback(
          memoryRequestId,
          memoryAttemptBase.attemptId,
          memoryAttemptBase.candidateId,
          memoryAttemptIndex,
          previousAttemptId
        );
      }
    }
    let attemptRetries = 0;
    try {
      const result = await retry.executeWithRetry(
        mapping.providerId,
        () => callProvider(mapping, messages, options),
        {
          deadline,
          onRetry: () => {
            attemptRetries++;
          },
        }
      );
      const latencyMs = Date.now() - startedAt;
      if (isUsableResult(result)) {
        health.recordSuccess(key, latencyMs, result.usage.total_tokens);
        if (memory && memoryAttemptBase) {
          // Deterministic contract verification (JSON / tool-call schema /
          // truncation). Plain free-form text yields no verification evidence.
          const verification = verifyGatewayResponse({
            content: result.content,
            toolCalls: result.tool_calls,
            finishReason: result.finish_reason,
            requestedToolNames: extractRequestedToolNames(options.tools),
          });
          memory.recordAttemptFinish({
            ...memoryAttemptBase,
            retryCount: attemptRetries,
            transportOutcome: 'success',
            responseUsability: 'usable',
            latencyMs,
            actualCost: attemptCostUsd(mapping, result.usage),
            verification: verification ?? undefined,
            economics: attemptEconomicsFor({
              sessionId: memorySessionId,
              model: mapping.model,
              previousModel: previousServedModel,
              usage: result.usage,
            }),
            completedAt: new Date().toISOString(),
          });
          previousServedModel = mapping.model;
        }
        const isFallback = key !== primaryKey;
        console.log(
          `[a3m-proxy] provider=${mapping.providerId}/${mapping.model} latency=${latencyMs}ms` +
          (isFallback ? " (fallback)" : "")
        );
        return { result, mapping };
      }
      health.recordFailure(key, "empty_response");
      if (memory && memoryAttemptBase) {
        memory.recordAttemptFinish({
          ...memoryAttemptBase,
          retryCount: attemptRetries,
          transportOutcome: 'success',
          responseUsability: 'empty',
          latencyMs,
          failureClassification: 'empty_response',
          completedAt: new Date().toISOString(),
        });
      }
      previousAttemptId = memoryAttemptId;
      lastEmpty = { result, mapping };
      console.error(`[a3m-proxy] provider ${key} returned empty content — trying next candidate`);
    } catch (attemptError: any) {
      // Permanent failures (auth, invalid request, quota) arrive here
      // un-retried; transient failures arrive only after the retry policy
      // gave up. Either way: record, log, move to the next candidate.
      health.recordFailure(key, String(attemptError?.message || attemptError));
      if (memory && memoryAttemptBase) {
        const classified = classifyTransportError(attemptError);
        memory.recordAttemptFinish({
          ...memoryAttemptBase,
          retryCount: attemptRetries,
          transportOutcome: classified.outcome,
          latencyMs: Date.now() - startedAt,
          failureClassification: classified.failureClassification,
          completedAt: new Date().toISOString(),
        });
      }
      previousAttemptId = memoryAttemptId;
      if (isTimeoutError(attemptError) && !timeoutError) timeoutError = attemptError;
      lastError = attemptError;
      console.error(`[a3m-proxy] provider ${key} failed: ${attemptError?.message || attemptError}`);
      if (isClientDisconnectError(attemptError)) {
        // Client is gone — do not start any further upstream spend.
        throw attemptError;
      }
    }
  }

  // Every provider answered but returned empty — return the best (last) empty
  // result rather than a hard error, so callers degrade gracefully.
  if (lastEmpty) return lastEmpty;

  // A provider timeout is more actionable than the generic message.
  if (timeoutError) throw timeoutError;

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
export function createProxyServer(port?: number): http.Server {
  const cfg = loadConfig();
  // Fail fast and loudly BEFORE binding anything.
  assertSecureStartup(cfg);

  const listenPort = port ?? cfg.port;
  const listenHost = cfg.host;

  // ── Register all routes ────────────────────────────────────────────────
  // Routes are matched in registration order.
  // Adding a new endpoint = add 1 import + 1 registerRoute() call.
  registerRoute('POST', /^\/v1\/chat\/completions$/, handleChatCompletions, 'POST /v1/chat/completions');
  registerRoute('POST', /^\/v1\/completions$/, handleCompletions, 'POST /v1/completions');
  registerRoute('POST', /^\/v1\/embeddings$/, handleEmbeddings, 'POST /v1/embeddings');
  registerRoute('GET', /^\/v1\/models$/, handleModels, 'GET /v1/models');
  registerRoute('GET', /^\/health$/, handleHealth, 'GET /health');
  registerRoute('GET', /^\/metrics$/, handleMetrics, 'GET /metrics');

  // ── Create request handler ─────────────────────────────────────────────
  const requestHandler = createRequestHandler();

  const server = http.createServer(async (req, res) => {
    try {
      await requestHandler(req, res);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[a3m-router] Unhandled error: ${message}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        // Do not leak internal error details (or stack traces) to clients.
        // The full error is logged server-side above.
        res.end(JSON.stringify({ error: { message: 'Internal server error', type: 'server_error' } }));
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
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[a3m-router] Port ${listenPort} is already in use. Use --port or PORT env var.`);
      process.exit(1);
    } else {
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
export { costTracker, requestLogs } from './state';
export type { RequestLog } from './state';

// Security surface: shared limited body reader (handlers should adopt it in
// place of their local unlimited readBody), payload validation, config, and
// auth helpers.
export { readBodyLimited, HttpBodyError, fetchWithGuards, isTimeoutError } from './router';
export { validateChatRequest, validateCompletionRequest } from './validation';
export { loadConfig, assertSecureStartup, isLoopbackHost } from './config';
export type { GatewayConfig } from './config';
export { authorizeRequest, extractApiKey, constantTimeEqual } from './auth';

export default createProxyServer;
