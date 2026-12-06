/**
 * P1-B reliability tests — streaming parity (proxyServer.ts).
 *
 * Mocked providers only. Verifies the streaming path shares provider
 * eligibility/retry/health policy with the non-streaming path, and that an
 * upstream failure is NEVER turned into a normal assistant content chunk:
 *   - before headers: structured JSON error (same shape as non-streaming);
 *   - after the stream started: documented SSE error event + [DONE].
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { upstreamAbortRegistry, fetchWithGuards } from '../../src/server/router';
import { ProviderHealthManager } from '../../src/routing/providerHealth';
import { ProviderRetryHandler } from '../../src/routing/providerRetry';
import type { ModelMapping } from '../../src/server/modelMapper';

// ============================================================
// MODULE MOCKS (hoisted) — same provider topology as fallbackChain.test.ts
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

import { streamProviderResponse, sseErrorPayload } from '../../src/server/proxyServer';

// ============================================================
// FIXTURES
// ============================================================

const ALPHA_URL = 'http://alpha.test/v1/chat/completions';
const BETA_URL = 'http://beta.test/v1/chat/completions';
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
};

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

function installTwoProviders(): void {
  mocks.providers['alpha'] = {
    id: 'alpha', type: 'api', baseUrl: ALPHA_URL, apiKey: 'k-alpha',
    priority: 10, models: ['model-a'], costPerK: { input: 0, output: 0 },
  };
  mocks.providers['beta'] = {
    id: 'beta', type: 'api', baseUrl: BETA_URL, apiKey: 'k-beta',
    priority: 20, models: ['model-b'], costPerK: { input: 0, output: 0 },
  };
  mocks.resolveModelImpl = (model: string) => {
    if (model === 'model-a') return mappingFor('alpha', 'model-a');
    if (model === 'model-b') return mappingFor('beta', 'model-b');
    return null;
  };
}

function sseResponse(frames: string[], errorAfter?: Error): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      if (errorAfter) {
        // Error asynchronously so the already-queued frames flush to the
        // reader first — error() discards queued chunks, and a real network
        // failure also only surfaces after delivered data.
        setTimeout(() => controller.error(errorAfter), 5);
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

function contentFrame(text: string): string {
  return `data: ${JSON.stringify({
    id: 'up-1',
    object: 'chat.completion.chunk',
    model: 'model-a',
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  })}\n\n`;
}

function fastRetry(): ProviderRetryHandler {
  const cfg = (id: string) => ({
    [id]: {
      timeout: 1000,
      retry: { maxRetries: 1, initialDelayMs: 5, maxDelayMs: 20, backoffMultiplier: 2 },
      rateLimitRetries: 1,
    },
  });
  return new ProviderRetryHandler({ ...cfg('alpha'), ...cfg('beta') });
}

/** Minimal ServerResponse stand-in that records every write. */
function makeFakeRes() {
  const res: any = {
    headersSent: false,
    writableEnded: false,
    ended: false,
    writes: [] as string[],
    statusCode: 0,
  };
  res.writeHead = (status: number, _headers?: any) => {
    res.statusCode = status;
    res.headersSent = true;
    return res;
  };
  res.write = (chunk: any) => {
    res.writes.push(String(chunk));
    return true;
  };
  res.end = (chunk?: any) => {
    if (chunk !== undefined) res.writes.push(String(chunk));
    res.ended = true;
    return res;
  };
  return res;
}

function parseSseData(writes: string[]): any[] {
  return writes
    .join('')
    .split('\n\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)));
}

interface FetchCall { url: string; body: any }

function installFetch(): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
    calls.push({ url: String(url), body: JSON.parse(init?.body || '{}') });
    if (!mocks.fetchImpl) throw new Error('no fetchImpl configured');
    return mocks.fetchImpl(String(url), init);
  }));
  return { calls };
}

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
// STREAM SUCCESS
// ============================================================

