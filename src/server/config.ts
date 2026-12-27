/**
 * A3M Router - Gateway Configuration Loader
 *
 * Dependency-free config for the HTTP gateway, read from environment
 * variables with sane, secure-by-default values:
 *
 *   A3M_API_KEY           Gateway auth key (unset => no auth configured)
 *   A3M_DEV_MODE          Explicit development-only bypass (insecure)
 *   A3M_ALLOW_INSECURE    Alias of A3M_DEV_MODE
 *   A3M_HOST              Bind host (default 127.0.0.1)
 *   A3M_PORT              Listen port (default 8787; legacy PORT honored)
 *   A3M_MAX_BODY_BYTES    Max request body size (default 10 MiB)
 *   A3M_REQUEST_TIMEOUT_MS  Upstream provider timeout (default 120000)
 *   A3M_TRUST_PROXY       Trust X-Forwarded-* headers (default false)
 *   A3M_CORS_ORIGINS      Comma-separated origin allowlist (default '*'
 *                         only for loopback/dev binds; otherwise none)
 *   A3M_REQUIRE_AUTH      Explicit auth requirement override
 */

export interface GatewayConfig {
  /** Gateway API key, or null when unset (no auth configured). */
  apiKey: string | null;
  /** A3M_DEV_MODE — explicit development-only bypass. */
  devMode: boolean;
  /** A3M_ALLOW_INSECURE — alias of devMode. */
  allowInsecure: boolean;
  /** Bind host (default 127.0.0.1). */
  host: string;
  /** Listen port (A3M_PORT, legacy PORT, default 8787). */
  port: number;
  /** Max request body size in bytes. */
  maxBodyBytes: number;
  /** Upstream provider call timeout in milliseconds. */
  requestTimeoutMs: number;
  /** Trust X-Forwarded-* headers from a reverse proxy. */
  trustProxy: boolean;
  /** Allowed CORS origins. '*' = any origin (loopback/dev default only). */
  corsOrigins: string[] | '*';
  /** true/false = explicit A3M_REQUIRE_AUTH override; null = unspecified. */
  requireAuth: boolean | null;
}

/** Parse an env var as a boolean ('1'/'true'). */
function envBool(value: string | undefined): boolean {
  return value === '1' || value === 'true' || value === 'yes';
}

/** Parse an env var as a positive integer with a fallback. */
function envInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** True when the host only exposes the server to the local machine. */
export function isLoopbackHost(host: string): boolean {
  const h = (host || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/** True when an explicit dev-mode/insecure bypass is enabled. */
export function isDevBypass(cfg: GatewayConfig): boolean {
  return cfg.devMode || cfg.allowInsecure;
}

/**
 * Load gateway configuration from environment variables.
 * Called per request by the router so runtime env changes are honored.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const rawKey = (env.A3M_API_KEY || '').trim();
  const apiKey = rawKey !== '' ? rawKey : null;
  const host = (env.A3M_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const loopback = isLoopbackHost(host);
  const devMode = envBool(env.A3M_DEV_MODE);
  const allowInsecure = envBool(env.A3M_ALLOW_INSECURE);

  let requireAuth: boolean | null = null;
  if (env.A3M_REQUIRE_AUTH === 'true' || env.A3M_REQUIRE_AUTH === '1') requireAuth = true;
  else if (env.A3M_REQUIRE_AUTH === 'false' || env.A3M_REQUIRE_AUTH === '0') requireAuth = false;

  // CORS: cross-origin access is OFF by default. An explicit A3M_CORS_ORIGINS
  // opts in: either '*' or a comma-separated allowlist. The old default of '*'
  // for loopback/dev binds was removed because any website could reach a local
  // gateway and read responses when no API key was configured.
  let corsOrigins: string[] | '*';
  const rawCors = (env.A3M_CORS_ORIGINS || '').trim();
  if (rawCors !== '') {
    corsOrigins = rawCors === '*' ? '*' : rawCors.split(',').map((s) => s.trim()).filter((s) => s !== '');
  } else {
    corsOrigins = [];
  }

  return {
    apiKey,
    devMode,
    allowInsecure,
    host,
    port: envInt(env.A3M_PORT, envInt(env.PORT, 8787)),
    maxBodyBytes: envInt(env.A3M_MAX_BODY_BYTES, 10 * 1024 * 1024),
    requestTimeoutMs: envInt(env.A3M_REQUEST_TIMEOUT_MS, 120000),
    trustProxy: envBool(env.A3M_TRUST_PROXY),
    corsOrigins,
    requireAuth,
  };
}

/**
 * Resolve the Access-Control-Allow-Origin value for a request, or null when
 * no CORS header should be sent. '*' config allows any origin; an explicit
 * allowlist echoes only matching origins; requests without an Origin header
 * (non-browser SDKs) simply get no CORS header — CORS is browser-enforced,
 * so SDK usage is unaffected. The router also rejects non-allowed cross-origin
 * requests with 403 before they can spend provider quota.
 */
export function resolveCorsOrigin(cfg: GatewayConfig, originHeader: string | undefined): string | null {
  if (cfg.corsOrigins === '*') return '*';
  if (Array.isArray(cfg.corsOrigins) && originHeader && cfg.corsOrigins.includes(originHeader)) {
    return originHeader;
  }
  return null;
}

/**
 * Refuse insecure startups: binding a non-loopback host without an API key
 * would expose an unauthenticated provider-spending endpoint to the network.
 * Throws with an operator-actionable message; call before server.listen().
 */
export function assertSecureStartup(cfg: GatewayConfig): void {
  if (cfg.requireAuth === true && !cfg.apiKey) {
    throw new Error(
      '[a3m-router] A3M_REQUIRE_AUTH is enabled but A3M_API_KEY is not configured. ' +
        'Set A3M_API_KEY so protected routes have a key to check against.'
    );
  }
  if (!cfg.apiKey && !isLoopbackHost(cfg.host) && !isDevBypass(cfg)) {
    throw new Error(
      '[a3m-router] Refusing to start: no API key is configured and the bind host "' +
        cfg.host +
        '" is not loopback-only, which would expose the gateway unauthenticated. ' +
        'Set A3M_API_KEY to require gateway auth, or bind to 127.0.0.1 (A3M_HOST), ' +
        'or explicitly enable development mode with A3M_DEV_MODE=true.'
    );
  }
}
