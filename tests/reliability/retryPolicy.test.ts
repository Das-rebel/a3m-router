/**
 * P1-B reliability tests — retry policy (providerRetry.ts).
 *
 * Policy under test: ONLY transient failures (network errors, timeouts,
 * 5xx, 429) are retried; authentication (401/403), invalid requests
 * (400/404/422) and quota/account hard stops fail fast. 429 honours
 * Retry-After; ONE overall deadline bounds all attempts and backoff.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ProviderRetryHandler,
  ProviderHttpError,
  RetryConfig,
} from '../../src/routing/providerRetry';

// ============================================================
// HELPERS
// ============================================================

const FAST_CONFIG: RetryConfig = {
  maxRetries: 2,
  initialDelayMs: 5,
  maxDelayMs: 50,
  backoffMultiplier: 2,
};

function fastHandler(): ProviderRetryHandler {
  return new ProviderRetryHandler({
    alpha: { timeout: 500, retry: { ...FAST_CONFIG }, rateLimitRetries: 2 },
    beta: { timeout: 500, retry: { ...FAST_CONFIG }, rateLimitRetries: 2 },
  });
}

// ============================================================
// CLASSIFICATION
// ============================================================

describe('retry classification (isRetryableError)', () => {
  let handler: ProviderRetryHandler;
  beforeEach(() => {
    handler = fastHandler();
  });

  it('retries transient network codes', () => {
    expect(handler.isRetryableError({ code: 'ECONNRESET' })).toBe(true);
    expect(handler.isRetryableError({ code: 'ETIMEDOUT' })).toBe(true);
    expect(handler.isRetryableError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(handler.isRetryableError(new ProviderHttpError(503, 'upstream 503'))).toBe(true);
  });

  it('retries 5xx and 429 and 408 statuses', () => {
    expect(handler.isRetryableError(new ProviderHttpError(500, 'x'))).toBe(true);
    expect(handler.isRetryableError(new ProviderHttpError(502, 'x'))).toBe(true);
    expect(handler.isRetryableError(new ProviderHttpError(429, 'rate limited'))).toBe(true);
    expect(handler.isRetryableError(new ProviderHttpError(408, 'timeout'))).toBe(true);
  });

  it('NEVER retries 4xx client/auth errors', () => {
    expect(handler.isRetryableError(new ProviderHttpError(401, 'bad key'))).toBe(false);
    expect(handler.isRetryableError(new ProviderHttpError(403, 'forbidden'))).toBe(false);
    expect(handler.isRetryableError(new ProviderHttpError(400, 'bad request'))).toBe(false);
    expect(handler.isRetryableError(new ProviderHttpError(404, 'no model'))).toBe(false);
    expect(handler.isRetryableError(new ProviderHttpError(422, 'unprocessable'))).toBe(false);
    expect(handler.isRetryableError(new ProviderHttpError(402, 'payment required'))).toBe(false);
  });

  it('matches statuses NUMERICALLY — numeric substrings no longer misclassify', () => {
    // A status like 1500 or a message mentioning "5000 tokens" must not be
    // read as a retryable 500 (the old substring implementation did).
    expect(handler.isRetryableError({ status: 1500 })).toBe(false);
    expect(handler.isRetryableError({ message: 'quota counter reached 5000' })).toBe(false);
    // ...while a real 500 still retries.
    expect(handler.isRetryableError({ status: 500 })).toBe(true);
  });

  it('honours quota/account hard-stop patterns', () => {
    expect(handler.isRetryableError({ message: 'insufficient balance' })).toBe(false);
    expect(handler.isRetryableError({ message: 'invalid api key' })).toBe(false);
    expect(handler.isRetryableError({ message: 'quota exhausted' })).toBe(false);
  });

  it('treats upstream timeouts as retryable', () => {
    expect(handler.isRetryableError(new Error('Upstream request timed out after 5000ms'))).toBe(true);
  });
});

// ============================================================
// EXECUTION
// ============================================================

describe('executeWithRetry', () => {
  it('retries a transient failure then succeeds', async () => {
    const handler = fastHandler();
    const fn = vi.fn()
      .mockRejectedValueOnce(new ProviderHttpError(503, 'boom'))
      .mockRejectedValueOnce({ code: 'ECONNRESET' })
      .mockResolvedValue('recovered');

    const result = await handler.executeWithRetry('alpha', fn);
    expect(result).toBe('recovered');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry a permanent 401', async () => {
    const handler = fastHandler();
    const fn = vi.fn().mockRejectedValue(new ProviderHttpError(401, 'invalid api key'));

    await expect(handler.executeWithRetry('alpha', fn)).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry a 400 invalid request', async () => {
    const handler = fastHandler();
    const fn = vi.fn().mockRejectedValue(new ProviderHttpError(400, 'bad request'));

    await expect(handler.executeWithRetry('alpha', fn)).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('times out a hung attempt', async () => {
    const handler = fastHandler();
    const fn = vi.fn(() => new Promise(() => {})); // never settles
    await expect(
      handler.executeWithRetry('alpha', fn, { timeout: 20 })
    ).rejects.toThrow(/timed out/i);
  });

  it('enforces ONE overall deadline across attempts and backoff', async () => {
    const handler = new ProviderRetryHandler({
      alpha: {
        timeout: 500,
        retry: { maxRetries: 20, initialDelayMs: 200, maxDelayMs: 5000, backoffMultiplier: 1 },
        rateLimitRetries: 20,
      },
    });
    const fn = vi.fn().mockRejectedValue({ code: 'ECONNRESET' });
    const started = Date.now();

    await expect(
      handler.executeWithRetry('alpha', fn, { deadline: Date.now() + 300 })
    ).rejects.toThrow();

    const elapsed = Date.now() - started;
    // Bounded by the deadline (not by 20 retries × 200ms backoff).
    expect(elapsed).toBeLessThan(2000);
    expect(fn.mock.calls.length).toBeLessThan(20);
  });

  it('surfaces the last error when the deadline expires before the first retry', async () => {
    const handler = new ProviderRetryHandler({
      alpha: {
        timeout: 100,
        retry: { maxRetries: 5, initialDelayMs: 10_000, maxDelayMs: 10_000, backoffMultiplier: 1 },
        rateLimitRetries: 5,
      },
    });
    const fn = vi.fn().mockRejectedValue(new ProviderHttpError(503, 'still down'));

    await expect(
      handler.executeWithRetry('alpha', fn, { deadline: Date.now() + 100 })
    ).rejects.toThrow(/still down/);
    // No pointlessly-slept retry: one attempt only.
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

// ============================================================
// 429 + RETRY-AFTER
// ============================================================

describe('429 rate limiting with Retry-After', () => {
  it('uses the Retry-After header verbatim (no jitter on the honour path)', () => {
    const handler = fastHandler();
    const config: RetryConfig = { ...FAST_CONFIG, maxDelayMs: 30_000 };
    const err = new ProviderHttpError(429, 'rate limited', { 'retry-after': '7' });
    expect(handler.calculateBackoffDelay(0, config, err)).toBe(7000);
  });

  it('accepts a date-form Retry-After header', () => {
    const handler = fastHandler();
    const config: RetryConfig = { ...FAST_CONFIG, maxDelayMs: 30_000 };
    const inTwoSeconds = new Date(Date.now() + 2000).toUTCString();
    const err = new ProviderHttpError(429, 'rate limited', { 'retry-after': inTwoSeconds });
    const delay = handler.calculateBackoffDelay(0, config, err);
    // toUTCString has second precision — the parsed delta can lose up to 1s.
    expect(delay).toBeGreaterThan(900);
    expect(delay).toBeLessThanOrEqual(2000);
  });

  it('honours Retry-After in a real retry sequence', async () => {
    const handler = new ProviderRetryHandler({
      alpha: {
        timeout: 500,
        retry: { maxRetries: 2, initialDelayMs: 100, maxDelayMs: 30_000, backoffMultiplier: 2 },
        rateLimitRetries: 2,
      },
    });
    const fn = vi.fn()
      .mockRejectedValueOnce(new ProviderHttpError(429, 'slow down', { 'retry-after': '1' }))
      .mockResolvedValue('ok after rate limit');
    const onRetry = vi.fn();

    const result = await handler.executeWithRetry('alpha', fn, { onRetry });
    expect(result).toBe('ok after rate limit');
    expect(onRetry).toHaveBeenCalledTimes(1);
    // Exactly the honoured Retry-After delay (1s), not the 100ms backoff base.
    expect(onRetry.mock.calls[0][2]).toBe(1000);
  });
});

// ============================================================
// STRUCTURED UPSTREAM ERRORS
// ============================================================

describe('ProviderHttpError', () => {
  it('carries status and headers for policy classification', () => {
    const err = new ProviderHttpError(429, 'slow down', { 'retry-after': '3' });
    expect(err.status).toBe(429);
    expect(err.headers['retry-after']).toBe('3');
    expect(err.name).toBe('ProviderHttpError');
  });
});
