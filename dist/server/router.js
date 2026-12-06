"use strict";
/**
 * A3M Router - HTTP Route Registry
 *
 * Pluggable route table pattern replacing monolithic if/else routing.
 * Adding a new endpoint = 1 handler file + 1 registration line.
 *
 * Every route is PROTECTED by default (gateway auth required); /health is
 * the only public route (no provider spend). See PUBLIC_ROUTE_NAMES and
 * the `protected` field on Route.
 *
 * Usage:
 *   import { createRouter, registerRoute } from './router';
 *   registerRoute('GET', /^\/health$/, handleHealth);
 *   registerRoute('POST', /^\/v1\/chat\/completions$/, handleChatCompletions);
 *   const router = createRouter();
 *   server.use(router);
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.HttpBodyError = exports.upstreamAbortRegistry = void 0;
exports.registerRoute = registerRoute;
exports.readBodyLimited = readBodyLimited;
exports.fetchWithGuards = fetchWithGuards;
exports.isTimeoutError = isTimeoutError;
exports.createRequestHandler = createRequestHandler;
exports.getRegisteredRoutes = getRegisteredRoutes;
const async_hooks_1 = require("async_hooks");
const stream_1 = require("stream");
const config_1 = require("./config");
const auth_1 = require("./auth");
const validation_1 = require("./validation");
// ============================================================
// ROUTE REGISTRY
// ============================================================
const routes = [];
/**
 * Routes that never trigger provider spend and are safe to expose without
 * auth. Everything else requires authorization.
 */
const PUBLIC_ROUTE_NAMES = new Set(['GET /health']);
/**
 * Routes whose JSON payload is validated (400 on failure) before dispatch.
 */
const VALIDATED_BODIES = new Set(['/v1/chat/completions', '/v1/completions']);
exports.upstreamAbortRegistry = new async_hooks_1.AsyncLocalStorage();
/**
 * Body too large (413) / unreadable (400) — thrown by readBodyLimited.
 */
class HttpBodyError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.name = 'HttpBodyError';
        this.status = status;
    }
}
exports.HttpBodyError = HttpBodyError;
/**
 * Generate a short request ID.
 */
function generateRequestId() {
    return 'req-' + Math.random().toString(36).substring(2, 10) + Date.now().toString(36);
}
/**
 * Parse query string from URL.
 */
function parseQuery(url) {
    try {
        const urlObj = new URL(url, 'http://localhost');
        const query = {};
        urlObj.searchParams.forEach((value, key) => {
            query[key] = value;
        });
        return query;
    }
    catch {
        return {};
    }
}
/**
 * Parse HTTP method safely.
 */
function parseMethod(method) {
    const m = (method || 'GET').toUpperCase();
    if (['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'].includes(m)) {
        return m;
    }
    return 'GET';
}
/**
 * Register a route. Routes are matched in registration order.
 */
function registerRoute(method, pattern, handler, name, opts) {
    routes.push({
        method,
        pattern,
        handler,
        name: name || `${method} ${pattern}`,
        ...(opts ? { protected: opts.protected } : {}),
    });
}
/**
 * Read a request body with a hard size limit.
 *
 * Rejects with HttpBodyError(413) when content-length exceeds maxBytes or
 * the streamed body grows past the limit, and with HttpBodyError(400) when
 * the stream errors or the client disconnects mid-body.
 */
function readBodyLimited(req, maxBytes) {
    const contentLength = parseInt(String(req.headers['content-length'] || ''), 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        // Stop consuming; the connection is closed after the 413 response.
        throw new HttpBodyError(413, `Request body exceeds the maximum allowed size of ${maxBytes} bytes.`);
    }
    return new Promise((resolve, reject) => {
        const chunks = [];
        let received = 0;
        let settled = false;
        const fail = (err) => {
            if (!settled) {
                settled = true;
                reject(err);
            }
        };
        req.on('data', (chunk) => {
            if (settled)
                return;
            received += chunk.length;
            if (received > maxBytes) {
                settled = true;
                reject(new HttpBodyError(413, `Request body exceeds the maximum allowed size of ${maxBytes} bytes.`));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!settled) {
                settled = true;
                resolve(Buffer.concat(chunks));
            }
        });
        req.on('error', (err) => {
            fail(new HttpBodyError(400, `Failed to read request body: ${err.message}`));
        });
        req.on('close', () => {
            if (!req.readableEnded) {
                fail(new HttpBodyError(400, 'Request closed before the body was fully received.'));
            }
        });
    });
}
/**
 * Fetch an upstream provider with a timeout and client-disconnect
 * cancellation. Every provider call must go through here:
 *  - an AbortController enforces A3M_REQUEST_TIMEOUT_MS;
 *  - the controller joins the per-request registry seeded by the router, so
 *    a client disconnect aborts all of the request's upstream calls at once.
 * The thrown timeout message never contains the upstream URL (Google puts
 * its API key in the query string) or any credential material.
 */
