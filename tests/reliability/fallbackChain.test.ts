/**
 * P1-B reliability tests — health-aware fallback chain (proxyServer.ts).
 *
 * Mocked providers only (no network, no paid calls): the global fetch is
 * stubbed and provider/model routing is mocked. Verifies:
 *   - primary success; transient error -> retry then success;
 *   - permanent error (401) -> NO retry of the failing provider;
 *   - circuit-open provider is skipped;
 *   - fallback to a second provider succeeds (with the INTENDED model);
 *   - all providers down -> clean error;
 *   - health manager records the provider/model that ACTUALLY served;
 *   - the chain is deterministic and the actual provider is observable
 *     (returned mapping + logs).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProviderHealthManager } from '../../src/routing/providerHealth';
import { ProviderRetryHandler } from '../../src/routing/providerRetry';
import type { ModelMapping } from '../../src/server/modelMapper';

// ============================================================
// MODULE MOCKS (hoisted)
// ============================================================

const mocks = vi.hoisted(() => {
  const state = {
    providers: {} as Record<string, any>,
    resolveModelImpl: null as null | ((model: string, prompt?: string) => any),
    fetchImpl: null as null | ((url: string, init?: any) => Promise<Response>),
  };
  return state;
});

vi.mock('../../src/server/config', () => ({
  loadConfig: () => ({
    port: 8787,
    host: '127.0.0.1',
    apiKey: null,
    requestTimeoutMs: 2000,
    maxBodyBytes: 1_000_000,
    corsOrigins: [],
  }),
  assertSecureStartup: () => {},
  isLoopbackHost: () => true,
  isDevBypass: () => true,
  resolveCorsOrigin: () => '*',
}));

vi.mock('../../src/server/modelMapper', () => ({
  resolveModel: (model: string, prompt?: string) =>
    mocks.resolveModelImpl ? mocks.resolveModelImpl(model, prompt) : null,
  listAvailableModels: () => [],
}));

vi.mock('../../src/providers/providerConfig', () => ({
  getAvailableProviders: () => mocks.providers,
  getProviderCatalogSnapshot: () => ({}),
  registerProvider: vi.fn(),
  deregisterProvider: vi.fn(),
  healthCheck: vi.fn(),
}));

import { buildFallbackChain, callWithFallback } from '../../src/server/proxyServer';

// ============================================================
// FIXTURES
// ============================================================

const ALPHA_URL = 'http://alpha.test/v1/chat/completions';
const BETA_URL = 'http://beta.test/v1/chat/completions';

function mappingFor(providerId: string, model: string): ModelMapping {
  const p = mocks.providers[providerId];
  return {
    providerId,
    model,
    baseUrl: p ? p.baseUrl : '',
    apiKey: p ? p.apiKey : null,
    costPerK: { input: 0, output: 0 },
    type: p ? p.type : 'api',
  };
}

function jsonOk(payload: any): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function chatPayload(content: string, model: string): any {
  return {
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  };
}

function okResponse(content: string, model: string): Response {
  return jsonOk(chatPayload(content, model));
}

/** Standard retry handler for tests: fast bounded retries. */
function fastRetry(): ProviderRetryHandler {
  return new ProviderRetryHandler({
    alpha: {
      timeout: 1000,
      retry: { maxRetries: 2, initialDelayMs: 5, maxDelayMs: 30, backoffMultiplier: 2 },
      rateLimitRetries: 1,
    },
    beta: {
      timeout: 1000,
      retry: { maxRetries: 2, initialDelayMs: 5, maxDelayMs: 30, backoffMultiplier: 2 },
      rateLimitRetries: 1,
    },
  });
}

function installTwoProviders(): void {
  mocks.providers['alpha'] = {
    id: 'alpha',
    name: 'Alpha',
    type: 'api',
    baseUrl: ALPHA_URL,
    apiKey: 'k-alpha',
    priority: 10,
    models: ['model-a', 'model-a2'],
    costPerK: { input: 0, output: 0 },
  };
  mocks.providers['beta'] = {
    id: 'beta',
    name: 'Beta',
    type: 'api',
    baseUrl: BETA_URL,
    apiKey: 'k-beta',
    priority: 20,
    models: ['model-b', 'model-a'],
    costPerK: { input: 0, output: 0 },
  };
  mocks.resolveModelImpl = (model: string) => {
    if (model === 'model-a') return mappingFor('alpha', 'model-a');
    if (model === 'model-b') return mappingFor('beta', 'model-b');
    return null;
  };
}

interface FetchCall {
  url: string;
  body: any;
}

function installFetch(): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
    calls.push({ url: String(url), body: JSON.parse(init?.body || '{}') });
    if (!mocks.fetchImpl) throw new Error('no fetchImpl configured');
    return mocks.fetchImpl(String(url), init);
  }));
  return { calls };
}

