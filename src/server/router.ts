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

import * as http from 'http';
import { AsyncLocalStorage } from 'async_hooks';
import { PassThrough } from 'stream';
import { loadConfig, resolveCorsOrigin } from './config';
import { authorizeRequest } from './auth';
import { validateChatRequest, validateCompletionRequest } from './validation';

// ============================================================
// TYPES
// ============================================================

export type HTTPMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'OPTIONS';

export interface RouteContext {
  requestId: string;
  startTime: number;
  method: HTTPMethod;
  path: string;
  query: Record<string, string>;
}

export type RouteHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RouteContext
) => Promise<void> | void;

export interface Route {
  method: HTTPMethod;
  pattern: RegExp;
  handler: RouteHandler;
  name: string;
  /**
   * Protection override. All routes are protected (auth required) unless
   * listed in PUBLIC_ROUTE_NAMES; set protected: false to make a route
   * public explicitly.
   */
  protected?: boolean;
}

// ============================================================
// ROUTE REGISTRY
// ============================================================

const routes: Route[] = [];

/**
 * Routes that never trigger provider spend and are safe to expose without
 * auth. Everything else requires authorization.
 */
const PUBLIC_ROUTE_NAMES: ReadonlySet<string> = new Set(['GET /health']);

/**
 * Routes whose JSON payload is validated (400 on failure) before dispatch.
 */
const VALIDATED_BODIES: ReadonlySet<string> = new Set(['/v1/chat/completions', '/v1/completions']);

/**
 * Per-request registry of in-flight upstream AbortControllers. The router
 * seeds a state object for each request; provider fetches register their
 * controllers so a client disconnect aborts every upstream call immediately
 * and prevents new upstream calls from starting.
 */
export interface RequestAbortState {
  controllers: Set<AbortController>;
  /** Set once the client disconnects before the response finished. */
  disconnected: boolean;
}

export const upstreamAbortRegistry = new AsyncLocalStorage<RequestAbortState>();

/**
 * Terminal stream/request state: the downstream client is gone. Thrown
 * instead of a bare Error so callers can classify it without matching
 * human-readable message text.
 */
export class ClientDisconnectedError extends Error {
  readonly code = 'CLIENT_DISCONNECTED';
  constructor(message = 'Client disconnected before the upstream request was made') {
    super(message);
    this.name = 'ClientDisconnectedError';
  }
}

/**
 * True for a client disconnect. Checks the typed code/name first and keeps
 * the legacy message match as a fallback for errors produced elsewhere.
 */
export function isClientDisconnectError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; name?: unknown; message?: unknown };
  return (
    e.code === 'CLIENT_DISCONNECTED' ||
    e.name === 'ClientDisconnectedError' ||
    (typeof e.message === 'string' && e.message.includes('Client disconnected'))
  );
}

/**
 * Body too large (413) / unreadable (400) — thrown by readBodyLimited.
 */
export class HttpBodyError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpBodyError';
    this.status = status;
  }
}

/**
 * Generate a short request ID.
 */
function generateRequestId(): string {
  return 'req-' + Math.random().toString(36).substring(2, 10) + Date.now().toString(36);
}

/**
 * Parse query string from URL.
 */
function parseQuery(url: string): Record<string, string> {
  try {
    const urlObj = new URL(url, 'http://localhost');
    const query: Record<string, string> = {};
    urlObj.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    return query;
  } catch {
    return {};
  }
}

/**
 * Parse HTTP method safely.
 */
function parseMethod(method: string | undefined): HTTPMethod {
  const m = (method || 'GET').toUpperCase();
  if (['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'].includes(m)) {
    return m as HTTPMethod;
  }
  return 'GET';
}

/**
 * Register a route. Routes are matched in registration order.
 */
