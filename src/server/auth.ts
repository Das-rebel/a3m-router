/**
 * A3M Router - Gateway Authentication
 *
 * Bearer/x-api-key auth for protected gateway routes.
 *
 * Key comparison is constant-time via `crypto.timingSafeEqual` on UTF-8
 * buffers. When lengths differ, one dummy comparison on the presented buffer
 * keeps the work dependent only on the presented value's length (never on the
 * configured secret), then returns false. No password hashing is involved:
 * this is a comparison primitive, not a password verifier.
 * No authorization response or log line ever contains the configured key,
 * a hash of it, or the presented value.
 */

import * as crypto from 'crypto';
import type { IncomingMessage } from 'http';
import { GatewayConfig, isDevBypass, isLoopbackHost } from './config';

// ============================================================
// TYPES
// ============================================================

export interface AuthorizationResult {
  ok: boolean;
  /** HTTP status when ok === false (always 401 today). */
  status?: number;
  /** Operator-safe message; never echoes key material. */
  message?: string;
}

// ============================================================
// HELPERS
// ============================================================

/**
 * Constant-time string equality for secrets of arbitrary length.
 *
 * - Equal lengths: `crypto.timingSafeEqual` compares every byte.
 * - Different lengths: one dummy comparison on the presented buffer keeps the
 *   work dependent only on the presented value's length, then returns false.
 *   (No information about the configured secret's length is leaked.)
 *
 * No hashing is performed (previously SHA-256 was used only to equalise
 * lengths, which CodeQL flagged as an insufficient password hash).
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    if (bufA.length > 0) crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extract the presented API key from `Authorization: Bearer <key>`
 * or the `x-api-key` header. Returns null when neither is present.
 */
export function extractApiKey(req: IncomingMessage): string | null {
  const headers = req.headers || {};

  const authHeader = headers['authorization'];
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim() !== '') return match[1].trim();
  }

  const xApiKey = headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim() !== '') return xApiKey.trim();

  return null;
}

// ============================================================
// AUTHORIZATION
// ============================================================

/**
 * Authorize a request against the gateway config.
 *
 * Rules:
 *  - API key configured  => required on every protected route.
 *  - A3M_REQUIRE_AUTH=true with no key configured => always deny
 *    (assertSecureStartup already refuses this at boot).
 *  - A3M_REQUIRE_AUTH=false => auth disabled (operator override).
 *  - No key configured (default) => allowed only for local development:
 *    loopback bind or explicit dev-mode. Non-loopback binds without a key
 *    are rejected at startup by assertSecureStartup; deny here regardless.
 */
export function authorizeRequest(req: IncomingMessage, cfg: GatewayConfig): AuthorizationResult {
  if (cfg.apiKey) {
    const presented = extractApiKey(req);
    if (!presented) {
      return {
        ok: false,
        status: 401,
        message: 'Missing API key. Provide it via the "Authorization: Bearer <key>" header or the "x-api-key" header.',
      };
    }
    if (!constantTimeEqual(presented, cfg.apiKey)) {
      return { ok: false, status: 401, message: 'Invalid API key.' };
    }
    return { ok: true };
  }

  if (cfg.requireAuth === true) {
    return { ok: false, status: 401, message: 'Authentication is required but no API key is configured on the gateway. Set A3M_API_KEY.' };
  }
  if (cfg.requireAuth === false) {
    return { ok: true };
  }

  if (isLoopbackHost(cfg.host) || isDevBypass(cfg)) {
    return { ok: true };
  }
  return { ok: false, status: 401, message: 'Authentication is not configured on this gateway. Set A3M_API_KEY.' };
}
