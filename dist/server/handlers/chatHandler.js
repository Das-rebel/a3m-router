"use strict";
/**
 * A3M Router - Chat Completions Handler
 *
 * Handles POST /v1/chat/completions
 * Plug-and-play: register with router.registerRoute('POST', /^\/v1\/chat\/completions$/, handleChatCompletions);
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
exports.handleChatCompletions = handleChatCompletions;
const router_1 = require("../router");
const modelMapper_1 = require("../modelMapper");
const state_1 = require("../state");
const metrics_1 = require("../metrics");
const costCalc_1 = require("../../utils/costCalc");
// ============================================================
// HELPERS
// ============================================================
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        req.on('error', reject);
    });
}
function jsonResponse(res, statusCode, body) {
    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    res.end(JSON.stringify(body));
}
function errorResponse(res, statusCode, message, errorType = 'server_error') {
    jsonResponse(res, statusCode, { error: { message, type: errorType, code: statusCode } });
}
// ============================================================
// HANDLER
// ============================================================
async function handleChatCompletions(req, res, ctx) {
    (0, metrics_1.recordActiveRequest)(1);
    let body;
    try {
        body = await readBody(req);
    }
    catch (err) {
        // Body read failed (aborted request, or a limit error surfaced by the
        // shared reader). Always release the active-request gauge.
        (0, metrics_1.recordActiveRequest)(-1);
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent)
            errorResponse(res, 400, message, 'invalid_request_error');
        return;
    }
    let request;
    try {
        request = JSON.parse(body);
    }
    catch {
        (0, metrics_1.recordActiveRequest)(-1);
        errorResponse(res, 400, 'Invalid JSON in request body', 'invalid_request_error');
        return;
    }
    if (!request.messages || !Array.isArray(request.messages) || request.messages.length === 0) {
        (0, metrics_1.recordActiveRequest)(-1);
        errorResponse(res, 400, 'messages is required and must be a non-empty array', 'invalid_request_error');
        return;
    }
    const model = request.model || 'auto';
    const stream = request.stream || false;
    const requestId = ctx.requestId;
    const promptForRouting = request.messages.map((m) => m.content).join(' ');
    const mapping = (0, modelMapper_1.resolveModel)(model, promptForRouting);
    if (!mapping) {
        (0, metrics_1.recordActiveRequest)(-1);
        errorResponse(res, 503, `No provider available for model "${model}". Configure API keys.`, 'server_error');
        return;
    }
    const startTime = Date.now();
    if (stream) {
        try {
            const { streamProviderResponse } = await Promise.resolve().then(() => __importStar(require('../proxyServer')));
            // streamProviderResponse shares the fallback chain / retry / health
            // policy with the non-streaming path and returns the mapping of the
            // provider that ACTUALLY served the stream (null = it already wrote a
            // structured JSON error response before the SSE headers).
            const usedMapping = await streamProviderResponse(res, mapping, request.messages, { temperature: request.temperature, max_tokens: request.max_tokens, stop: request.stop, tools: request.tools, tool_choice: request.tool_choice }, requestId);
            const latencyMs = Date.now() - startTime;
            if (usedMapping) {
                (0, metrics_1.recordRequest)({ endpoint: '/v1/chat/completions', provider: usedMapping.providerId, status: 'success', durationMs: latencyMs, model });
                console.log(`[a3m-router] ${requestId} chat(stream) model=${model}→${usedMapping.providerId}/${usedMapping.model} latency=${latencyMs}ms`);
            }
            else {
                (0, metrics_1.recordRequest)({ endpoint: '/v1/chat/completions', provider: mapping.providerId, status: 'error', durationMs: latencyMs, model });
                (0, metrics_1.recordProviderError)(mapping.providerId, 'stream_failed');
            }
            (0, metrics_1.recordActiveRequest)(-1);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (!res.headersSent)
                errorResponse(res, (0, router_1.isTimeoutError)(err) ? 504 : 502, message, 'upstream_error');
            (0, metrics_1.recordProviderError)(mapping.providerId, 'stream_error');
            (0, metrics_1.recordActiveRequest)(-1);
        }
        return;
    }
    // Non-streaming path
    try {
        const { callWithFallback } = await Promise.resolve().then(() => __importStar(require('../proxyServer')));
        const { result, mapping: usedMapping } = await callWithFallback(model, request.messages, { temperature: request.temperature, max_tokens: request.max_tokens, stop: request.stop, tools: request.tools, tool_choice: request.tool_choice }, promptForRouting);
        const latencyMs = Date.now() - startTime;
        // Cost accounting (canonical module: USD per 1M tokens).
        // (a) provider-reported actual usage -> TokenUsage
        // (b) calculated cost from configured rates for the provider/model
        //     actually used (after fallback). When pricing is unknown the result
        //     is flagged known:false with total 0 — never a guessed rate.
        const usage = {
            inputTokens: result.usage.prompt_tokens,
            outputTokens: result.usage.completion_tokens,
        };
        const rates = (0, costCalc_1.findRatesForModel)(usedMapping.providerId, usedMapping.model);
        const cost = (0, costCalc_1.calculateCost)(usage, rates);
        const totalCost = cost.total;
        state_1.costTracker.record(usedMapping.providerId, usedMapping.model, result.usage.prompt_tokens, result.usage.completion_tokens);
        const response = {
            id: requestId,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: result.model,
            // Observability: the provider that ACTUALLY served the request (after
            // fallback). Extra top-level field — OpenAI-compatible clients ignore
            // unknown fields.
            provider: usedMapping.providerId,
            choices: [{ index: 0, message: { role: 'assistant', content: result.content, ...(result.tool_calls ? { tool_calls: result.tool_calls } : {}) }, finish_reason: result.finish_reason }],
            usage: result.usage,
        };
        jsonResponse(res, 200, response);
        (0, metrics_1.recordRequest)({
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
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const latencyMs = Date.now() - startTime;
        (0, metrics_1.recordRequest)({ endpoint: '/v1/chat/completions', provider: mapping.providerId, status: 'error', durationMs: latencyMs, model });
        (0, metrics_1.recordProviderError)(mapping.providerId, message.slice(0, 50));
        console.error(`[a3m-router] ${requestId} ERROR model=${model}→${mapping.providerId}/${mapping.model} latency=${latencyMs}ms error=${message}`);
        // Timeout → 504 so the streaming path (which maps it the same way) and
        // the non-streaming path report upstream failures identically.
        if (!res.headersSent)
            errorResponse(res, (0, router_1.isTimeoutError)(err) ? 504 : 502, message, 'upstream_error');
    }
    (0, metrics_1.recordActiveRequest)(-1);
}
exports.default = handleChatCompletions;
//# sourceMappingURL=chatHandler.js.map