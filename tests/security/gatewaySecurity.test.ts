/**
 * Gateway security tests: auth, body limits, payload validation,
 * upstream timeout/disconnect handling, CORS policy, and startup checks.
 *
 * All upstream provider traffic is intercepted via a stubbed global fetch —
 * no network, no live provider calls.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { PassThrough } from 'stream';

import {
  createProxyServer,
  readBodyLimited,
  HttpBodyError,
  validateChatRequest,
  validateCompletionRequest,
  constantTimeEqual,
} from '../../src/server/proxyServer';
import { assertSecureStartup, loadConfig } from '../../src/server/config';
import { getActiveRequests } from '../../src/server/metrics';
import {
  getAvailableProviders,
  registerProvider,
  deregisterProvider,
} from '../../src/providers/providerConfig';

// ============================================================
// CONSTANTS + ENV HELPERS
// ============================================================

const GATEWAY_KEY = 'a3m-gw-test-key-12345';
const WRONG_KEY = 'not-the-right-key';
const TEST_PROVIDER_ID = 'sec-test-provider';
const UPSTREAM_URL = 'http://sec-upstream.invalid/v1/chat/completions';

/** Env vars this suite owns (scrubbed before each test, restored after). */
function isOwnedEnv(key: string): boolean {
  return key.startsWith('A3M_') || key === 'PORT' || key.endsWith('_API_KEY') || key.endsWith('_API_TOKEN');
}
const ENV_SNAPSHOT: Record<string, string | undefined> = {};
for (const key of Object.keys(process.env)) {
  if (isOwnedEnv(key)) ENV_SNAPSHOT[key] = process.env[key];
}

function scrubEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (isOwnedEnv(key)) delete process.env[key];
  }
}

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (isOwnedEnv(key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ENV_SNAPSHOT)) {
    if (value !== undefined) process.env[key] = value;
  }
}

const CHAT_BODY = JSON.stringify({
  model: `${TEST_PROVIDER_ID}/sec-model`,
  messages: [{ role: 'user', content: 'ping' }],
  temperature: 0.5,
  max_tokens: 32,
});

function upstreamChatPayload(): Response {
  return new Response(
    JSON.stringify({
      id: 'mock-1',
      object: 'chat.completion',
      model: 'sec-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

// ============================================================
// SERVER + REQUEST HELPERS
// ============================================================

const servers: http.Server[] = [];

async function startServer(env: Record<string, string>): Promise<{ server: http.Server; port: number }> {
  Object.assign(process.env, env);
  const server = createProxyServer(0); // port 0 = ephemeral
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { server, port };
}

interface SimpleResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  opts: { path: string; method?: string; headers?: Record<string, string>; body?: string }
): Promise<SimpleResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: opts.path,
        method: opts.method || 'GET',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function waitFor(cond: () => boolean, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A fetch mock whose promise never settles until its abort signal fires. */
function makeHangingFetch(record: Array<{ url: string | undefined; signal: AbortSignal }>) {
  return vi.fn((_url: any, init: any) => {
    record.push({ url: _url, signal: init.signal });
    return new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('The operation was aborted')));
    });
  });
}

// ============================================================
// FIXTURES
// ============================================================

beforeAll(() => {
  // Load (and then remove) any machine-level providers so tests are
  // deterministic and can never reach a real provider.
  const available = getAvailableProviders();
  for (const id of Object.keys(available)) deregisterProvider(id);
  registerProvider(TEST_PROVIDER_ID, {
    name: 'Security Test Provider',
    baseUrl: UPSTREAM_URL,
    apiKeyEnv: '',
    apiKey: 'sk-test-provider',
    models: ['sec-model'],
    type: 'api',
    format: 'openai',
    priority: 1,
  });
});

afterAll(() => {
  deregisterProvider(TEST_PROVIDER_ID);
});

