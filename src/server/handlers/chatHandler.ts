/**
 * A3M Router - Chat Completions Handler
 *
 * Handles POST /v1/chat/completions
 * Plug-and-play: register with router.registerRoute('POST', /^\/v1\/chat\/completions$/, handleChatCompletions);
 */

import * as http from 'http';
import { RouteContext, isTimeoutError } from '../router';
import { resolveModel } from '../modelMapper';
import { costTracker } from '../state';
import { recordRequest, recordProviderError, recordActiveRequest } from '../metrics';
import { calculateCost, findRatesForModel, TokenUsage } from '../../utils/costCalc';

// ============================================================
// TYPES (local, matching OpenAI API)
// ============================================================

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  stop?: string | string[];
  n?: number;
  /** OpenAI-style function-calling definitions — forwarded to the provider. */
  tools?: any[];
  tool_choice?: any;
  /** Optional caller-supplied session/conversation id (opaque). */
  session_id?: string;
}

// ============================================================
// HELPERS
// ============================================================

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function jsonResponse(res: http.ServerResponse, statusCode: number, body: object): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    // CORS headers are applied by the gateway router (src/server/router.ts).
  });
  res.end(JSON.stringify(body));
}

function errorResponse(res: http.ServerResponse, statusCode: number, message: string, errorType = 'server_error'): void {
  jsonResponse(res, statusCode, { error: { message, type: errorType, code: statusCode } });
}

/**
 * The caller's session/conversation id, when supplied.
 *
 * Only an explicit, opaque identifier is used — a header or a body field.
 * The gateway never derives a session id from message content, because that
 * would mean hashing user text into durable memory.
 */
function sessionIdOf(req: http.IncomingMessage, request: { session_id?: unknown }): string | null {
  const header = req.headers['x-a3m-session-id'];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (typeof fromHeader === 'string' && fromHeader.trim().length > 0) {
    return fromHeader.trim().slice(0, 200);
  }
  const fromBody = request?.session_id;
  if (typeof fromBody === 'string' && fromBody.trim().length > 0) {
    return fromBody.trim().slice(0, 200);
  }
  return null;
}

// ============================================================
// HANDLER
// ============================================================