describe('streamProviderResponse — success', () => {
  it('relays content chunks and terminates with [DONE]; returns the actual mapping', async () => {
    const { calls } = installFetch();
    mocks.fetchImpl = async (url) =>
      url === ALPHA_URL
        ? sseResponse([contentFrame('hello '), contentFrame('world')])
        : sseResponse([contentFrame('wrong provider')]);

    const res = makeFakeRes();
    const used = await streamProviderResponse(
      res, mappingFor('alpha', 'model-a'), [{ role: 'user', content: 'hi' }], {}, 'req-1',
      { health, retry: fastRetry() }
    );

    expect(used).toEqual(mappingFor('alpha', 'model-a'));
    expect(res.headersSent).toBe(true);
    expect(res.ended).toBe(true);
    const events = parseSseData(res.writes);
    const text = events.map((e) => e.choices?.[0]?.delta?.content || '').join('');
    expect(text).toBe('hello world');
    expect(res.writes.some((w) => w.includes('data: [DONE]'))).toBe(true);
    expect(res.writes.some((w) => w.includes('"error"'))).toBe(false);
    expect(calls).toHaveLength(1);
    expect(health.getHealth('alpha/model-a')!.lastSuccess).toBeGreaterThan(0);
  });

  it('falls through to the second provider when the first fails BEFORE headers', async () => {
    const { calls } = installFetch();
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) return new Response('{"error":{"message":"upstream exploded"}}', { status: 500 });
      return sseResponse([contentFrame('beta stream')]);
    };

    const res = makeFakeRes();
    const used = await streamProviderResponse(
      res, mappingFor('alpha', 'model-a'), [{ role: 'user', content: 'hi' }], {}, 'req-2',
      { health, retry: fastRetry() }
    );

    expect(used).toEqual(mappingFor('beta', 'model-b'));
    const text = parseSseData(res.writes).map((e) => e.choices?.[0]?.delta?.content || '').join('');
    expect(text).toBe('beta stream');
    // alpha tried once (no retry beyond policy), beta once.
    expect(calls.filter((c) => c.url === ALPHA_URL).length).toBeGreaterThanOrEqual(1);
    expect(calls.filter((c) => c.url === BETA_URL)).toHaveLength(1);
    expect(health.getHealth('beta/model-b')!.lastSuccess).toBeGreaterThan(0);
  });

  it('retries a transient connect failure on the SAME provider then succeeds', async () => {
    const { calls } = installFetch();
    let alphaAttempts = 0;
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) {
        alphaAttempts++;
        if (alphaAttempts === 1) return new Response('bad gateway', { status: 502 });
        return sseResponse([contentFrame('recovered stream')]);
      }
      throw new Error('beta must not be reached');
    };

    const res = makeFakeRes();
    const used = await streamProviderResponse(
      res, mappingFor('alpha', 'model-a'), [{ role: 'user', content: 'hi' }], {}, 'req-3',
      { health, retry: fastRetry() }
    );

    expect(used).toEqual(mappingFor('alpha', 'model-a'));
    expect(alphaAttempts).toBe(2);
    const text = parseSseData(res.writes).map((e) => e.choices?.[0]?.delta?.content || '').join('');
    expect(text).toBe('recovered stream');
  });
});

// ============================================================
// STREAM FAILURE SEMANTICS
// ============================================================

