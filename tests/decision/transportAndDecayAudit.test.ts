/**
 * Regression tests for the historical decision-audit findings:
 *  - transport reliability was penalised twice in the utility function;
 *  - the legacy pheromone field applied decay twice to the successful provider.
 */

import { describe, expect, it } from 'vitest';
import {
  riskSeverityForClass,
  utility,
  type UtilityScales,
  type UtilityWeights,
} from '../../src/decision/utilityEstimator';
import { PheromoneField } from '../../src/routing/ecosystemRouter';

const weights: UtilityWeights = { lambdaCost: 0.2, lambdaLatency: 0.15, lambdaRisk: 0.3 };
const scales: UtilityScales = { costUsd: 1, latencyMs: 10_000 };

describe('utility: transport is charged exactly once', () => {
  it('does not also charge transport unreliability as a risk penalty', () => {
    // Same quality and cost; only transport differs.
    const reliable = utility(
      { quality: 0.8, transport: 1, costUsd: 0.1, latencyMs: 100, riskSeverity: 0 },
      weights,
      scales
    );
    const flaky = utility(
      { quality: 0.8, transport: 0.5, costUsd: 0.1, latencyMs: 100, riskSeverity: 0 },
      weights,
      scales
    );
    // Exactly the delivery probability difference — nothing more.
    expect(reliable - flaky).toBeCloseTo(0.8 * 0.5, 10);
  });

  it('is monotonic in transport', () => {
    let previous = Number.NEGATIVE_INFINITY;
    for (const transport of [0, 0.25, 0.5, 0.75, 1]) {
      const u = utility(
        { quality: 0.7, transport, costUsd: 0.1, latencyMs: 100, riskSeverity: 0.5 },
        weights,
        scales
      );
      expect(u).toBeGreaterThan(previous);
      previous = u;
    }
  });

  it('uses the task risk class, not the candidate transport, for the risk term', () => {
    expect(riskSeverityForClass('low')).toBe(0);
    expect(riskSeverityForClass('medium')).toBeGreaterThan(0);
    expect(riskSeverityForClass('high')).toBeGreaterThan(riskSeverityForClass('medium')!);
    expect(riskSeverityForClass('restricted')).toBe(1);
    expect(riskSeverityForClass(undefined)).toBe(0);
  });

  it('penalises low quality more on a riskier task', () => {
    const lowRisk = utility(
      { quality: 0.5, transport: 1, costUsd: 0.1, latencyMs: 100, riskSeverity: 0 },
      weights,
      scales
    );
    const highRisk = utility(
      { quality: 0.5, transport: 1, costUsd: 0.1, latencyMs: 100, riskSeverity: 1 },
      weights,
      scales
    );
    expect(highRisk).toBeLessThan(lowRisk);
  });
});

describe('PheromoneField: decay is applied once per event', () => {
  it('does not decay the successful provider twice', () => {
    const field = new PheromoneField(0.5, 1);
    field.record('prov-a', true, 1);
    // First event: nothing to evaporate yet, so the trail is the deposit.
    expect(field.get('prov-a')).toBeCloseTo(1, 10);

    field.record('prov-a', true, 1);
    // Second event: the trail evaporates ONCE (1 -> 0.5) and then receives
    // the deposit (0.5 -> 1.5). A second decay would have produced 1.25.
    expect(field.get('prov-a')).toBeCloseTo(1.5, 10);
  });

  it('decays every provider exactly once per event', () => {
    const field = new PheromoneField(0.5, 1);
    field.record('prov-a', true, 1);
    field.record('prov-b', true, 1);
    // prov-a: 1 -> 0.5 (evaporated once, no deposit). prov-b: 0 -> 1.
    expect(field.get('prov-a')).toBeCloseTo(0.5, 10);
    expect(field.get('prov-b')).toBeCloseTo(1, 10);
  });

  it('leaves other providers untouched by a failure', () => {
    const field = new PheromoneField(0.5, 1);
    field.record('prov-a', true, 1);
    field.record('prov-b', false);
    expect(field.get('prov-a')).toBeCloseTo(0.5, 10);
    expect(field.get('prov-b')).toBe(0);
  });
});
