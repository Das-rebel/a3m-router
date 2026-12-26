/**
 * V4 Phase 2: end-to-end HTTP gateway instrumentation.
 *
 * Starts the real proxy server, sends real HTTP requests to
 * /v1/chat/completions, and verifies that durable request/attempt records and
 * lifecycle events are written and survive a process-style restart.
 *
 * Upstream traffic is intercepted with a stubbed global fetch (no network).
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createProxyServer } from '../src/server/proxyServer';
import { getAvailableProviders, registerProvider, deregisterProvider } from '../src/providers/providerConfig';
import {
  createMemoryStore,
  getGatewayMemory,
  resetGatewayMemoryForTests,
  MEMORY_DB_FILENAME,
} from '../src/learning/durableMemory';
import { validateLearningEvent } from '../src/learning/eventLedger';
import { candidateIdentity } from '../src/identity/candidateIdentity';

const TEST_PROVIDER_ID = 'mem-e2e-provider';
const UPSTREAM_URL = 'http://mem-upstream.invalid/v1/chat/completions';

function isOwnedEnv(key: string): boolean {
  return key.startsWith('A3M_');
}
const ENV_SNAPSHOT: Record<string, string | undefined> = {};
for (const key of Object.keys(process.env)) {
  if (isOwnedEnv(key)) ENV_SNAPSHOT[key] = process.env[key];
}
function scrubEnv(): void {
  for (const key of Object.keys(process.env)) if (isOwnedEnv(key)) delete process.env[key];
}
function restoreEnv(): void {
  for (const key of Object.keys(process.env)) if (isOwnedEnv(key)) delete process.env[key];
  for (const [k, v] of Object.entries(ENV_SNAPSHOT)) if (v !== undefined) process.env[k] = v;
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];

async function startServer(env: Record<string, string>): Promise<number> {
  Object.assign(process.env, env);
  const server = createProxyServer(0);
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

function request(port: number, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function jsonOk(content: string, finishReason = 'stop'): Response {
  return new Response(
    JSON.stringify({
      id: 'mock-1',
      object: 'chat.completion',
      model: 'mem-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function sseOk(): Response {
  const encoder = new TextEncoder();
  const frames = [
    `data: ${JSON.stringify({ id: 's1', object: 'chat.completion.chunk', model: 'mem-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 's1', object: 'chat.completion.chunk', model: 'mem-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
  });
}

beforeAll(() => {
  for (const id of Object.keys(getAvailableProviders())) deregisterProvider(id);
  registerProvider(TEST_PROVIDER_ID, {
    name: 'Memory E2E Provider',
    baseUrl: UPSTREAM_URL,
    apiKeyEnv: '',
    apiKey: 'sk-test-provider',
    models: ['mem-model'],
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
  resetGatewayMemoryForTests();
  vi.stubGlobal('fetch', vi.fn(async () => jsonOk('pong')));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGatewayMemoryForTests();
  restoreEnv();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function sseChunks(parts: string[], finishReason = 'stop'): Response {
  const encoder = new TextEncoder();
  const frames: string[] = parts.map(
    (part) =>
      `data: ${JSON.stringify({ id: 's1', object: 'chat.completion.chunk', model: 'mem-model', choices: [{ index: 0, delta: { content: part }, finish_reason: null }] })}\n\n`
  );
  frames.push(
    `data: ${JSON.stringify({ id: 's1', object: 'chat.completion.chunk', model: 'mem-model', choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`
  );
  frames.push('data: [DONE]\n\n');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
  });
}

describe('HTTP gateway -> durable memory', () => {
  it('a real HTTP request produces durable request + attempt records and lifecycle events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });

    const payload = JSON.stringify({
      model: `${TEST_PROVIDER_ID}/mem-model`,
      messages: [{ role: 'user', content: 'SECRET_PROMPT_SHOULD_NOT_BE_STORED' }],
    });
    const res = await request(port, payload);
    expect(res.status).toBe(200);

    const mem = getGatewayMemory()!;
    expect(mem.storeKind()).toBe('sqlite');
    expect(mem.storePath()).toBe(join(dir, MEMORY_DB_FILENAME));

    const episodes = mem.episodes();
    expect(episodes).toHaveLength(1);
    const ep = episodes[0];
    expect(ep.attempts).toHaveLength(1);
    expect(ep.request.candidateSet.length).toBeGreaterThanOrEqual(1);
    expect(ep.request.selectedCandidate).toBe(candidateIdentity(TEST_PROVIDER_ID, 'mem-model', 'unknown'));
    expect(ep.attempts[0]).toMatchObject({
      attemptIndex: 1,
      provider: TEST_PROVIDER_ID,
      model: 'mem-model',
      modelVersion: 'unknown',
      transportOutcome: 'success',
      responseUsability: 'usable',
    });
    expect(ep.attempts[0].latencyMs).toBeGreaterThanOrEqual(0);
    // Plain free-form text: no deterministic contract -> no verification evidence.
    expect(ep.attempts[0].verification).toBeUndefined();

    const events = mem.events();
    const types = events.map((e) => e.type);
    expect(types).toContain('request_created');
    expect(types).toContain('routing_decision');
    expect(types).toContain('attempt_started');
    expect(types).toContain('attempt_finished');
    expect(types).toContain('response_received');
    expect(events.every((e) => validateLearningEvent(e).length === 0)).toBe(true);

    // Privacy: raw prompt never reaches disk.
    expect(JSON.stringify(episodes)).not.toContain('SECRET_PROMPT_SHOULD_NOT_BE_STORED');
    expect(JSON.stringify(events)).not.toContain('SECRET_PROMPT_SHOULD_NOT_BE_STORED');

    // Restart reconstruction: a brand new store opened on the same file sees
    // the exact same episode and event set.
    const before = JSON.stringify(episodes);
    const eventsBefore = JSON.stringify(events);
    resetGatewayMemoryForTests();
    const reopened = createMemoryStore({ dir, prefer: 'sqlite' });
    expect(JSON.stringify(reopened.episodes())).toBe(before);
    expect(JSON.stringify(reopened.all())).toBe(eventsBefore);
    reopened.close();
  });

  it('records deterministic verification evidence for JSON responses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    vi.stubGlobal('fetch', vi.fn(async () => jsonOk('{"answer": 42}')));
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });

    const res = await request(
      port,
      JSON.stringify({
        model: `${TEST_PROVIDER_ID}/mem-model`,
        messages: [{ role: 'user', content: 'give me json' }],
      })
    );
    expect(res.status).toBe(200);

    const mem = getGatewayMemory()!;
    const ep = mem.episodes()[0];
    expect(ep.attempts[0].responseUsability).toBe('usable');
    expect(ep.attempts[0].verification).toMatchObject({
      outcome: 'success',
      verifierId: 'gateway-contract-verifier',
      verifierVersion: '1',
      verifierKind: 'schema',
      verifierScore: 1,
      evidenceStatus: 'validated',
      evidenceProvenance: 'gateway://contract/json',
    });
    expect(mem.events().map((e) => e.type)).toContain('verification_completed');
    expect(mem.events().every((e) => validateLearningEvent(e).length === 0)).toBe(true);
    expect(JSON.stringify(ep)).not.toContain('answer');
  });

  it('records truncation as a verification failure while transport/usability stay separate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    vi.stubGlobal('fetch', vi.fn(async () => jsonOk('partial output', 'length')));
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });

    const res = await request(
      port,
      JSON.stringify({
        model: `${TEST_PROVIDER_ID}/mem-model`,
        messages: [{ role: 'user', content: 'write something long' }],
      })
    );
    expect(res.status).toBe(200);

    const mem = getGatewayMemory()!;
    const att = mem.episodes()[0].attempts[0];
    expect(att.transportOutcome).toBe('success');
    expect(att.responseUsability).toBe('usable');
    expect(att.verification).toMatchObject({
      outcome: 'failure',
      verifierScore: 0.2,
      evidenceProvenance: 'gateway://contract/finish_reason',
    });
    const verEvent = mem.events().find((e) => e.type === 'verification_completed');
    expect(verEvent?.taskOutcome).toBe('failure');
    expect(verEvent?.verifierId).toBe('gateway-contract-verifier');
    // Transport success + usability success are recorded separately from the
    // verification failure.
    expect(mem.events().some((e) => e.type === 'response_received')).toBe(true);
  });

  it('uses configured model versions in the canonical candidate identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    const versionedId = 'mem-ver-provider';
    registerProvider(versionedId, {
      name: 'Memory Versioned Provider',
      baseUrl: 'http://mem-versioned.invalid/v1/chat/completions',
      apiKeyEnv: '',
      apiKey: 'sk-test',
      models: ['ver-model'],
      modelVersions: { 'ver-model': '2026-01' },
      type: 'api',
      format: 'openai',
      priority: 1,
    });
    try {
      const port = await startServer({
        A3M_MEMORY_ENABLED: '1',
        A3M_MEMORY_DIR: dir,
        A3M_MEMORY_BACKEND: 'sqlite',
      });
      const res = await request(
        port,
        JSON.stringify({
          model: `${versionedId}/ver-model`,
          messages: [{ role: 'user', content: 'hi' }],
        })
      );
      expect(res.status).toBe(200);
      const mem = getGatewayMemory()!;
      const ep = mem.episodes()[0];
      expect(ep.request.selectedCandidate).toBe(candidateIdentity(versionedId, 'ver-model', '2026-01'));
      expect(ep.attempts[0].candidateId).toBe(candidateIdentity(versionedId, 'ver-model', '2026-01'));
      expect(ep.attempts[0].modelVersion).toBe('2026-01');
    } finally {
      deregisterProvider(versionedId);
    }
  });

  it('deleting a request removes its episode and ledger events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });
    const res = await request(
      port,
      JSON.stringify({ model: `${TEST_PROVIDER_ID}/mem-model`, messages: [{ role: 'user', content: 'hi' }] })
    );
    expect(res.status).toBe(200);
    const mem = getGatewayMemory()!;
    const requestId = mem.episodes()[0].request.requestId;
    expect(mem.events().length).toBeGreaterThan(0);
    const removed = mem.deleteRequest(requestId);
    expect(removed).toBeGreaterThan(0);
    expect(mem.episodes()).toHaveLength(0);
    expect(mem.events()).toHaveLength(0);
  });

  it('aggregates streamed JSON chunks for deterministic verification without storing content', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    vi.stubGlobal('fetch', vi.fn(async () => sseChunks(['{"answer":', '42}'])));
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });

    const res = await request(
      port,
      JSON.stringify({
        model: `${TEST_PROVIDER_ID}/mem-model`,
        messages: [{ role: 'user', content: 'give me json' }],
        stream: true,
      })
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain('[DONE]');

    const mem = getGatewayMemory()!;
    const att = mem.episodes()[0].attempts[0];
    expect(att.transportOutcome).toBe('success');
    expect(att.responseUsability).toBe('usable');
    expect(att.verification).toMatchObject({
      outcome: 'success',
      verifierId: 'gateway-contract-verifier',
      evidenceProvenance: 'gateway://contract/json',
    });
    expect(JSON.stringify(mem.episodes())).not.toContain('answer');
  });

  it('records a streamed truncation as a verification failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    vi.stubGlobal('fetch', vi.fn(async () => sseChunks(['partial'], 'length')));
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });

    const res = await request(
      port,
      JSON.stringify({
        model: `${TEST_PROVIDER_ID}/mem-model`,
        messages: [{ role: 'user', content: 'long answer' }],
        stream: true,
      })
    );
    expect(res.status).toBe(200);

    const mem = getGatewayMemory()!;
    const att = mem.episodes()[0].attempts[0];
    expect(att.transportOutcome).toBe('success');
    expect(att.verification).toMatchObject({
      outcome: 'failure',
      verifierScore: 0.2,
      evidenceProvenance: 'gateway://contract/finish_reason',
    });
  });

  it('verifies streamed tool-call deltas (name + assembled JSON arguments)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    const encoder = new TextEncoder();
    const frames = [
      {
        id: 's1',
        object: 'chat.completion.chunk',
        model: 'mem-model',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 's1',
        object: 'chat.completion.chunk',
        model: 'mem-model',
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '\"Pune\"}' } }] },
            finish_reason: null,
          },
        ],
      },
      {
        id: 's1',
        object: 'chat.completion.chunk',
        model: 'mem-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      },
    ];
    const body = [
      ...frames.map((f) => `data: ${JSON.stringify(f)}\n\n`),
      'data: [DONE]\n\n',
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const f of body) controller.enqueue(encoder.encode(f));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        });
      })
    );
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });

    const res = await request(
      port,
      JSON.stringify({
        model: `${TEST_PROVIDER_ID}/mem-model`,
        messages: [{ role: 'user', content: 'what is the weather in Pune?' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              parameters: { type: 'object', properties: { city: { type: 'string' } } },
            },
          },
        ],
        stream: true,
      })
    );
    expect(res.status).toBe(200);

    const mem = getGatewayMemory()!;
    const att = mem.episodes()[0].attempts[0];
    expect(att.verification).toMatchObject({
      outcome: 'success',
      evidenceProvenance: 'gateway://contract/tool_call',
    });
    expect(JSON.stringify(mem.episodes())).not.toContain('Pune');
  });

  it('bounds streamed verification assembly: overflow keeps the response intact and records unverified', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    // > MAX_GATEWAY_VERIFICATION_CHARS (1,000,000) of JSON content.
    const huge = 'a'.repeat(600_000);
    vi.stubGlobal('fetch', vi.fn(async () => sseChunks(['{"x":"', huge, huge, '"}'])));
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });

    const res = await request(
      port,
      JSON.stringify({
        model: `${TEST_PROVIDER_ID}/mem-model`,
        messages: [{ role: 'user', content: 'give me a huge json' }],
        stream: true,
      })
    );
    expect(res.status).toBe(200);
    // The provider response was NOT truncated or interrupted by the verification cap.
    expect(res.body).toContain('aaaaaaaaaa');
    expect(res.body).toContain('[DONE]');
    expect(res.body.length).toBeGreaterThan(1_200_000);

    const mem = getGatewayMemory()!;
    const att = mem.episodes()[0].attempts[0];
    expect(att.transportOutcome).toBe('success');
    expect(att.responseUsability).toBe('usable');
    expect(att.verification).toMatchObject({
      outcome: 'unverified',
      verifierId: 'gateway-contract-verifier',
      evidenceStatus: 'observed',
      evidenceProvenance: 'gateway://contract/skipped:size_limit',
    });
    const verEvent = mem.events().find((e) => e.type === 'verification_completed');
    expect(verEvent?.taskOutcome).toBe('unverified');
    expect(mem.events().every((e) => validateLearningEvent(e).length === 0)).toBe(true);
    // Content is never persisted.
    expect(JSON.stringify(mem.episodes())).not.toContain('aaaaaaaaaa');
  }, 30000);

  it('a streamed HTTP request records the stream terminal state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a3m-http-mem-'));
    tempDirs.push(dir);
    vi.stubGlobal('fetch', vi.fn(async () => sseOk()));
    const port = await startServer({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: dir,
      A3M_MEMORY_BACKEND: 'sqlite',
    });

    const res = await request(
      port,
      JSON.stringify({
        model: `${TEST_PROVIDER_ID}/mem-model`,
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain('[DONE]');

    const mem = getGatewayMemory()!;
    const episodes = mem.episodes();
    expect(episodes).toHaveLength(1);
    expect(episodes[0].request.executionContext?.streaming).toBe(true);
    expect(episodes[0].attempts).toHaveLength(1);
    expect(episodes[0].attempts[0]).toMatchObject({
      transportOutcome: 'success',
      responseUsability: 'usable',
    });
    const types = mem.events().map((e) => e.type);
    expect(types).toContain('stream_completed');
    expect(mem.events().every((e) => validateLearningEvent(e).length === 0)).toBe(true);
  });
});
