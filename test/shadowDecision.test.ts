/**
 * Shadow rollout: the adaptive policy may be recorded, never selected.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  computeShadowRecord,
  decisionEngineMode,
  recordShadow,
  setShadowSink,
} from '../src/routing/shadowDecision';
import { InMemoryShadowSink, type ShadowSink, type ShadowRecord } from '../src/decision/shadowRecorder';
import { PosteriorStore } from '../src/decision/posteriorStore';
import { routeQuery } from '../src/routing/advancedRouter';
import { isCandidateIdentity } from '../src/identity/candidateIdentity';

const candidates = [
  { id: 'm-a', provider: 'p', modelVersion: '1', costPer1kInputUsd: 0.01, costPer1kOutputUsd: 0.02, latencyMs: 100 },
  { id: 'm-b', provider: 'p', modelVersion: '1', costPer1kInputUsd: 0.02, costPer1kOutputUsd: 0.04, latencyMs: 300 },
];

describe('decision engine mode', () => {
  it('defaults to legacy and fails safe on garbage', () => {
    expect(decisionEngineMode({})).toBe('legacy');
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'shadow' })).toBe('shadow');
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'SHADOW' })).toBe('shadow');
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'canary' })).toBe('canary');
    expect(decisionEngineMode({ A3M_DECISION_ENGINE: 'on' })).toBe('legacy');
  });
});

describe('shadow records', () => {
  it('are reproducible for a prompt and carry no prompt text', () => {
    const input = {
      requestId: 'r1',
      prompt: 'debug this stack trace',
      legacyCandidateId: 'm-a',
      candidates,
      nowMs: 1_700_000_000_000,
    };
    const a = computeShadowRecord(input, new PosteriorStore());
    const b = computeShadowRecord(input, new PosteriorStore());
    expect(a).toEqual(b);
    expect(a.schemaVersion).toBe('shadow-decision-v1');
    expect(a.legacyCandidateId).toBe('m-a');
    expect(JSON.stringify(a)).not.toContain('stack trace');
    expect(a.seed).toBeGreaterThanOrEqual(0);
  });

  it('records an empty candidate set without inventing a pick', () => {
    const r = computeShadowRecord(
      { requestId: 'r', prompt: 'x', legacyCandidateId: 'm-a', candidates: [], nowMs: 0 },
      new PosteriorStore()
    );
    expect(r.shadowCandidateId).toBeNull();
    expect(r.agreement).toBe(false);
  });

  it('writes to the injected sink', () => {
    const sink = new InMemoryShadowSink();
    setShadowSink(sink);
    recordShadow({ requestId: 'r1', prompt: 'hello', legacyCandidateId: 'm-a', candidates, nowMs: 0 });
    expect(sink.all()).toHaveLength(1);
    setShadowSink(null);
  });

  it('never throws into the request path when the sink fails', () => {
    const broken: ShadowSink = {
      record: () => {
        throw new Error('disk full');
      },
      all: () => [],
    };
    setShadowSink(broken);
    expect(recordShadow({ requestId: 'r', prompt: 'x', legacyCandidateId: 'a', candidates, nowMs: 0 })).toBeNull();
    setShadowSink(null);
  });
});

describe('routeQuery wrapper', () => {
  const original = process.env.A3M_DECISION_ENGINE;
  afterEach(() => {
    if (original === undefined) delete process.env.A3M_DECISION_ENGINE;
    else process.env.A3M_DECISION_ENGINE = original;
    setShadowSink(null);
  });

  it('records the legacy pick and changes nothing about the selection', () => {
    const sink = new InMemoryShadowSink();
    setShadowSink(sink);
    process.env.A3M_DECISION_ENGINE = 'shadow';
    const d = routeQuery('summarize this document');
    const rec = sink.all()[0] as ShadowRecord;
    expect(rec).toBeDefined();
    // The legacy pick is converted through the same canonical identity as the
    // shadow candidates, so agreement compares like with like.
    expect(isCandidateIdentity(rec.legacyCandidateId)).toBe(true);
    expect(rec.legacyCandidateId).toContain(d.primary_model!.split('/').pop()!);
    expect(d.primary_model).toBeTruthy();
    expect(Array.isArray(d.fallback_models)).toBe(true);
  });

  it('records nothing in legacy mode', () => {
    const sink = new InMemoryShadowSink();
    setShadowSink(sink);
    delete process.env.A3M_DECISION_ENGINE;
    routeQuery('summarize this document');
    expect(sink.all()).toHaveLength(0);
  });
});