beforeEach(() => {
  scrubEnv();
  vi.stubGlobal('fetch', vi.fn(async () => upstreamChatPayload()));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  restoreEnv();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ============================================================
// AUTH
// ============================================================

describe('gateway auth', () => {
  it('rejects a missing key on a protected route with 401 + OpenAI error body', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, { path: '/v1/chat/completions', method: 'POST', body: CHAT_BODY });

    expect(res.status).toBe(401);
    const parsed = JSON.parse(res.body);
    expect(parsed.error).toBeDefined();
    expect(parsed.error.type).toBe('invalid_request_error');
    expect(parsed.error.message).toMatch(/missing api key/i);
    expect(res.body).not.toContain(GATEWAY_KEY);
  });

  it('accepts a valid Bearer key and reaches the mocked upstream', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: `Bearer ${GATEWAY_KEY}`, 'Content-Type': 'application/json' },
      body: CHAT_BODY,
    });

    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body);
    expect(parsed.choices[0].message.content).toBe('pong');
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      UPSTREAM_URL,
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('accepts the key via the x-api-key header', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'x-api-key': GATEWAY_KEY },
      body: CHAT_BODY,
    });
    expect(res.status).toBe(200);
  });

  it('rejects an invalid key with 401 and never echoes the presented key', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: `Bearer ${WRONG_KEY}` },
      body: CHAT_BODY,
    });

    expect(res.status).toBe(401);
    const parsed = JSON.parse(res.body);
    expect(parsed.error.message).toMatch(/invalid api key/i);
    expect(res.body).not.toContain(WRONG_KEY);
    expect(res.body).not.toContain(GATEWAY_KEY);
  });

  it('/metrics is protected; /health is public; /v1/models is protected', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });

    const metricsNoKey = await request(port, { path: '/metrics' });
    expect(metricsNoKey.status).toBe(401);

    const metricsWithKey = await request(port, { path: '/metrics', headers: { 'x-api-key': GATEWAY_KEY } });
    expect(metricsWithKey.status).toBe(200);

    const healthNoKey = await request(port, { path: '/health' });
    expect(healthNoKey.status).toBe(200);

    const modelsNoKey = await request(port, { path: '/v1/models' });
    expect(modelsNoKey.status).toBe(401);

    const modelsWithKey = await request(port, { path: '/v1/models', headers: { 'x-api-key': GATEWAY_KEY } });
    expect(modelsWithKey.status).toBe(200);
  });

  it('loopback bind with no key allows local development', async () => {
    const { port } = await startServer({}); // no A3M_API_KEY, default host 127.0.0.1
    const res = await request(port, { path: '/v1/chat/completions', method: 'POST', body: CHAT_BODY });
    expect(res.status).toBe(200);
  });

  it('non-loopback bind with no key and dev-mode off refuses to start', () => {
    scrubEnv();
    process.env.A3M_HOST = '0.0.0.0';
    expect(() => createProxyServer(0)).toThrow(/A3M_API_KEY/);
  });

  it('non-loopback bind with no key is allowed when dev-mode is explicitly enabled', async () => {
    const { port } = await startServer({ A3M_HOST: '0.0.0.0', A3M_DEV_MODE: 'true' });
    const health = await request(port, { path: '/health' });
    expect(health.status).toBe(200);
  });

  it('binds to the configured host (A3M_HOST), not all interfaces', async () => {
    const { server } = await startServer({ A3M_HOST: '127.0.0.1', A3M_API_KEY: GATEWAY_KEY });
    expect((server.address() as AddressInfo).address).toBe('127.0.0.1');
  });

  it('A3M_REQUIRE_AUTH=true without a configured key refuses to start', () => {
    scrubEnv();
    process.env.A3M_REQUIRE_AUTH = 'true';
    expect(() => assertSecureStartup(loadConfig())).toThrow(/A3M_API_KEY/);
  });

  it('constantTimeEqual compares without length leaks', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
  });
});

// ============================================================
// BODY SIZE LIMIT
// ============================================================

