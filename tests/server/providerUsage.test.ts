/**
 * Provider usage extraction and stream usage merging.
 *
 * A streamed or cached request that records no token economics cannot be
 * costed, and a provider that reports no cache tokens must not be recorded as
 * having had no cache hit.
 */

import { describe, expect, it } from 'vitest';
import {
  extractProviderUsage,
  mergeStreamUsage,
} from '../../src/server/proxyServer';

describe('extractProviderUsage', () => {
  it('reads the OpenAI shape', () => {
    const usage = extractProviderUsage({
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 60 },
        completion_tokens_details: { reasoning_tokens: 5 },
      },
    });
    expect(usage.prompt_tokens).toBe(100);
    expect(usage.completion_tokens).toBe(20);
    expect(usage.cache_read_tokens).toBe(60);
    expect(usage.reasoning_tokens).toBe(5);
  });

  it('reads the Anthropic shape', () => {
    const usage = extractProviderUsage({
      usage: {
        input_tokens: 200,
        output_tokens: 30,
        cache_read_input_tokens: 150,
        cache_creation_input_tokens: 50,
      },
    });
    expect(usage.prompt_tokens).toBe(200);
    expect(usage.completion_tokens).toBe(30);
    expect(usage.cache_read_tokens).toBe(150);
    expect(usage.cache_write_tokens).toBe(50);
  });

  it('reads the Gemini shape', () => {
    const usage = extractProviderUsage({
      usageMetadata: {
        promptTokenCount: 70,
        candidatesTokenCount: 12,
        thoughtsTokenCount: 4,
        cachedContentTokenCount: 33,
      },
    });
    expect(usage.prompt_tokens).toBe(70);
    expect(usage.completion_tokens).toBe(12);
    expect(usage.reasoning_tokens).toBe(4);
    expect(usage.cache_read_tokens).toBe(33);
  });

  it('reads the DeepSeek cache-hit shape', () => {
    const usage = extractProviderUsage({
      usage: {
        prompt_tokens: 90,
        completion_tokens: 10,
        prompt_cache_hit_tokens: 40,
        prompt_cache_miss_tokens: 50,
      },
    });
    expect(usage.cache_read_tokens).toBe(40);
    expect(usage.cache_write_tokens).toBe(50);
  });

  it('leaves unreported cache fields undefined, never zero', () => {
    const usage = extractProviderUsage({
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
    expect(usage.cache_read_tokens).toBeUndefined();
    expect(usage.cache_write_tokens).toBeUndefined();
    expect(usage.reasoning_tokens).toBeUndefined();
  });

  it('handles a payload with no usage at all', () => {
    const usage = extractProviderUsage({});
    expect(usage.prompt_tokens).toBe(0);
    expect(usage.completion_tokens).toBe(0);
  });
});

describe('mergeStreamUsage', () => {
  it('takes the last known value for each field', () => {
    const first = mergeStreamUsage(undefined, {
      prompt_tokens: 100,
      completion_tokens: 0,
      total_tokens: 100,
      cache_read_tokens: 20,
    });
    const second = mergeStreamUsage(first, {
      prompt_tokens: 100,
      completion_tokens: 45,
      total_tokens: 145,
    });
    expect(second.prompt_tokens).toBe(100);
    expect(second.completion_tokens).toBe(45);
    // A later chunk that omits the cache fields must not erase them.
    expect(second.cache_read_tokens).toBe(20);
  });

  it('does not invent a cache count', () => {
    const merged = mergeStreamUsage(undefined, {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    });
    expect(merged.cache_read_tokens).toBeUndefined();
    expect(merged.cache_write_tokens).toBeUndefined();
  });

  it('accumulates Anthropic message_start then message_delta', () => {
    const start = mergeStreamUsage(undefined, {
      prompt_tokens: 250,
      completion_tokens: 0,
      total_tokens: 250,
    });
    const delta = mergeStreamUsage(start, {
      prompt_tokens: 250,
      completion_tokens: 88,
      total_tokens: 338,
    });
    expect(delta.prompt_tokens).toBe(250);
    expect(delta.completion_tokens).toBe(88);
  });
});