describe('streamProviderResponse — failure semantics', () => {
  it('all providers fail BEFORE headers -> structured JSON error, no SSE headers, no fake content', async () => {
    installFetch();
    mocks.fetchImpl = async () =>
      new Response('{"error":{"message":"upstream exploded"}}', { status: 500 });

    const res = makeFakeRes();
    const used = await streamProviderResponse(
      res, mappingFor('alpha', 'model-a'), [{ role: 'user', content: 'hi' }], {}, 'req-4',
      { health, retry: fastRetry() }
    );

    expect(used).toBeNull();
    // A normal structured JSON error response, exactly like non-streaming.
    const allWrites = res.writes.join('');
    expect(allWrites).toContain('"error"');
    expect(allWrites).toContain('upstream_error');
    // NEVER a fake assistant content chunk containing "Error:".
    expect(allWrites).not.toContain('"choices"');
    expect(allWrites).not.toContain('Error:');
    expect(res.ended).toBe(true);
    // Health recorded the failures against both candidates.
    expect(health.getHealth('alpha/model-a')!.consecutiveErrors).toBeGreaterThan(0);
    expect(health.getHealth('beta/model-b')!.consecutiveErrors).toBeGreaterThan(0);
  });

  it('mid-stream interruption -> documented SSE error event + [DONE], NEVER a content chunk', async () => {
    installFetch();
    mocks.fetchImpl = async (url) => {
      if (url === ALPHA_URL) {
        return sseResponse([contentFrame('partial ')], new Error('stream exploded'));
      }
      return sseResponse([contentFrame('wrong')]);
    };

    const res = makeFakeRes();
    const used = await streamProviderResponse(
      res, mappingFor('alpha', 'model-a'), [{ role: 'user', content: 'hi' }], {}, 'req-5',
      { health, retry: fastRetry() }
    );

    expect(used).toBeNull();
    const events = parseSseData(res.writes);
    const errorEvent = events.find((e) => e.error);
    expect(errorEvent).toBeDefined();
    expect(errorEvent.error.type).toBe('upstream_error');
    expect(errorEvent.error.message).toContain('stream exploded');
    expect(res.writes[res.writes.length - 1]).toBe('data: [DONE]\n\n');
    // No fake assistant content chunks around the failure.
    const errorContents = res.writes.filter((w) => /Error:|Stream error:/.test(w));
    expect(errorContents).toHaveLength(0);
    // The partial content that DID arrive before the failure is still there.
    expect(parseSseData(res.writes).some((e) => e.choices?.[0]?.delta?.content === 'partial ')).toBe(true);
    expect(res.ended).toBe(true);
    expect(health.getHealth('alpha/model-a')!.consecutiveErrors).toBeGreaterThan(0);
  });

  it('upstream 500 never becomes a content chunk containing "Error:" (regression)', async () => {
    installFetch();
    mocks.fetchImpl = async () =>
      new Response('Internal Server Error', { status: 500 });

    const res = makeFakeRes();
    await streamProviderResponse(
      res, mappingFor('alpha', 'model-a'), [{ role: 'user', content: 'hi' }], {}, 'req-6',
      { health, retry: fastRetry() }
    );

    const all = res.writes.join('');
    expect(all).not.toContain('"choices"');
    expect(all).not.toContain('Error:');
  });

  it('client disconnect before the upstream call -> throws, no further upstream spend', async () => {
    const { calls } = installFetch();
    mocks.fetchImpl = async () => {
      throw new Error('Client disconnected before the upstream request was made');
    };

    const res = makeFakeRes();
    await expect(
      streamProviderResponse(
        res, mappingFor('alpha', 'model-a'), [{ role: 'user', content: 'hi' }], {}, 'req-7',
        { health, retry: fastRetry() }
      )
    ).rejects.toThrow(/Client disconnected/);
    // Only ONE candidate attempted — no fallback spend after the client left.
    expect(calls).toHaveLength(1);
  });
});

// ============================================================
// SSE ERROR PAYLOAD CONTRACT
// ============================================================

describe('sseErrorPayload', () => {
  it('exposes a documented error event shape (no choices field)', () => {
    const payload = sseErrorPayload('req-8', 'model-a', 'upstream down', 504);
    expect(payload.id).toBe('req-8');
    expect(payload.object).toBe('chat.completion.chunk');
    expect(payload.model).toBe('model-a');
    expect((payload as any).error).toEqual({ message: 'upstream down', type: 'upstream_error', code: 504 });
    expect((payload as any).choices).toBeUndefined();
  });
});

// ============================================================
// CLIENT DISCONNECT -> UPSTREAM ABORTED (fetchWithGuards wiring)
// ============================================================

describe('client disconnect aborts the upstream call', () => {
  it('aborts registered controllers when the client disconnects', async () => {
    const seenSignals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn((_url: any, init: any) => {
      seenSignals.push(init.signal);
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(new Error('The operation was aborted'))
        );
      });
    }));

    const abortState = { controllers: new Set<AbortController>(), disconnected: false };
    await upstreamAbortRegistry.run(abortState, async () => {
      const pending = fetchWithGuards(ALPHA_URL, { method: 'POST' });
      // Client disconnects mid-flight: the router aborts every registered controller.
      abortState.disconnected = true;
      for (const controller of abortState.controllers) controller.abort();
      await expect(pending).rejects.toThrow(/aborted/i);
    });

    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0].aborted).toBe(true);
  });

  it('refuses to start new upstream calls after a disconnect', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const abortState = { controllers: new Set<AbortController>(), disconnected: true };
    await upstreamAbortRegistry.run(abortState, async () => {
      await expect(fetchWithGuards(ALPHA_URL, { method: 'POST' })).rejects.toThrow(/Client disconnected/);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