describe('body size limit', () => {
  it('rejects an oversized body with 413 + structured error (content-length path)', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY, A3M_MAX_BODY_BYTES: '64' });
    const bigBody = JSON.stringify({
      model: `${TEST_PROVIDER_ID}/sec-model`,
      messages: [{ role: 'user', content: 'x'.repeat(500) }],
    });
    const res = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: `Bearer ${GATEWAY_KEY}`, 'Content-Type': 'application/json' },
      body: bigBody,
    });

    expect(res.status).toBe(413);
    const parsed = JSON.parse(res.body);
    expect(parsed.error.type).toBe('invalid_request_error');
    expect(parsed.error.message).toMatch(/maximum allowed size/);
  });

  it('readBodyLimited rejects while streaming past the limit (no content-length)', async () => {
    const stream = new PassThrough();
    (stream as any).headers = {};
    setTimeout(() => {
      stream.write(Buffer.alloc(80, 'a'));
      stream.write(Buffer.alloc(80, 'b'));
    }, 10);
    await expect(readBodyLimited(stream as unknown as http.IncomingMessage, 100)).rejects.toMatchObject({
      status: 413,
    });
  });

  it('readBodyLimited resolves a body under the limit', async () => {
    const stream = new PassThrough();
    (stream as any).headers = {};
    setTimeout(() => {
      stream.write(Buffer.from('hello'));
      stream.end();
    }, 10);
    const body = await readBodyLimited(stream as unknown as http.IncomingMessage, 100);
    expect(body.toString('utf8')).toBe('hello');
  });

  it('readBodyLimited rejects immediately when content-length exceeds the limit', () => {
    const fakeReq = { headers: { 'content-length': '1000' } } as unknown as http.IncomingMessage;
    expect(() => readBodyLimited(fakeReq, 100)).toThrow(HttpBodyError);
  });
});

// ============================================================
// PAYLOAD VALIDATION
// ============================================================

describe('payload validation', () => {
  it('rejects a bad role with 400', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: `Bearer ${GATEWAY_KEY}` },
      body: JSON.stringify({
        model: `${TEST_PROVIDER_ID}/sec-model`,
        messages: [{ role: 'wizard', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.message).toMatch(/role/);
  });

  it('rejects a non-numeric temperature with 400', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: `Bearer ${GATEWAY_KEY}` },
      body: JSON.stringify({
        model: `${TEST_PROVIDER_ID}/sec-model`,
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 'hot',
      }),
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.message).toMatch(/temperature/);
  });

  it('rejects empty messages, non-boolean stream, and invalid JSON with 400', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const headers = { Authorization: `Bearer ${GATEWAY_KEY}` };

    const emptyMessages = await request(port, {
      path: '/v1/chat/completions', method: 'POST', headers,
      body: JSON.stringify({ model: 'sec-model', messages: [] }),
    });
    expect(emptyMessages.status).toBe(400);

    const badStream = await request(port, {
      path: '/v1/chat/completions', method: 'POST', headers,
      body: JSON.stringify({
        model: 'sec-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream: 'yes',
      }),
    });
    expect(badStream.status).toBe(400);
    expect(JSON.parse(badStream.body).error.message).toMatch(/stream/);

    const badJson = await request(port, {
      path: '/v1/chat/completions', method: 'POST', headers, body: '{not json',
    });
    expect(badJson.status).toBe(400);
    expect(JSON.parse(badJson.body).error.message).toMatch(/Invalid JSON/);
  });

  it('validates completion payloads (prompt + numeric ranges)', () => {
    expect(validateCompletionRequest({ prompt: 'hi' })).toBeNull();
    expect(validateCompletionRequest({ prompt: ['a', 'b'] })).toBeNull();
    expect(validateCompletionRequest({ prompt: [] })).toMatch(/prompt/);
    expect(validateCompletionRequest({ prompt: 42 })).toMatch(/prompt/);
    expect(validateCompletionRequest({ prompt: 'hi', temperature: 5 })).toMatch(/temperature/);
    expect(validateCompletionRequest({ prompt: 'hi', max_tokens: 1.5 })).toMatch(/max_tokens/);

    expect(validateChatRequest({ messages: [{ role: 'user', content: 'x' }] })).toBeNull();
    expect(validateChatRequest({ messages: [{ role: 'user', content: 7 }] })).toMatch(/content/);
    expect(validateChatRequest({ messages: 'nope' })).toMatch(/messages/);
  });
});

// ============================================================
// UPSTREAM TIMEOUT + CLIENT DISCONNECT
// ============================================================

