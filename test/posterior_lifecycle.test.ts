/**
 * Posterior lifecycle: canonical identity, evidence invalidation and
 * staleness reporting.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STALE_AFTER_MS,
  PosteriorStore,
  candidateIdentity,
  posteriorKey,
} from '../src/decision/posteriorStore';

const NOW = 1_700_000_000_000;

describe('candidate identity', () => {
  it('includes the model version, so versions never share reputation', () => {
    expect(candidateIdentity('prov', 'model', '1')).toBe('prov/model@1');
    expect(candidateIdentity('prov', 'model', '1')).not.toBe(candidateIdentity('prov', 'model', '2'));
    const s = new PosteriorStore();
    s.updateQuality(posteriorKey(candidateIdentity('prov', 'model', '1'), 'coding'), true);
    expect(s.getQuality(posteriorKey(candidateIdentity('prov', 'model', '2'), 'coding')).samples).toBe(0);
  });
});

describe('invalidate', () => {
  it('drops every niche for one candidate and nothing else', () => {
    const s = new PosteriorStore();
    const id = candidateIdentity('p', 'm', '1');
    const other = candidateIdentity('p', 'm', '2');
    s.updateQuality(posteriorKey(id, 'coding'), true);
    s.updateQuality(posteriorKey(id, 'reasoning'), false);
    s.updateTransport(posteriorKey(id, 'coding'), true);
    s.updateLatency(posteriorKey(id, 'coding'), 100, NOW);
    s.updateCost(posteriorKey(id, 'coding'), 0.01, NOW);
    s.updateQuality(posteriorKey(other, 'coding'), true);

    const removed = s.invalidate(id);
    expect(removed).toBeGreaterThanOrEqual(4);
    expect(s.getQuality(posteriorKey(id, 'coding')).samples).toBe(0);
    expect(s.getQuality(posteriorKey(id, 'reasoning')).samples).toBe(0);
    expect(s.getTransport(posteriorKey(id, 'coding')).samples).toBe(0);
    expect(s.getQuality(posteriorKey(other, 'coding')).samples).toBe(1);
  });

  it('can drop a single exact key', () => {
    const s = new PosteriorStore();
    const k1 = posteriorKey('a@1', 'coding');
    const k2 = posteriorKey('a@1', 'reasoning');
    s.updateQuality(k1, true);
    s.updateQuality(k2, true);
    expect(s.invalidate(k1)).toBe(1);
    expect(s.getQuality(k1).samples).toBe(0);
    expect(s.getQuality(k2).samples).toBe(1);
  });

  it('is a no-op for unknown keys', () => {
    expect(new PosteriorStore().invalidate('nope')).toBe(0);
  });
});

describe('staleness', () => {
  it('is fresh without a clock or before the threshold', () => {
    const s = new PosteriorStore();
    s.updateQuality('k', true, { nowMs: NOW });
    expect(s.snapshot('k').staleness).toBe('fresh'); // no clock supplied
    expect(s.snapshot('k', NOW + 1000).staleness).toBe('fresh');
    expect(s.snapshot('k', NOW + 1000).ageMs).toBe(1000);
  });

  it('turns stale after the documented threshold without becoming "wrong"', () => {
    const s = new PosteriorStore();
    s.updateQuality('k', true, { nowMs: NOW });
    const snap = s.snapshot('k', NOW + DEFAULT_STALE_AFTER_MS + 1);
    expect(snap.staleness).toBe('stale');
    // The evidence itself is untouched; only its age is reported.
    expect(snap.quality.mean).toBeGreaterThan(0.5);
    expect(snap.quality.samples).toBe(1);
  });

  it('honours a caller-supplied threshold', () => {
    const s = new PosteriorStore();
    s.updateQuality('k', true, { nowMs: NOW });
    expect(s.snapshot('k', NOW + 60_000, 30_000).staleness).toBe('stale');
  });
});
