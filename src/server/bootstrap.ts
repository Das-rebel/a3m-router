/**
 * A3M Router — Canonical server bootstrap.
 *
 * Single entry point for starting the proxy server. Resolves configuration
 * from the environment, enforces the insecure-startup guard, then delegates
 * to createProxyServer().
 *
 * Environment variables:
 *   A3M_PORT               — listen port (canonical; falls back to PORT, default 8787)
 *   A3M_HOST               — bind host (default 127.0.0.1)
 *   A3M_API_KEY            — API key required for non-loopback deployments
 *   A3M_DEV_MODE           — allow unauthenticated non-loopback binds (dev only)
 *   A3M_ALLOW_INSECURE     — alias for A3M_DEV_MODE
 *
 * Programmatic use:
 *   import { startServer } from './server/bootstrap';
 *   const server = startServer({ port: 8787, host: '127.0.0.1' });
 */
import * as http from 'http';
import { createProxyServer } from './proxyServer';

export interface StartServerOptions {
  /** Override A3M_PORT / PORT. */
  port?: number;
  /** Override A3M_HOST. */
  host?: string;
}

export interface ResolvedServerConfig {
  port: number;
  host: string;
  apiKey: string | undefined;
  /** True when A3M_DEV_MODE or A3M_ALLOW_INSECURE is set. */
  devMode: boolean;
}

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '127.0.0.1';

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

/**
 * Resolve server configuration from explicit options first, then env vars.
 * Canonical port env is A3M_PORT (legacy PORT is honored as a fallback).
 */
export function resolveServerConfig(options: StartServerOptions = {}): ResolvedServerConfig {
  const port = options.port ?? parseInt(process.env.A3M_PORT || process.env.PORT || String(DEFAULT_PORT), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port: "${options.port ?? process.env.A3M_PORT ?? process.env.PORT}" — set A3M_PORT to an integer between 1 and 65535.`);
  }
  const host = options.host ?? (process.env.A3M_HOST || DEFAULT_HOST);
  return {
    port,
    host,
    apiKey: process.env.A3M_API_KEY || undefined,
    devMode: isTruthyEnv(process.env.A3M_DEV_MODE) || isTruthyEnv(process.env.A3M_ALLOW_INSECURE),
  };
}

/**
 * Resolve config, enforce the insecure-startup guard, and start listening.
 * Throws (does not exit) so programmatic callers can handle the failure.
 */
export function startServer(options: StartServerOptions = {}): http.Server {
  const config = resolveServerConfig(options);

  // createProxyServer() resolves its bind host from A3M_HOST via loadConfig(),
  // so publish an explicit host option into the environment first — otherwise
  // a programmatic host override would be silently ignored.
  if (options.host !== undefined) {
    process.env.A3M_HOST = options.host;
  }

  // Insecure-startup guard: never serve a non-loopback bind unauthenticated.
  // (createProxyServer() re-checks the same condition via assertSecureStartup.)
  if (!isLoopbackHost(config.host) && !config.apiKey && !config.devMode) {
    throw new Error(
      'Refusing to start: binding to "' + config.host + '" without an API key would expose ' +
      'this router unauthenticated to the network.\n' +
      '  Fix one of:\n' +
      '    - Set A3M_API_KEY=<secret> to require an API key on every request\n' +
      '    - Set A3M_HOST=127.0.0.1 to bind to loopback only\n' +
      '    - Set A3M_DEV_MODE=1 to bypass this guard (development only — do not use in production)'
    );
  }

  return createProxyServer(config.port);
}
