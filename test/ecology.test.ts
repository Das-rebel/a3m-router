/**
 * Stage E: ecological memory (time-decayed niche pheromones + response thresholds).
 */

import { describe, expect, it } from 'vitest';
import {
  AVAILABILITY_PHEROMONE,
  NichePheromoneField,
  decayFactor,
  ecologyKey,
} from '../src/ecology/pheromoneField';
import { ResponseThresholdStore, activation } from '../src/ecology/nicheThresholds';
import { EcologicalMemory } from '../src/ecology/ecologicalMemory';

const DAY = 24 * 60 * 60 * 1000;
const parts = { niche: 'coding', provider: 'p', model: 'm', modelVersion: '1' };

describe('time-based decay', () => {
  it('halves after one half-life and never increases', () => {
    expect(decayFactor(0, DAY)).toBe(1);
    expect(decayFactor(DAY, DAY)).toBeCloseTo(0.5, 12);
    expect(decayFactor(2 * DAY, DAY)).toBeCloseTo(0.25, 12);
    expect(decayFactor(-5, DAY)).toBe(1);
    expect(decayFactor(DAY, 0)).toBe(0);
  });

  it('decays by elapsed time, not request count', () => {
    const f = new NichePheromoneField(AVAILABILITY_PHEROMONE);
    const k = ecologyKey(parts);
    f.deposit(k, 1, 0);
    const atT0 = f.get(k, 0);
    const atHalf = f.get(k, AVAILABILITY_PHEROMONE.halfLifeMs);
    expect(atHalf).toBeCloseTo(atT0 * 0.5, 10);
    // Reading again later does not decay faster than elapsed time implies.
    expect(f.get(k, AVAILABILITY_PHEROMONE.halfLifeMs)).toBeCloseTo(atHalf, 12);
  });
});

describe('niche pheromone field', () => {
  it('isolates model versions', () => {
    const f = new NichePheromoneField();
    f.deposit(ecologyKey(parts), 1, 0);
    expect(f.get(ecologyKey({ ...parts, modelVersion: '2' }), 0)).toBe(0);
  });

  it('isolates niches', () => {
    const f = new NichePheromoneField();
    f.deposit(ecologyKey(parts), 1, 0);
    expect(f.get(ecologyKey({ ...parts, niche: 'reasoning' }), 0)).toBe(0);
  });

  it('clamps quality and ignores non-finite values', () => {
    const f = new NichePheromoneField();
    const k = ecologyKey(parts);
    f.deposit(k, 5, 0);
    const hi = f.get(k, 0);
    f.reset();
    f.deposit(k, Number.NaN, 0);
    expect(f.get(k, 0)).toBe(0);
    expect(hi).toBeGreaterThan(0);
  });
});

describe('response thresholds', () => {
  it('activation is a probability-like, monotone curve through the threshold', () => {
    expect(activation(0, 0.5)).toBe(0);
    expect(activation(0.5, 0.5)).toBeCloseTo(0.5, 12);
    expect(activation(1, 0.5)).toBeGreaterThan(activation(0.2, 0.5));
    for (const s of [1e-12, 1e-3, 0.5, 10, 1e12]) {
      const a = activation(s, 0.5);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(1);
    }
  });

  it('is numerically stable at extremes', () => {
    expect(activation(1e300, 1e-300)).toBeCloseTo(1, 12);
    expect(activation(1e-300, 1e300)).toBeCloseTo(0, 12);
    expect(Number.isFinite(activation(Number.MIN_VALUE, Number.MAX_VALUE))).toBe(true);
  });

  it('uses a learned threshold only after the minimum sample count', () => {
    const t = new ResponseThresholdStore(0.5, 3, 0.2);
    const k = 'x';
    expect(t.effectiveThreshold(k)).toBe(0.5);
    t.observe(k, 0.9, false);
    t.observe(k, 0.9, false);
    expect(t.effectiveThreshold(k)).toBe(0.5); // still unsupported
    t.observe(k, 0.9, false);
    expect(t.effectiveThreshold(k)).toBeGreaterThan(0.5); // failures raised it
    expect(t.effectiveThreshold(k)).not.toBe(0.5);
  });

  it('clamps thresholds to a safe positive range', () => {
    const t = new ResponseThresholdStore();
    for (let i = 0; i < 500; i++) t.observe('k', 1e-9, true);
    expect(t.getState('k').threshold).toBeGreaterThan(0);
    expect(Number.isFinite(t.getState('k').threshold)).toBe(true);
  });
});

describe('ecological memory', () => {
  it('keeps unexplored candidates reachable via the exploration floor', () => {
    const m = new EcologicalMemory({ explorationFloor: 0.05 });
    const s = m.score(parts, 0.5, 0);
    expect(s.score).toBeGreaterThanOrEqual(0.05);
    expect(m.applyFloor({ a: 0, b: 0.4 })).toEqual({ a: 0.05, b: 0.4 });
  });

  it('verified quality raises the trail; there is no transport entry point', () => {
    const m = new EcologicalMemory();
    const before = m.score(parts, 0.5, 0).pheromone;
    m.recordVerified(parts, 0.5, 1, 0);
    expect(m.score(parts, 0.5, 0).pheromone).toBeGreaterThan(before);
    // API surface: only recordVerified exists for learning.
    expect('recordSuccess' in m).toBe(false);
  });

  it('decays a trail over time', () => {
    const m = new EcologicalMemory();
    m.recordVerified(parts, 0.5, 1, 0);
    const t0 = m.score(parts, 0.5, 0).pheromone;
    const t1 = m.score(parts, 0.5, 30 * DAY).pheromone;
    expect(t1).toBeLessThan(t0);
  });
});
