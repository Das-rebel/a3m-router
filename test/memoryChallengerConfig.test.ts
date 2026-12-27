import { describe, it, expect } from 'vitest';
import {
  parseChallengerConstraintOverrides,
  CHALLENGER_CONSTRAINT_ENV_VARS,
  DEFAULT_CHALLENGER_CONSTRAINTS,
} from '../src/learning/memoryChallenger';
import { resolveChallengerConstraintsFromEnv } from '../src/routing/memoryChallengerShadow';

describe('memory challenger constraint overrides', () => {
  it('returns no overrides when nothing is configured', () => {
    const { constraints, invalid } = parseChallengerConstraintOverrides({});
    expect(constraints).toEqual({});
    expect(invalid).toEqual([]);
  });

  it('reads the quality bar from the environment', () => {
    const { constraints, invalid } = parseChallengerConstraintOverrides({
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality]: '0.82',
      [CHALLENGER_CONSTRAINT_ENV_VARS.minTransportReliability]: '0.9',
      [CHALLENGER_CONSTRAINT_ENV_VARS.minUsabilityRate]: '0.75',
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedVerdicts]: '5',
      [CHALLENGER_CONSTRAINT_ENV_VARS.budgetUsd]: '0.25',
      [CHALLENGER_CONSTRAINT_ENV_VARS.maxP95LatencyMs]: '8000',
      [CHALLENGER_CONSTRAINT_ENV_VARS.maxAgeMs]: '60000',
    });
    expect(invalid).toEqual([]);
    expect(constraints).toEqual({
      minVerifiedQuality: 0.82,
      minTransportReliability: 0.9,
      minUsabilityRate: 0.75,
      minVerifiedVerdicts: 5,
      budgetUsd: 0.25,
      maxP95LatencyMs: 8000,
      maxAgeMs: 60000,
    });
  });

  it('ignores invalid values instead of clamping them, and reports them', () => {
    const { constraints, invalid } = parseChallengerConstraintOverrides({
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality]: '1.4',
      [CHALLENGER_CONSTRAINT_ENV_VARS.minUsabilityRate]: 'not-a-number',
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedVerdicts]: '2.5',
      [CHALLENGER_CONSTRAINT_ENV_VARS.budgetUsd]: '-1',
    });
    expect(constraints).toEqual({});
    expect(invalid).toHaveLength(4);
    expect(invalid.join(' ')).toContain(CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality);
  });

  it('treats blank values as unset', () => {
    const { constraints, invalid } = parseChallengerConstraintOverrides({
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality]: '   ',
    });
    expect(constraints).toEqual({});
    expect(invalid).toEqual([]);
  });

  it('accepts boundary values', () => {
    const { constraints, invalid } = parseChallengerConstraintOverrides({
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality]: '0',
      [CHALLENGER_CONSTRAINT_ENV_VARS.minTransportReliability]: '1',
    });
    expect(invalid).toEqual([]);
    expect(constraints.minVerifiedQuality).toBe(0);
    expect(constraints.minTransportReliability).toBe(1);
  });

  it('keeps built-in defaults for keys that are not overridden', () => {
    const { constraints } = parseChallengerConstraintOverrides({
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality]: '0.9',
    });
    expect(constraints.minVerifiedQuality).toBe(0.9);
    expect(constraints.minTransportReliability).toBeUndefined();
    expect(DEFAULT_CHALLENGER_CONSTRAINTS.minTransportReliability).toBe(0.6);
  });

  it('memoises the resolved environment configuration', () => {
    const first = resolveChallengerConstraintsFromEnv({
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality]: '0.7',
    });
    const second = resolveChallengerConstraintsFromEnv({
      [CHALLENGER_CONSTRAINT_ENV_VARS.minVerifiedQuality]: '0.7',
    });
    expect(second.constraints.minVerifiedQuality).toBe(0.7);
    expect(second.constraints).toBe(first.constraints);
  });
});

describe('memory challenger objective', () => {
  it('parses a valid objective from the environment', () => {
    const { constraints, invalid } = parseChallengerConstraintOverrides({
      [CHALLENGER_CONSTRAINT_ENV_VARS.objective]: 'verified_success',
    });
    expect(invalid).toEqual([]);
    expect(constraints.objective).toBe('verified_success');
  });

  it('reports an invalid objective instead of silently defaulting', () => {
    const { constraints, invalid } = parseChallengerConstraintOverrides({
      [CHALLENGER_CONSTRAINT_ENV_VARS.objective]: 'cheapest',
    });
    expect(constraints.objective).toBeUndefined();
    expect(invalid).toHaveLength(1);
    expect(invalid[0]).toContain('A3M_MEMORY_OBJECTIVE');
  });
});
