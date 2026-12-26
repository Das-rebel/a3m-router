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

function jsonOk(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'mock-1',
      object: 'chat.completion',
      model: 'mem-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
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