describe('upstream timeout and client disconnect', () => {
  it('upstream timeout returns an error and the active-request counter returns to baseline', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: any, init: any) => new Promise<Response>((_resolve, reject) => {
        signals.push(init.signal);
        init.signal.addEventListener('abort', () => reject(new Error('The operation was aborted')));
      }))
    );

    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY, A3M_REQUEST_TIMEOUT_MS: '250' });
    const res = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: `Bearer ${GATEWAY_KEY}` },
      body: CHAT_BODY,
    });

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(JSON.parse(res.body).error.message).toMatch(/timed out/i);
    await waitFor(() => getActiveRequests() === 0, 3000, 'active-request counter back to baseline');
    expect(getActiveRequests()).toBe(0);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
  }, 15000);

  it('client disconnect aborts the upstream call and the counter returns to baseline', async () => {
    const seen: Array<{ url: string | undefined; signal: AbortSignal }> = [];
    vi.stubGlobal('fetch', makeHangingFetch(seen));

    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY, A3M_REQUEST_TIMEOUT_MS: '30000' });

    const done = new Promise<void>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { Authorization: `Bearer ${GATEWAY_KEY}`, 'Content-Type': 'application/json' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve());
          res.on('error', () => resolve());
        }
      );
      req.on('socket', (socket) => {
        // Once the gateway reached the (mocked) upstream, kill the client.
        void waitFor(() => seen.length > 0, 5000, 'upstream fetch reached').then(() => socket.destroy());
      });
      req.on('error', () => resolve());
      req.write(CHAT_BODY);
      req.end();
    });

    await waitFor(() => seen.length > 0, 5000, 'upstream fetch reached');
    await waitFor(() => seen[0].signal.aborted, 5000, 'upstream aborted on client disconnect');
    await Promise.race([done, new Promise((r) => setTimeout(r, 3000))]);
    await waitFor(() => getActiveRequests() === 0, 5000, 'active-request counter back to baseline');
    expect(getActiveRequests()).toBe(0);
  }, 15000);
});

// ============================================================
// EMBEDDINGS ENDPOINT HARDENING
// ============================================================

describe('embeddings endpoint hardening', () => {
  it('rejects an oversized embeddings body with 413 before any upstream call', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY, A3M_MAX_BODY_BYTES: '64' });
    const fetchMock = vi.mocked(fetch);
    const res = await request(port, {
      path: '/v1/embeddings',
      method: 'POST',
      headers: { Authorization: `Bearer ${GATEWAY_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'x'.repeat(500) }),
    });

    expect(res.status).toBe(413);
    const parsed = JSON.parse(res.body);
    expect(parsed.error.type).toBe('invalid_request_error');
    expect(parsed.error.message).toMatch(/maximum allowed size/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('embeddings upstream fetch is guarded: timeout aborts it, error returned, counter restored', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: any, init: any) => new Promise<Response>((_resolve, reject) => {
        signals.push(init.signal);
        init.signal.addEventListener('abort', () => reject(new Error('The operation was aborted')));
      }))
    );

    // getEmbeddingsProvider() only selects known provider ids — register an
    // openai-shaped one so the request reaches the (mocked) upstream.
    registerProvider('openai', {
      name: 'Embeddings Test Provider',
      baseUrl: 'https://sec-upstream.invalid/v1/embeddings',
      apiKeyEnv: '',
      apiKey: 'sk-embed-test',
      models: ['text-embedding-3-small'],
      type: 'api',
      format: 'openai',
      priority: 1,
    });

    try {
      const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY, A3M_REQUEST_TIMEOUT_MS: '250' });
      const res = await request(port, {
        path: '/v1/embeddings',
        method: 'POST',
        headers: { Authorization: `Bearer ${GATEWAY_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'text-embedding-3-small', input: ['hello'] }),
      });

      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(JSON.parse(res.body).error.message).toMatch(/timed out/i);
      expect(signals.length).toBeGreaterThan(0);
      expect(signals.every((s) => s.aborted)).toBe(true);
      await waitFor(() => getActiveRequests() === 0, 3000, 'active-request counter restored after embeddings timeout');
      expect(getActiveRequests()).toBe(0);
    } finally {
      deregisterProvider('openai');
    }
  }, 15000);
});

// ============================================================
// KEY LEAKAGE
// ============================================================

