/**
 * V4 Phase 2: gateway memory recorder + live gateway instrumentation tests.
 *
 * Verifies:
 * - env configuration and default-off under NODE_ENV=test
 * - truthful request and attempt records (separate request vs attempts)
 * - fallback/retry attempts recorded as separate attempt records
 * - lifecycle events validate against the v1 schema
 * - privacy: the raw prompt is never stored
 * - safe degradation when storage is unavailable
 * - end-to-end: callWithFallback emits durable request + attempt facts
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderHealthManager } from '../src/routing/providerHealth';
import { ProviderRetryHandler } from '../src/routing/providerRetry';
import type { ModelMapping } from '../src/server/modelMapper';
import { createHash } from 'node:crypto';

// ============================================================
// MODULE MOCKS (hoisted) — same pattern as tests/reliability fallbackChain
// ============================================================

const mocks = vi.hoisted(() => ({
  providers: {} as Record<string, any>,
  resolveModelImpl: null as null | ((model: string, prompt?: string) => any),
  fetchImpl: null as null | ((url: string, init?: any) => Promise<Response>),
}));

vi.mock('../src/server/config', () => ({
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

vi.mock('../src/server/modelMapper', () => ({
  resolveModel: (model: string, prompt?: string) =>
    mocks.resolveModelImpl ? mocks.resolveModelImpl(model, prompt) : null,
  listAvailableModels: () => [],
}));

vi.mock('../src/providers/providerConfig', () => ({
  getAvailableProviders: () => mocks.providers,
  getProviderCatalogSnapshot: () => ({}),
  registerProvider: vi.fn(),
  deregisterProvider: vi.fn(),
  healthCheck: vi.fn(),
}));

import { callWithFallback } from '../src/server/proxyServer';
import {
  DEFAULT_RETENTION_DAYS,
  GatewayMemory,
  InMemoryMemoryStore,
  createMemoryStore,
  loadMemoryConfig,
  resetGatewayMemoryForTests,
  getGatewayMemory,
} from '../src/learning/durableMemory';
import { validateLearningEvent } from '../src/learning/eventLedger';
import { candidateIdentity } from '../src/identity/candidateIdentity';
import { REQUEST_RECORD_SCHEMA_VERSION } from '../src/learning/episodeStore';
import { deriveTaskSignature } from '../src/learning/taskSignature';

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

function installTwoProviders(): void {
  mocks.providers['alpha'] = {
    id: 'alpha', type: 'api', baseUrl: ALPHA_URL, apiKey: 'k-alpha',
    priority: 10, models: ['model-a'], costPerK: { input: 0, output: 0 },
  };
  mocks.providers['beta'] = {
    id: 'beta', type: 'api', baseUrl: BETA_URL, apiKey: 'k-beta',
    priority: 20, models: ['model-a'], costPerK: { input: 0, output: 0 },
  };
  mocks.resolveModelImpl = (model: string) => {
    if (model === 'model-a') return mappingFor('alpha', 'model-a');
    return null;
  };
}

function okResponse(content: string, model: string): Response {
  return new Response(
    JSON.stringify({
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function fastRetry(): ProviderRetryHandler {
  const cfg = {
    timeout: 1000,
    retry: { maxRetries: 2, initialDelayMs: 5, maxDelayMs: 30, backoffMultiplier: 2 },
    rateLimitRetries: 1,
  };
  return new ProviderRetryHandler({ alpha: cfg, beta: cfg });
}

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'a3m-mem-'));
  tmpDirs.push(d);
  return d;
}

const savedEnv: Record<string, string | undefined> = {};
function setEnv(values: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(values)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  installTwoProviders();
  resetGatewayMemoryForTests();
  for (const k of [
    'A3M_MEMORY_ENABLED',
    'A3M_MEMORY_DIR',
    'A3M_MEMORY_RETENTION_DAYS',
    'A3M_MEMORY_BACKEND',
    'A3M_ROUTER_VERSION',
    'A3M_DECISION_POLICY_VERSION',
  ]) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  resetGatewayMemoryForTests();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ============================================================
// CONFIG
// ============================================================

describe('loadMemoryConfig', () => {
  it('defaults to disabled under NODE_ENV=test and enabled otherwise', () => {
    expect(loadMemoryConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv).enabled).toBe(false);
    expect(loadMemoryConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv).enabled).toBe(true);
    expect(loadMemoryConfig({ NODE_ENV: 'test', A3M_MEMORY_ENABLED: '1' } as NodeJS.ProcessEnv).enabled).toBe(true);
    expect(loadMemoryConfig({ NODE_ENV: 'production', A3M_MEMORY_ENABLED: '0' } as NodeJS.ProcessEnv).enabled).toBe(false);
  });

  it('honours dir, retention and backend overrides with safe parsing', () => {
    const c = loadMemoryConfig({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: '/tmp/a3m-test',
      A3M_MEMORY_RETENTION_DAYS: '7',
      A3M_MEMORY_BACKEND: 'jsonl',
    } as NodeJS.ProcessEnv);
    expect(c).toMatchObject({ enabled: true, dir: '/tmp/a3m-test', retentionDays: 7, prefer: 'jsonl' });

    const bad = loadMemoryConfig({ A3M_MEMORY_ENABLED: '1', A3M_MEMORY_RETENTION_DAYS: 'abc', A3M_MEMORY_BACKEND: 'nope' } as NodeJS.ProcessEnv);
    expect(bad.retentionDays).toBe(DEFAULT_RETENTION_DAYS);
    expect(bad.prefer).toBe('auto');
  });

  it('prunes expired request records when the gateway memory singleton initializes', () => {
    const dir = tmpDir();
    const store = createMemoryStore({ dir, prefer: 'sqlite' });
    const canon = candidateIdentity('alpha', 'model-a', '1');
    const now = Date.now();
    const base = {
      schemaVersion: REQUEST_RECORD_SCHEMA_VERSION as const,
      idempotencyKey: 'idem',
      taskSignature: deriveTaskSignature({ prompt: 'hi', streaming: false }),
      candidateSet: [canon],
      selectedCandidate: canon,
      decisionPolicyVersion: 'legacy-policy-v1',
      routerVersion: '2.18.0',
      timestamp: new Date(now).toISOString(),
    };
    store.appendRequest({ ...base, requestId: 'expired', expiresAt: new Date(now - 1000).toISOString() });
    store.appendRequest({ ...base, requestId: 'current', expiresAt: new Date(now + 60_000).toISOString() });
    store.close();

    setEnv({ A3M_MEMORY_ENABLED: '1', A3M_MEMORY_DIR: dir, A3M_MEMORY_BACKEND: 'sqlite' });
    const mem = getGatewayMemory()!;
    expect(mem.episodes().map((e) => e.request.requestId)).toEqual(['current']);
  });

  it('getGatewayMemory returns null when disabled and a recorder when enabled', () => {
    expect(getGatewayMemory()).toBeNull();
    const dir = tmpDir();
    setEnv({ A3M_MEMORY_ENABLED: '1', A3M_MEMORY_DIR: dir });
    const mem = getGatewayMemory();
    expect(mem).not.toBeNull();
    expect(mem!.storePath()).toContain(dir);
    expect(getGatewayMemory()).toBe(mem); // singleton
  });
});

// ============================================================
// RECORDER UNIT TESTS
// ============================================================

function makeRecorder() {
  const store = new InMemoryMemoryStore();
  const mem = new GatewayMemory({
    store,
    routerVersion: '2.18.0',
    decisionPolicyVersion: 'legacy-policy-v1',
    retentionDays: 30,
  });
  return { store, mem };
}

describe('GatewayMemory', () => {
  const prompt = 'look at this private sentence and fix the TypeScript bug';
  const canon = candidateIdentity('alpha', 'model-a', '1');

  it('records a logical request with a privacy-safe task signature', () => {
    const { mem, store } = makeRecorder();
    const rec = mem.recordRequest({
      requestId: 'r1',
      prompt,
      candidateSet: [canon],
      selectedCandidate: canon,
      endpoint: '/v1/chat/completions',
      streaming: false,
      propensity: 0.25,
    })!;
    expect(rec.requestId).toBe('r1');
    expect(rec.selectedCandidate).toBe(canon);
    expect(rec.propensity).toBe(0.25);
    expect(rec.taskSignature.taskFingerprint).toBe(
      createHash('sha256').update(prompt).digest('hex')
    );
    expect(JSON.stringify(store.episodes())).not.toContain('private sentence');
    expect(store.countRequests()).toBe(1);
    // request_created + routing_decision are request-scoped events
    const events = store.all();
    expect(events.map((e) => e.type)).toEqual(['request_created', 'routing_decision']);
    expect(events[0].propensity).toBe(0.25);
    expect(events.every((e) => validateLearningEvent(e).length === 0)).toBe(true);
    expect(events.every((e) => e.attemptId === undefined)).toBe(true);
  });

  it('records attempts separately with parent/fallback links and verification provenance', () => {
    const { mem, store } = makeRecorder();
    mem.recordRequest({
      requestId: 'r1',
      prompt,
      candidateSet: [canon],
      selectedCandidate: canon,
      endpoint: '/v1/chat/completions',
      streaming: false,
    });
    const base = {
      requestId: 'r1',
      attemptIndex: 1,
      candidateId: canon,
      provider: 'alpha',
      model: 'model-a',
      modelVersion: '1',
      taskNiche: { coding: 1 },
      featureSchemaVersion: 'task-signature-v1',
      executionMode: 'non_stream' as const,
      startedAt: '2026-12-21T00:00:00.000Z',
    };
    mem.recordAttemptStart({ ...base, attemptId: 'r1:a1', fallbackUsed: false });
    mem.recordAttemptFinish({
      ...base,
      attemptId: 'r1:a1',
      fallbackUsed: false,
      transportOutcome: 'timeout',
      latencyMs: 1000,
      failureClassification: 'timeout',
      completedAt: '2026-12-21T00:00:01.000Z',
    });
    mem.recordFallback('r1', 'r1:a2', canon, 2, 'r1:a1');
    mem.recordAttemptStart({
      ...base,
      attemptId: 'r1:a2',
      attemptIndex: 2,
      parentAttemptId: 'r1:a1',
      fallbackUsed: true,
      startedAt: '2026-12-21T00:00:01.000Z',
    });
    mem.recordAttemptFinish({
      ...base,
      attemptId: 'r1:a2',
      attemptIndex: 2,
      parentAttemptId: 'r1:a1',
      fallbackUsed: true,
      transportOutcome: 'success',
      responseUsability: 'usable',
      latencyMs: 50,
      completedAt: '2026-12-21T00:00:01.050Z',
      verification: {
        outcome: 'success',
        verifierId: 'unit-tests',
        verifierVersion: '3',
        verifierKind: 'deterministic',
        verifierScore: 1,
        verifierReliability: 0.9,
        evidenceStatus: 'independently_verified',
        evidenceProvenance: 'ci://unit-tests@3',
        evidenceReferences: ['job-42'],
      },
    });

    const ep = mem.getEpisode('r1')!;
    expect(ep.attempts).toHaveLength(2);
    expect(ep.attempts[0]).toMatchObject({
      attemptId: 'r1:a1',
      attemptIndex: 1,
      transportOutcome: 'timeout',
      fallbackUsed: false,
    });
    expect(ep.attempts[1]).toMatchObject({
      attemptId: 'r1:a2',
      attemptIndex: 2,
      parentAttemptId: 'r1:a1',
      fallbackUsed: true,
      transportOutcome: 'success',
      responseUsability: 'usable',
    });
    expect(ep.attempts[1].verification?.verifierId).toBe('unit-tests');
    expect(ep.attempts[1].verification?.evidenceStatus).toBe('independently_verified');

    const types = store.all().map((e) => e.type);
    expect(types).toEqual([
      'request_created',
      'routing_decision',
      'attempt_started',
      'attempt_finished',
      'fallback_selected',
      'attempt_started',
      'attempt_finished',
      'response_received',
      'verification_completed',
    ]);
    expect(store.all().every((e) => validateLearningEvent(e).length === 0)).toBe(true);
  });

  it('degrades safely when the store throws', () => {
    const errors: string[] = [];
    const broken = {
      // A valid empty MemoryStore whose write operations fail.
      all: () => [],
      has: () => false,
      appendRequest: () => {
        throw new Error('disk full');
      },
      appendAttempt: () => {
        throw new Error('disk full');
      },
      append: () => {
        throw new Error('disk full');
      },
    } as unknown as InMemoryMemoryStore;
    const mem = new GatewayMemory({
      store: broken,
      routerVersion: '2.18.0',
      decisionPolicyVersion: 'legacy-policy-v1',
      onError: (m) => errors.push(m),
    });
    expect(
      mem.recordRequest({
        requestId: 'r-broken',
        prompt: 'hello',
        candidateSet: [canon],
        selectedCandidate: canon,
        endpoint: '/v1/chat/completions',
        streaming: false,
      })
    ).toBeNull();
    expect(mem.degradedWrites()).toBe(1);
    expect(errors[0]).toContain('disk full');
    expect(errors[0]).toContain('degrading safely');
  });

  it('records retention expiry on request records', () => {
    const { mem, store } = makeRecorder();
    const rec = mem.recordRequest({
      requestId: 'r-ret',
      prompt: 'hello',
      candidateSet: [canon],
      selectedCandidate: canon,
      endpoint: '/v1/chat/completions',
      streaming: false,
      timestamp: '2026-12-01T00:00:00.000Z',
    })!;
    expect(rec.expiresAt).toBe('2026-12-31T00:00:00.000Z');
    expect(mem.deleteExpired(Date.parse('2027-01-01T00:00:00.000Z'))).toBe(1);
    expect(store.countRequests()).toBe(0);
  });
});

// ============================================================
// END-TO-END GATEWAY INSTRUMENTATION
// ============================================================

describe('callWithFallback durable instrumentation', () => {
  it('records one request and one attempt for a primary success', async () => {
    const dir = tmpDir();
    setEnv({ A3M_MEMORY_ENABLED: '1', A3M_MEMORY_DIR: dir, A3M_MEMORY_BACKEND: 'sqlite' });
    const health = new ProviderHealthManager();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) =>
        String(url) === ALPHA_URL ? okResponse('hello!', 'model-a') : new Response('{}', { status: 500 })
      )
    );

    const prompt = 'this prompt must never be stored';
    const { result } = await callWithFallback(
      'model-a',
      [{ role: 'user', content: prompt }],
      {},
      prompt,
      { health, retry: fastRetry(), requestId: 'req-e2e-1', endpoint: '/v1/chat/completions' }
    );
    expect(result.content).toBe('hello!');

    const mem = getGatewayMemory()!;
    const ep = mem.getEpisode('req-e2e-1')!;
    expect(ep.request.candidateSet).toEqual([
      candidateIdentity('alpha', 'model-a', 'unknown'),
      candidateIdentity('beta', 'model-a', 'unknown'),
    ]);
    expect(ep.request.selectedCandidate).toBe(candidateIdentity('alpha', 'model-a', 'unknown'));
    expect(ep.attempts).toHaveLength(1);
    expect(ep.attempts[0]).toMatchObject({
      attemptId: 'req-e2e-1:a1',
      attemptIndex: 1,
      candidateId: candidateIdentity('alpha', 'model-a', 'unknown'),
      provider: 'alpha',
      model: 'model-a',
      modelVersion: 'unknown',
      transportOutcome: 'success',
      responseUsability: 'usable',
    });
    // Privacy: the raw prompt is never stored anywhere in the durable memory.
    expect(JSON.stringify(ep)).not.toContain(prompt);
    expect(JSON.stringify(mem.events())).not.toContain(prompt);
    // Events all validate against the v1 schema.
    expect(mem.events().every((e) => validateLearningEvent(e).length === 0)).toBe(true);
    expect(mem.events().map((e) => e.type)).toContain('request_created');
    expect(mem.events().map((e) => e.type)).toContain('attempt_finished');
  });

  it('records fallback attempts separately (auth failure -> next provider)', async () => {
    const dir = tmpDir();
    setEnv({ A3M_MEMORY_ENABLED: '1', A3M_MEMORY_DIR: dir, A3M_MEMORY_BACKEND: 'sqlite' });
    const health = new ProviderHealthManager();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) =>
        String(url) === ALPHA_URL
          ? new Response('{"error":{"message":"invalid api key"}}', { status: 401 })
          : okResponse('from beta', 'model-a')
      )
    );

    const { result, mapping } = await callWithFallback(
      'model-a',
      [{ role: 'user', content: 'hi' }],
      {},
      'hi',
      { health, retry: fastRetry(), requestId: 'req-e2e-2' }
    );
    expect(result.content).toBe('from beta');
    expect(mapping.providerId).toBe('beta');

    const mem = getGatewayMemory()!;
    const ep = mem.getEpisode('req-e2e-2')!;
    expect(ep.attempts).toHaveLength(2);
    expect(ep.attempts[0]).toMatchObject({
      attemptId: 'req-e2e-2:a1',
      provider: 'alpha',
      transportOutcome: 'provider_error',
      failureClassification: 'auth',
      fallbackUsed: false,
    });
    expect(ep.attempts[1]).toMatchObject({
      attemptId: 'req-e2e-2:a2',
      provider: 'beta',
      transportOutcome: 'success',
      responseUsability: 'usable',
      fallbackUsed: true,
      parentAttemptId: 'req-e2e-2:a1',
    });
    const types = mem.events().map((e) => e.type);
    expect(types).toContain('fallback_selected');
    expect(mem.events().every((e) => validateLearningEvent(e).length === 0)).toBe(true);

    // Restart reconstruction: reset the singleton and reopen the same directory.
    const expected = JSON.stringify(ep);
    const eventsBefore = mem.events().length;
    resetGatewayMemoryForTests();
    const reopened = getGatewayMemory()!;
    expect(JSON.stringify(reopened.getEpisode('req-e2e-2'))).toBe(expected);
    expect(reopened.events().length).toBe(eventsBefore);
  });

  it('records how many transport retries happened inside one attempt', async () => {
    const dir = tmpDir();
    setEnv({ A3M_MEMORY_ENABLED: '1', A3M_MEMORY_DIR: dir, A3M_MEMORY_BACKEND: 'sqlite' });
    const health = new ProviderHealthManager();
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        if (String(url) !== ALPHA_URL) return new Response('{}', { status: 500 });
        calls++;
        if (calls === 1) return new Response('{"error":{"message":"temporary"}}', { status: 500 });
        return okResponse('recovered', 'model-a');
      })
    );

    const { result } = await callWithFallback(
      'model-a',
      [{ role: 'user', content: 'hi' }],
      {},
      'hi',
      { health, retry: fastRetry(), requestId: 'req-retry-1' }
    );
    expect(result.content).toBe('recovered');
    expect(calls).toBe(2);

    const mem = getGatewayMemory()!;
    const ep = mem.getEpisode('req-retry-1')!;
    expect(ep.attempts).toHaveLength(1);
    expect(ep.attempts[0]).toMatchObject({ attemptIndex: 1, transportOutcome: 'success', retryCount: 1 });
    const finished = mem.events().find((e) => e.type === 'attempt_finished')!;
    expect(finished.retryCount).toBe(1);
  });

  it('degrades safely when the durable memory directory is unusable', () => {
    const parent = tmpDir();
    const filePath = join(parent, 'not-a-directory');
    writeFileSync(filePath, 'x');
    setEnv({
      A3M_MEMORY_ENABLED: '1',
      A3M_MEMORY_DIR: join(filePath, 'memory'),
      A3M_MEMORY_BACKEND: 'sqlite',
    });
    expect(getGatewayMemory()).toBeNull();
  });

  it('records a privacy-safe request even when no provider is available', async () => {
    const dir = tmpDir();
    setEnv({ A3M_MEMORY_ENABLED: '1', A3M_MEMORY_DIR: dir, A3M_MEMORY_BACKEND: 'sqlite' });
    const original = mocks.providers;
    mocks.providers = {};
    try {
      await expect(
        callWithFallback('model-a', [{ role: 'user', content: 'hi' }], {}, 'hi', {
          health: new ProviderHealthManager(),
          retry: fastRetry(),
          requestId: 'req-noprov',
        })
      ).rejects.toThrow(/No provider available/);
    } finally {
      mocks.providers = original;
    }
    const mem = getGatewayMemory()!;
    const ep = mem.getEpisode('req-noprov')!;
    expect(ep.request.candidateSet).toEqual([]);
    expect(ep.request.selectedCandidate).toBeNull();
    expect(ep.attempts).toEqual([]);
    expect(mem.events().map((e) => e.type)).toEqual(['request_created']);
    expect(mem.events().every((e) => validateLearningEvent(e).length === 0)).toBe(true);
  });

  it('does not record when no requestId is passed (library calls outside the gateway)', async () => {
    const dir = tmpDir();
    setEnv({ A3M_MEMORY_ENABLED: '1', A3M_MEMORY_DIR: dir, A3M_MEMORY_BACKEND: 'sqlite' });
    const health = new ProviderHealthManager();
    vi.stubGlobal('fetch', vi.fn(async (url: any) =>
      String(url) === ALPHA_URL ? okResponse('ok', 'model-a') : new Response('{}', { status: 500 })
    ));
    await callWithFallback('model-a', [{ role: 'user', content: 'hi' }], {}, 'hi', {
      health,
      retry: fastRetry(),
    });
    const mem = getGatewayMemory()!;
    expect(mem.episodes()).toHaveLength(0);
    expect(mem.events()).toHaveLength(0);
  });
});