async function fetchWithGuards(url, init) {
    const abortState = exports.upstreamAbortRegistry.getStore();
    // The client is already gone — do not start new provider spend.
    if (abortState?.disconnected) {
        throw new Error('Client disconnected before the upstream request was made');
    }
    const controller = new AbortController();
    if (abortState)
        abortState.controllers.add(controller);
    const timeoutMs = (0, config_1.loadConfig)().requestTimeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    }
    catch (err) {
        if (timedOut) {
            throw new Error(`Upstream request timed out after ${timeoutMs}ms`);
        }
        throw err;
    }
    finally {
        clearTimeout(timer);
        if (abortState)
            abortState.controllers.delete(controller);
    }
}
/** True when an error was produced by an upstream timeout in fetchWithGuards. */
function isTimeoutError(err) {
    return err instanceof Error && err.message.startsWith('Upstream request timed out');
}
/**
 * Build an OpenAI-compatible JSON error body.
 */
function errorBody(message, type, code) {
    return JSON.stringify({ error: { message, type, code } });
}
/**
 * Create the request handler function for the registered routes.
 * Returns a function compatible with http.createServer's requestListener.
 */
function createRequestHandler() {
    return async function handleRequest(req, res) {
        const cfg = (0, config_1.loadConfig)();
        const method = parseMethod(req.method);
        const url = req.url || '/';
        const path = url.split('?')[0];
        const ctx = {
            requestId: generateRequestId(),
            startTime: Date.now(),
            method,
            path,
            query: parseQuery(url),
        };
        // Writes to a client-gone response must not crash the process.
        res.on('error', () => { });
        // Enforce the configured CORS policy on every response — including
        // responses written directly by handlers with a hardcoded wildcard.
        const corsOrigin = (0, config_1.resolveCorsOrigin)(cfg, req.headers['origin']);
        const origWriteHead = res.writeHead.bind(res);
        res.writeHead = ((status, headers, ...rest) => {
            if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
                headers = { ...headers };
                if (corsOrigin === null) {
                    delete headers['Access-Control-Allow-Origin'];
                }
                else {
                    headers['Access-Control-Allow-Origin'] = corsOrigin;
                }
            }
            return origWriteHead(status, headers, ...rest);
        });
        // CORS preflight (public — no auth, no provider spend)
        if (method === 'OPTIONS') {
            const headers = {
                'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-request-id',
                'Access-Control-Max-Age': '86400',
            };
            if (corsOrigin !== null)
                headers['Access-Control-Allow-Origin'] = corsOrigin;
            res.writeHead(204, headers);
            res.end();
            return;
        }
        // Find matching route
        let matched = null;
        for (const route of routes) {
            if (route.method !== method)
                continue;
            if (path.match(route.pattern)) {
                matched = route;
                break;
            }
        }
        if (!matched) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(errorBody(`Not found: ${method} ${url}`, 'not_found', '404'));
            return;
        }
        // Gateway auth — every route is protected unless explicitly public.
        const isPublic = matched.protected === false || PUBLIC_ROUTE_NAMES.has(matched.name);
        if (!isPublic) {
            const auth = (0, auth_1.authorizeRequest)(req, cfg);
            if (!auth.ok) {
                res.writeHead(auth.status || 401, { 'Content-Type': 'application/json' });
                res.end(errorBody(auth.message || 'Unauthorized', 'invalid_request_error', 'invalid_api_key'));
                return;
            }
        }
        // Body handling: enforce the size limit on body-bearing methods and
        // validate known generation payloads before dispatch (400/413 here —
        // handlers never see an invalid or oversized body).
        let dispatchReq = req;
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
            let rawBody;
            try {
                rawBody = await readBodyLimited(req, cfg.maxBodyBytes);
            }
            catch (err) {
                const status = err instanceof HttpBodyError ? err.status : 400;
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(errorBody(err.message, 'invalid_request_error', String(status)));
                return;
            }
            if (VALIDATED_BODIES.has(path)) {
                let payload;
                try {
                    payload = JSON.parse(rawBody.toString('utf-8'));
                }
                catch {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(errorBody('Invalid JSON in request body', 'invalid_request_error', '400'));
                    return;
                }
                const validationError = path === '/v1/chat/completions'
                    ? (0, validation_1.validateChatRequest)(payload)
                    : (0, validation_1.validateCompletionRequest)(payload);
                if (validationError) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(errorBody(validationError, 'invalid_request_error', '400'));
                    return;
                }
            }
            // Replay the buffered body for the handler (handlers stream-read req).
            const replay = new stream_1.PassThrough();
            const replayed = replay;
            replayed.headers = req.headers;
            replayed.url = req.url;
            replayed.method = req.method;
            replayed.statusCode = req.statusCode;
            replayed.statusMessage = req.statusMessage;
            replayed.socket = req.socket;
            replay.end(rawBody);
            dispatchReq = replayed;
        }
        // Abort every in-flight upstream call when the client disconnects
        // before the response finished, and block any new upstream call.
        const abortState = { controllers: new Set(), disconnected: false };
        res.on('close', () => {
            if (!res.writableEnded) {
                abortState.disconnected = true;
                for (const controller of abortState.controllers)
                    controller.abort();
            }
        });
        try {
            await exports.upstreamAbortRegistry.run(abortState, async () => {
                await matched.handler(dispatchReq, res, ctx);
            });
        }
        catch (err) {
            console.error(`[a3m-router] Route ${matched.name} error: ${err.message}`);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: err.message, type: 'server_error' } }));
            }
        }
    };
}
/**
 * Get all registered routes (for debugging and /routes endpoint).
 */
function getRegisteredRoutes() {
    return [...routes];
}
exports.default = { registerRoute, createRequestHandler, getRegisteredRoutes, readBodyLimited };
//# sourceMappingURL=router.js.map