export async function handleChatCompletions(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RouteContext
): Promise<void> {
  recordActiveRequest(1);

  let body: string;
  try {
    body = await readBody(req);
  } catch (err: unknown) {
    // Body read failed (aborted request, or a limit error surfaced by the
    // shared reader). Always release the active-request gauge.
    recordActiveRequest(-1);
    const message = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) errorResponse(res, 400, message, 'invalid_request_error');
    return;
  }
  let request: ChatRequest;

  try {
    request = JSON.parse(body);
  } catch {
    recordActiveRequest(-1);
    errorResponse(res, 400, 'Invalid JSON in request body', 'invalid_request_error');
    return;
  }

  if (!request.messages || !Array.isArray(request.messages) || request.messages.length === 0) {
    recordActiveRequest(-1);
    errorResponse(res, 400, 'messages is required and must be a non-empty array', 'invalid_request_error');
    return;
  }

  const model = request.model || 'auto';
  const stream = request.stream || false;
  const requestId = ctx.requestId;
  const promptForRouting = request.messages.map((m) => m.content).join(' ');

  const mapping = resolveModel(model, promptForRouting);
  if (!mapping) {
    recordActiveRequest(-1);
    errorResponse(res, 503, `No provider available for model "${model}". Configure API keys.`, 'server_error');
    return;
  }

  const startTime = Date.now();

  if (stream) {
    try {
      const { streamProviderResponse } = await import('../proxyServer');
      // streamProviderResponse shares the fallback chain / retry / health
      // policy with the non-streaming path and returns the mapping of the
      // provider that ACTUALLY served the stream (null = it already wrote a
      // structured JSON error response before the SSE headers).
      const usedMapping = await streamProviderResponse(res, mapping, request.messages,
        { temperature: request.temperature, max_tokens: request.max_tokens, stop: request.stop, tools: request.tools, tool_choice: request.tool_choice },
        requestId, { requestId, endpoint: '/v1/chat/completions', sessionId: sessionIdOf(req, request) });
      const latencyMs = Date.now() - startTime;
      if (usedMapping) {
        recordRequest({ endpoint: '/v1/chat/completions', provider: usedMapping.providerId, status: 'success', durationMs: latencyMs, model });
        console.log(`[a3m-router] ${requestId} chat(stream) model=${model}→${usedMapping.providerId}/${usedMapping.model} latency=${latencyMs}ms`);
      } else {
        recordRequest({ endpoint: '/v1/chat/completions', provider: mapping.providerId, status: 'error', durationMs: latencyMs, model });
        recordProviderError(mapping.providerId, 'stream_failed');
      }
      recordActiveRequest(-1);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) errorResponse(res, isTimeoutError(err) ? 504 : 502, message, 'upstream_error');
      recordProviderError(mapping.providerId, 'stream_error');
      recordActiveRequest(-1);
    }
    return;
  }

  // Non-streaming path
  try {
    const { callWithFallback } = await import('../proxyServer');
    const { result, mapping: usedMapping } = await callWithFallback(
      model, request.messages,
      { temperature: request.temperature, max_tokens: request.max_tokens, stop: request.stop, tools: request.tools, tool_choice: request.tool_choice },
      promptForRouting,
      { requestId, endpoint: '/v1/chat/completions', sessionId: sessionIdOf(req, request) }
    );

    const latencyMs = Date.now() - startTime;

    // Cost accounting (canonical module: USD per 1M tokens).
    // (a) provider-reported actual usage -> TokenUsage
    // (b) calculated cost from configured rates for the provider/model
    //     actually used (after fallback). When pricing is unknown the result
    //     is flagged known:false with total 0 — never a guessed rate.
    const usage: TokenUsage = {
      inputTokens: result.usage.prompt_tokens,
      outputTokens: result.usage.completion_tokens,
    };
    const rates = findRatesForModel(usedMapping.providerId, usedMapping.model);
    const cost = calculateCost(usage, rates);
    const totalCost = cost.total;

    costTracker.record(usedMapping.providerId, usedMapping.model, result.usage.prompt_tokens, result.usage.completion_tokens);

    const response = {
      id: requestId,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: result.model,
      // Observability: the provider that ACTUALLY served the request (after
      // fallback). Extra top-level field — OpenAI-compatible clients ignore
      // unknown fields.
      provider: usedMapping.providerId,
      choices: [{ index: 0, message: { role: 'assistant' as const, content: result.content, ...(result.tool_calls ? { tool_calls: result.tool_calls } : {}) }, finish_reason: result.finish_reason }],
      usage: result.usage,
    };

    jsonResponse(res, 200, response);
    recordRequest({
      endpoint: '/v1/chat/completions',
      provider: usedMapping.providerId,
      status: 'success',
      durationMs: latencyMs,
      tokensIn: result.usage.prompt_tokens,
      tokensOut: result.usage.completion_tokens,
      // Omit when pricing is unknown so unknown cost is never counted as spend.
      ...(cost.known ? { cost: totalCost } : {}),
      model,
    });

    // cost is USD (calculated from configured per-million rates).
    const costLabel = cost.known
      ? `$${totalCost.toFixed(6)} USD`
      : 'unknown (no pricing configured; not counted as spend)';
    console.log(`[a3m-router] ${requestId} chat model=${model}→${usedMapping.providerId}/${usedMapping.model} latency=${latencyMs}ms tokens=${result.usage.total_tokens} cost=${costLabel}`);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const latencyMs = Date.now() - startTime;
    recordRequest({ endpoint: '/v1/chat/completions', provider: mapping.providerId, status: 'error', durationMs: latencyMs, model });
    recordProviderError(mapping.providerId, message.slice(0, 50));
    console.error(`[a3m-router] ${requestId} ERROR model=${model}→${mapping.providerId}/${mapping.model} latency=${latencyMs}ms error=${message}`);
    // Timeout → 504 so the streaming path (which maps it the same way) and
    // the non-streaming path report upstream failures identically.
    if (!res.headersSent) errorResponse(res, isTimeoutError(err) ? 504 : 502, message, 'upstream_error');
  }

  recordActiveRequest(-1);
}

export default handleChatCompletions;
