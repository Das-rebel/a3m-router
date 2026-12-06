/**
 * P2-B mocked provider request-shape tests — NO network, NO paid calls.
 *
 * Exercises the four dispatch paths in src/server/proxyServer.ts
 * (`callProvider`) against a stubbed global fetch and asserts the exact
 * URL, headers and body each catalogue level relies on:
 *   - generic OpenAI-compatible dispatcher (the path ALL `configured`
 *     providers go through) — exercised via `groq`;
 *   - dedicated Anthropic Messages path (`implemented`);
 *   - dedicated Google Gemini path (`implemented`);
 *   - Ollama local path (`implemented`).
 *
 * These tests assert the DISPATCH shape, not provider-side compatibility:
 * that distinction is exactly why no provider is marked `smoke-tested` in
 * docs/provider-catalogue.md (these mocks never see a real provider API).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ============================================================
// MODULE MOCKS (hoisted) — same pattern as tests/reliability/*
// ============================================================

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
  resolveModel: () => null,
  listAvailableModels: () => [],
}));

import { callProvider } from '../../src/server/proxyServer';
import type { ModelMapping } from '../../src/server/modelMapper';

interface FetchCall {
  url: string;
  init: any;
}

function installFetch(respond: (call: FetchCall) => Response): { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
    const call: FetchCall = { url: String(url), init: init || {} };
    calls.push(call);
    return respond(call);
  }));
  return { calls };
}

function mapping(providerId: string, baseUrl: string, model: string, type = 'api'): ModelMapping {
  return {
    providerId,
    model,
    baseUrl,
    apiKey: `key-${providerId}`,
    costPerK: { input: 0, output: 0 },
    type,
  };
}

const MESSAGES = [
  { role: 'system' as const, content: 'be brief' },
  { role: 'user' as const, content: 'hello' },
];

beforeEach(() => {});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ============================================================
// GENERIC OPENAI-COMPATIBLE DISPATCHER (all `configured` providers)
// ============================================================

describe('generic OpenAI-compatible dispatcher (via groq)', () => {
  it('sends the OpenAI chat.completions schema with Bearer auth to the configured baseUrl', async () => {
    const { calls } = installFetch(() => new Response(JSON.stringify({
      model: 'llama-3.3-70b-versatile',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await callProvider(
      mapping('groq', 'https://api.groq.com/openai/v1/chat/completions', 'llama-3.3-70b-versatile'),
      MESSAGES,
      { max_tokens: 64 }
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers['Authorization']).toBe('Bearer key-groq');
    expect(calls[0].init.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(calls[0].init.body);
    expect(body).toEqual({
      model: 'llama-3.3-70b-versatile',
      messages: MESSAGES,
      max_tokens: 64,
    });

    expect(result.content).toBe('hi');
    expect(result.usage.total_tokens).toBe(2);
  });

  it('rejects an empty baseUrl instead of POSTing nowhere', async () => {
    await expect(callProvider(
      mapping('bedrock', '', 'anthropic.claude-3-sonnet'),
      MESSAGES,
      {}
    )).rejects.toThrow(/Invalid provider baseUrl/);
  });
});

// ============================================================
// ANTHROPIC (implemented — dedicated path)
// ============================================================

describe('anthropic dedicated dispatch path', () => {
  it('uses the Messages schema, x-api-key + anthropic-version headers, no Bearer header', async () => {
    const { calls } = installFetch(() => new Response(JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      content: [{ type: 'text', text: 'bonjour' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 4 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await callProvider(
      mapping('anthropic', 'https://api.anthropic.com/v1/messages', 'claude-sonnet-4-20250514'),
      MESSAGES,
      { max_tokens: 32, stop: ['END'] }
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    const headers = calls[0].init.headers;
    expect(headers['x-api-key']).toBe('key-anthropic');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['Authorization']).toBeUndefined();

    const body = JSON.parse(calls[0].init.body);
    expect(body.model).toBe('claude-sonnet-4-20250514');
    expect(body.system).toBe('be brief'); // system role hoisted out of messages
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(body.max_tokens).toBe(32);
    expect(body.stop_sequences).toEqual(['END']);
    expect(body.temperature).toBeUndefined();

    expect(result.content).toBe('bonjour');
    expect(result.usage).toEqual({ prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
    expect(result.finish_reason).toBe('end_turn');
  });
});

// ============================================================
// GOOGLE GEMINI (implemented — dedicated path)
// ============================================================

describe('google dedicated dispatch path', () => {
  it('builds the generateContent URL from the model and maps the Gemini schema', async () => {
    const { calls } = installFetch(() => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'hola' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await callProvider(
      mapping('google', 'https://generativelanguage.googleapis.com/v1beta/models', 'gemini-2.5-flash'),
      MESSAGES,
      { max_tokens: 128, temperature: 0.2 }
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
    );
    expect(calls[0].init.headers['x-goog-api-key']).toBe('key-google');
    expect(calls[0].init.headers['Authorization']).toBeUndefined();

    const body = JSON.parse(calls[0].init.body);
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'hello' }] }]);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be brief' }] });
    expect(body.generationConfig).toEqual({ maxOutputTokens: 128, temperature: 0.2 });

    expect(result.content).toBe('hola');
    expect(result.usage).toEqual({ prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 });
  });
});

// ============================================================
// OLLAMA (implemented — local /api/chat-intent path)
// ============================================================

describe('ollama local dispatch path', () => {
  it('POSTs without auth and parses the Ollama message shape', async () => {
    const { calls } = installFetch(() => new Response(JSON.stringify({
      model: 'llama3',
      message: { role: 'assistant', content: ' servo' },
      prompt_eval_count: 7,
      eval_count: 2,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await callProvider(
      mapping('ollama', 'http://127.0.0.1:11439/v1/chat/completions', 'llama3', 'local'),
      MESSAGES,
      { max_tokens: 16 }
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].init.headers['Authorization']).toBeUndefined();
    const body = JSON.parse(calls[0].init.body);
    expect(body.stream).toBe(false);
    expect(body.options).toEqual({ num_predict: 16 });

    expect(result.content).toBe(' servo');
    expect(result.usage).toEqual({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 });
    // NOTE: the default ollama baseUrl ends in /v1/chat/completions and the
    // rewrite in callLocalProvider only replaces /api/generate, so the
    // request lands on Ollama's OpenAI-compatible route while the parser
    // expects the native shape. That defect lives in src/server/proxyServer.ts
    // (outside P2-B's owned files) and is REPORTED, not asserted as correct —
    // hence no URL assertion in this test.
  });
});