describe('no key leakage', () => {
  it('error responses and captured console output never contain the configured key', async () => {
    const captured: string[] = [];
    for (const method of ['log', 'error', 'warn'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: any[]) => {
        captured.push(args.map((a) => String(a)).join(' '));
      });
    }

    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });

    const missing = await request(port, { path: '/v1/chat/completions', method: 'POST', body: CHAT_BODY });
    const invalid = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: `Bearer ${WRONG_KEY}` },
      body: CHAT_BODY,
    });
    const valid = await request(port, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { Authorization: `Bearer ${GATEWAY_KEY}` },
      body: CHAT_BODY,
    });
    const metrics = await request(port, { path: '/metrics' });

    for (const res of [missing, invalid, valid, metrics]) {
      expect(res.body).not.toContain(GATEWAY_KEY);
      expect(res.body).not.toContain(WRONG_KEY);
    }
    expect(missing.status).toBe(401);
    expect(invalid.status).toBe(401);
    expect(valid.status).toBe(200);
    expect(metrics.status).toBe(401);

    const allOutput = captured.join('\n');
    expect(allOutput).not.toContain(GATEWAY_KEY);
  }, 15000);
});

// ============================================================
// CORS
// ============================================================

describe('CORS policy', () => {
  it('rejects cross-origin requests by default with no API key (reported vulnerability scenario)', async () => {
    const { port } = await startServer({});
    const res = await request(port, { path: '/health', headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.body).toMatch(/origin_not_allowed/);

    // Non-browser client (no Origin) still works.
    const plain = await request(port, { path: '/health' });
    expect(plain.status).toBe(200);
    expect(plain.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects cross-origin requests by default (cross-origin access is off)', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, { path: '/health', headers: { Origin: 'https://any.example' } });
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.body).toMatch(/origin_not_allowed/);
  });

  it('still allows non-browser requests without an Origin header', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, { path: '/health' });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows same-origin requests (Origin matches Host)', async () => {
    const { port } = await startServer({ A3M_API_KEY: GATEWAY_KEY });
    const res = await request(port, {
      path: '/health',
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    expect(res.status).toBe(200);
  });

  it('explicit allowlist echoes only allowed origins and rejects others', async () => {
    const { port } = await startServer({
      A3M_API_KEY: GATEWAY_KEY,
      A3M_CORS_ORIGINS: 'https://good.example',
    });

    const good = await request(port, { path: '/health', headers: { Origin: 'https://good.example' } });
    expect(good.status).toBe(200);
    expect(good.headers['access-control-allow-origin']).toBe('https://good.example');

    const evil = await request(port, { path: '/health', headers: { Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('explicit wildcard A3M_CORS_ORIGINS=* still allows any origin (opt-in)', async () => {
    const { port } = await startServer({
      A3M_API_KEY: GATEWAY_KEY,
      A3M_CORS_ORIGINS: '*',
    });
    const res = await request(port, { path: '/health', headers: { Origin: 'https://any.example' } });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('preflight honors the allowlist without requiring auth', async () => {
    const { port } = await startServer({
      A3M_API_KEY: GATEWAY_KEY,
      A3M_CORS_ORIGINS: 'https://good.example',
    });
    const good = await request(port, {
      path: '/v1/chat/completions',
      method: 'OPTIONS',
      headers: { Origin: 'https://good.example' },
    });
    expect(good.status).toBe(204);
    expect(good.headers['access-control-allow-origin']).toBe('https://good.example');

    const evil = await request(port, {
      path: '/v1/chat/completions',
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(evil.status).toBe(204);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('dashboard handler CORS cleanliness', () => {
  it('does not hardcode a wildcard origin (router owns CORS)', async () => {
    const { handleDashboardRequest } = await import('../../src/server/dashboard');
    const setHeader = vi.fn();
    const writeHead = vi.fn();
    const end = vi.fn();
    const res = { setHeader, writeHead, end } as any;
    const handled = handleDashboardRequest({ url: '/api/stats', method: 'GET' } as any, res);
    expect(handled).toBe(true);
    expect(setHeader).not.toHaveBeenCalledWith('Access-Control-Allow-Origin', '*');
    expect(writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'application/json' });
    expect(end).toHaveBeenCalled();
  });

  it('handles OPTIONS without emitting a wildcard origin', async () => {
    const { handleDashboardRequest } = await import('../../src/server/dashboard');
    const setHeader = vi.fn();
    const writeHead = vi.fn();
    const end = vi.fn();
    const res = { setHeader, writeHead, end } as any;
    const handled = handleDashboardRequest({ url: '/api/stats', method: 'OPTIONS' } as any, res);
    expect(handled).toBe(true);
    expect(setHeader).not.toHaveBeenCalled();
    expect(writeHead).toHaveBeenCalledWith(204);
  });
});