export function registerRoute(
  method: HTTPMethod,
  pattern: RegExp,
  handler: RouteHandler,
  name?: string,
  opts?: { protected?: boolean }
): void {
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
export function readBodyLimited(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLength = parseInt(String(req.headers['content-length'] || ''), 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    // Stop consuming; the connection is closed after the 413 response.
    throw new HttpBodyError(413, `Request body exceeds the maximum allowed size of ${maxBytes} bytes.`);
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;

    const fail = (err: HttpBodyError): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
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
    req.on('error', (err: Error) => {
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
export async function fetchWithGuards(url: string, init: RequestInit): Promise<Response> {
  const abortState = upstreamAbortRegistry.getStore();
  // The client is already gone — do not start new provider spend.
  if (abortState?.disconnected) {
    throw new ClientDisconnectedError();
  }
  const controller = new AbortController();
  if (abortState) abortState.controllers.add(controller);

  const timeoutMs = loadConfig().requestTimeoutMs;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new Error(`Upstream request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (abortState) abortState.controllers.delete(controller);
  }
}

/** True when an error was produced by an upstream timeout in fetchWithGuards. */
export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('Upstream request timed out');
}

/**
 * Build an OpenAI-compatible JSON error body.
 */
function errorBody(message: string, type: string, code: string): string {
  return JSON.stringify({ error: { message, type, code } });
}

/**
 * Create the request handler function for the registered routes.
 * Returns a function compatible with http.createServer's requestListener.
 */
export function createRequestHandler(): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  return async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const cfg = loadConfig();
    const method = parseMethod(req.method);
    const url = req.url || '/';
    const path = url.split('?')[0];
    const ctx: RouteContext = {
      requestId: generateRequestId(),
      startTime: Date.now(),
      method,
      path,
      query: parseQuery(url),
    };

    // Writes to a client-gone response must not crash the process.
    res.on('error', () => {});

    // Enforce the configured CORS policy on every response — including
    // responses written directly by handlers with a hardcoded wildcard.
    const corsOrigin = resolveCorsOrigin(cfg, req.headers['origin']);
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = ((status: number, headers?: any, ...rest: any[]) => {
      if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        headers = { ...headers };
        if (corsOrigin === null) {
          delete headers['Access-Control-Allow-Origin'];
        } else {
          headers['Access-Control-Allow-Origin'] = corsOrigin;
        }
      }
      return origWriteHead(status, headers, ...rest);
    }) as typeof res.writeHead;

    // CORS preflight (public — no auth, no provider spend)
    if (method === 'OPTIONS') {
      const headers: http.OutgoingHttpHeaders = {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, x-request-id',
        'Access-Control-Max-Age': '86400',
      };
      if (corsOrigin !== null) headers['Access-Control-Allow-Origin'] = corsOrigin;
      res.writeHead(204, headers);
      res.end();
      return;
    }

    // Cross-origin requests that are not explicitly allowed are rejected, not
    // merely stripped of CORS headers. This blocks "simple" cross-origin POSTs
    // (which browsers send without a preflight) from spending provider quota
    // or mutating state. Same-origin (Origin matches Host) and non-browser
    // clients (no Origin header) are unaffected.
    const requestOrigin = typeof req.headers['origin'] === 'string' ? req.headers['origin'] : undefined;
    const hostHeader = typeof req.headers['host'] === 'string' ? req.headers['host'] : '';
    const sameOrigin = hostHeader !== '' && (requestOrigin === `http://${hostHeader}` || requestOrigin === `https://${hostHeader}`);
    if (requestOrigin !== undefined && corsOrigin === null && !sameOrigin) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        errorBody(
          `Origin ${requestOrigin} is not allowed. Set A3M_CORS_ORIGINS to allow it explicitly.`,
          'permission_error',
          'origin_not_allowed'
        )
      );
      return;
    }

    // Find matching route
    let matched: Route | null = null;
    for (const route of routes) {
      if (route.method !== method) continue;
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
      const auth = authorizeRequest(req, cfg);
      if (!auth.ok) {
        res.writeHead(auth.status || 401, { 'Content-Type': 'application/json' });
        res.end(errorBody(auth.message || 'Unauthorized', 'invalid_request_error', 'invalid_api_key'));
        return;
      }
    }

    // Body handling: enforce the size limit on body-bearing methods and
    // validate known generation payloads before dispatch (400/413 here —
    // handlers never see an invalid or oversized body).
    let dispatchReq: http.IncomingMessage = req;
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      let rawBody: Buffer;
      try {
        rawBody = await readBodyLimited(req, cfg.maxBodyBytes);
      } catch (err: any) {
        const status = err instanceof HttpBodyError ? err.status : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(errorBody(err.message, 'invalid_request_error', String(status)));
        return;
      }

      if (VALIDATED_BODIES.has(path)) {
        let payload: unknown;
        try {
          payload = JSON.parse(rawBody.toString('utf-8'));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(errorBody('Invalid JSON in request body', 'invalid_request_error', '400'));
          return;
        }
        const validationError =
          path === '/v1/chat/completions'
            ? validateChatRequest(payload)
            : validateCompletionRequest(payload);
        if (validationError) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(errorBody(validationError, 'invalid_request_error', '400'));
          return;
        }
      }

      // Replay the buffered body for the handler (handlers stream-read req).
      const replay = new PassThrough();
      const replayed = replay as unknown as http.IncomingMessage;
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
    const abortState: RequestAbortState = { controllers: new Set(), disconnected: false };
    res.on('close', () => {
      if (!res.writableEnded) {
        abortState.disconnected = true;
        for (const controller of abortState.controllers) controller.abort();
      }
    });

    try {
      await upstreamAbortRegistry.run(abortState, async () => {
        await matched!.handler(dispatchReq, res, ctx);
      });
    } catch (err: any) {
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
export function getRegisteredRoutes(): Route[] {
  return [...routes];
}

export default { registerRoute, createRequestHandler, getRegisteredRoutes, readBodyLimited };