function requestedModel(calls: FetchCall[], url: string): string {
  const call = calls.find((c) => c.url === url);
  return call ? call.body.model : '';
}

// ============================================================
// SETUP / TEARDOWN
// ============================================================

let health: ProviderHealthManager;

beforeEach(() => {
  installTwoProviders();
  health = new ProviderHealthManager();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ============================================================
// CHAIN BUILDING
// ============================================================

describe('buildFallbackChain', () => {
  it('puts the router nomination first and is deterministic', () => {
    installFetch();
    const chain1 = buildFallbackChain('model-a', 'hello', health);
    const chain2 = buildFallbackChain('model-a', 'hello', health);
    expect(chain1[0]).toEqual({ ...mappingFor('alpha', 'model-a') });
    expect(JSON.stringify(chain1.map((m) => `${m.providerId}/${m.model}`))).toBe(
      JSON.stringify(chain2.map((m) => `${m.providerId}/${m.model}`))
    );
    // Sweep includes the remaining credentialed provider.
    expect(chain1.map((m) => m.providerId)).toEqual(['alpha', 'beta']);
  });

  it('skips circuit-open providers', () => {
    installFetch();
    for (let i = 0; i < 3; i++) health.recordFailure('alpha/model-a', 'timeout');
    expect(health.isAvailable('alpha/model-a')).toBe(false);
    const chain = buildFallbackChain('model-a', 'hello', health);
    expect(chain.map((m) => m.providerId)).toEqual(['beta']);
  });

  it('uses the INTENDED model for each fallback provider (not blindly models[0])', () => {
    installFetch();
    // alpha is down; beta serves the requested model too (models: model-b, model-a).
    for (let i = 0; i < 3; i++) health.recordFailure('alpha/model-a', 'timeout');
    const chain = buildFallbackChain('model-a', 'hello', health);
    expect(chain).toEqual([{ ...mappingFor('beta', 'model-a') }]);
  });

  it('excludes providers without credentials', () => {
    installFetch();
    mocks.providers['keyless'] = {
      id: 'keyless', type: 'api', baseUrl: 'http://k.test', apiKey: null,
      priority: 5, models: ['model-a'],
    };
    const chain = buildFallbackChain('model-a', 'hello', health);
    expect(chain.some((m) => m.providerId === 'keyless')).toBe(false);
  });
});

// ============================================================
// callWithFallback
// ============================================================

describe('callWithFallback', () => {
  it('primary success — no fallback, health records the actual provider/model', async () => {
    const { calls } = installFetch();
    mocks.fetchImpl = async (url) =>
      url === ALPHA_URL ? okResponse('alpha answer', 'model-a') : new Response('{}', { status: 500 });

    const { result, mapping } = await callWithFallback(
      'model-a',
      [{ role: 'user', content: 'hi' }],
      {},
      'hi',
      { health, retry: fastRetry() }
    );

    expect(result.content).toBe('alpha answer');
    expect(mapping.providerId).toBe('alpha');
    expect(mapping.model).toBe('model-a');
    expect(calls).toHaveLength(1);
    expect(health.getHealth('alpha/model-a')!.lastSuccess).toBeGreaterThan(0);
  });

  it('transient 5xx -> retry the SAME provider, then success', async () => {
    const { calls } = installFetch();
    let alphaAttempts = 0;
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) {
        alphaAttempts++;
        if (alphaAttempts === 1) return new Response('{"error":{"message":"boom"}}', { status: 503 });
        return okResponse('recovered', 'model-a');
      }
      return new Response('{}', { status: 500 });
    };

    const { result, mapping } = await callWithFallback(
      'model-a', [{ role: 'user', content: 'hi' }], {}, 'hi',
      { health, retry: fastRetry() }
    );

    expect(result.content).toBe('recovered');
    expect(mapping.providerId).toBe('alpha');
    expect(alphaAttempts).toBe(2);
    expect(calls.filter((c) => c.url === BETA_URL)).toHaveLength(0);
  });

  it('permanent 401 -> NO retry of that provider, fallback to second provider succeeds', async () => {
    const { calls } = installFetch();
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) return new Response('{"error":{"message":"invalid api key"}}', { status: 401 });
      return okResponse('beta answer', 'model-a');
    };

    const { result, mapping } = await callWithFallback(
      'model-a', [{ role: 'user', content: 'hi' }], {}, 'hi',
      { health, retry: fastRetry() }
    );

    expect(result.content).toBe('beta answer');
    expect(mapping.providerId).toBe('beta');
    // alpha tried exactly once (401 is never retried), then beta served.
    expect(calls.filter((c) => c.url === ALPHA_URL)).toHaveLength(1);
    expect(calls.filter((c) => c.url === BETA_URL)).toHaveLength(1);
    // Intended model, not blindly beta's first configured model.
    expect(mapping.model).toBe('model-a');
  });

  it('429 with Retry-After -> waits the honoured delay, then succeeds', async () => {
    installFetch();
    let alphaAttempts = 0;
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) {
        alphaAttempts++;
        if (alphaAttempts === 1) {
          return new Response('{"error":{"message":"slow down"}}', {
            status: 429,
            headers: { 'retry-after': '1' },
          });
        }
        return okResponse('after rate limit', 'model-a');
      }
      return new Response('{}', { status: 500 });
    };

    const retry = new ProviderRetryHandler({
      alpha: {
        timeout: 1000,
        retry: { maxRetries: 2, initialDelayMs: 10, maxDelayMs: 30_000, backoffMultiplier: 2 },
        rateLimitRetries: 2,
      },
    });
    // (Retry-After delay honoured — asserted directly in retryPolicy.test.ts;
    // here we verify the request recovers on the same provider.)
    const { mapping } = await callWithFallback(
      'model-a', [{ role: 'user', content: 'hi' }], {}, 'hi',
      { health, retry }
    );
    expect(mapping.providerId).toBe('alpha');
    expect(alphaAttempts).toBe(2);
  });

  it('circuit-open provider is skipped — the fallback serves directly', async () => {
    const { calls } = installFetch();
    for (let i = 0; i < 3; i++) health.recordFailure('alpha/model-a', 'timeout');
    mocks.fetchImpl = async (url) =>
      url === BETA_URL ? okResponse('beta direct', 'model-a') : okResponse('should not happen', 'model-a');

    const { mapping } = await callWithFallback(
      'model-a', [{ role: 'user', content: 'hi' }], {}, 'hi',
      { health, retry: fastRetry() }
    );

    expect(mapping.providerId).toBe('beta');
    expect(calls.filter((c) => c.url === ALPHA_URL)).toHaveLength(0);
    // Health recorded success for the pair that ACTUALLY served.
    expect(health.getHealth('beta/model-a')!.lastSuccess).toBeGreaterThan(0);
  });

  it('all providers down -> clean error (no silent success)', async () => {
    installFetch();
    const retry = new ProviderRetryHandler({
      alpha: { timeout: 500, retry: { maxRetries: 0, initialDelayMs: 5, maxDelayMs: 10, backoffMultiplier: 1 }, rateLimitRetries: 0 },
      beta: { timeout: 500, retry: { maxRetries: 0, initialDelayMs: 5, maxDelayMs: 10, backoffMultiplier: 1 }, rateLimitRetries: 0 },
    });
    mocks.fetchImpl = async () => new Response('{"error":{"message":"upstream down"}}', { status: 500 });

    await expect(
      callWithFallback('model-a', [{ role: 'user', content: 'hi' }], {}, 'hi', { health, retry })
    ).rejects.toThrow(/500|All providers failed/);
  });

  it('empty 200 (dead key) falls through to a working provider', async () => {
    const { calls } = installFetch();
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) return okResponse('   ', 'model-a'); // blank content
      return okResponse('beta real', 'model-a');
    };

    const { result, mapping } = await callWithFallback(
      'model-a', [{ role: 'user', content: 'hi' }], {}, 'hi',
      { health, retry: fastRetry() }
    );

    expect(result.content).toBe('beta real');
    expect(mapping.providerId).toBe('beta');
    expect(calls.filter((c) => c.url === ALPHA_URL)).toHaveLength(1);
  });

  it('the actually-used provider is observable in the logs', async () => {
    installFetch();
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) return new Response('{"error":{"message":"invalid api key"}}', { status: 401 });
      return okResponse('beta answer', 'model-a');
    };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { mapping } = await callWithFallback(
      'model-a', [{ role: 'user', content: 'hi' }], {}, 'hi',
      { health, retry: fastRetry() }
    );

    const logged = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('provider=beta/model-a');
    expect(logged).toContain('(fallback)');
    expect(mapping.providerId).toBe('beta');
    logSpy.mockRestore();
  });

  it('health failures are recorded against the failing pair, not the first nominee', async () => {
    installFetch();
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) return new Response('{"error":{"message":"invalid api key"}}', { status: 401 });
      return okResponse('beta answer', 'model-a');
    };

    await callWithFallback(
      'model-a', [{ role: 'user', content: 'hi' }], {}, 'hi',
      { health, retry: fastRetry() }
    );

    expect(health.getHealth('alpha/model-a')!.consecutiveErrors).toBe(1);
    expect(health.getHealth('beta/model-a')!.lastSuccess).toBeGreaterThan(0);
  });
});
