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
export type HTTPMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'OPTIONS';
export interface RouteContext {
    requestId: string;
    startTime: number;
    method: HTTPMethod;
    path: string;
    query: Record<string, string>;
}
export type RouteHandler = (req: http.IncomingMessage, res: http.ServerResponse, ctx: RouteContext) => Promise<void> | void;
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
export declare const upstreamAbortRegistry: AsyncLocalStorage<RequestAbortState>;
/**
 * Body too large (413) / unreadable (400) — thrown by readBodyLimited.
 */
export declare class HttpBodyError extends Error {
    status: number;
    constructor(status: number, message: string);
}
/**
 * Register a route. Routes are matched in registration order.
 */
export declare function registerRoute(method: HTTPMethod, pattern: RegExp, handler: RouteHandler, name?: string, opts?: {
    protected?: boolean;
}): void;
/**
 * Read a request body with a hard size limit.
 *
 * Rejects with HttpBodyError(413) when content-length exceeds maxBytes or
 * the streamed body grows past the limit, and with HttpBodyError(400) when
 * the stream errors or the client disconnects mid-body.
 */
export declare function readBodyLimited(req: http.IncomingMessage, maxBytes: number): Promise<Buffer>;
/**
 * Fetch an upstream provider with a timeout and client-disconnect
 * cancellation. Every provider call must go through here:
 *  - an AbortController enforces A3M_REQUEST_TIMEOUT_MS;
 *  - the controller joins the per-request registry seeded by the router, so
 *    a client disconnect aborts all of the request's upstream calls at once.
 * The thrown timeout message never contains the upstream URL (Google puts
 * its API key in the query string) or any credential material.
 */
export declare function fetchWithGuards(url: string, init: RequestInit): Promise<Response>;
/** True when an error was produced by an upstream timeout in fetchWithGuards. */
export declare function isTimeoutError(err: unknown): boolean;
/**
 * Create the request handler function for the registered routes.
 * Returns a function compatible with http.createServer's requestListener.
 */
export declare function createRequestHandler(): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
/**
 * Get all registered routes (for debugging and /routes endpoint).
 */
export declare function getRegisteredRoutes(): Route[];
declare const _default: {
    registerRoute: typeof registerRoute;
    createRequestHandler: typeof createRequestHandler;
    getRegisteredRoutes: typeof getRegisteredRoutes;
    readBodyLimited: typeof readBodyLimited;
};
export default _default;
