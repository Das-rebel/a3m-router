/**
 * Canonical candidate identity contract (V4 Phase 1).
 *
 * One identity function is shared by selector, updater, replay, feedback
 * attribution, ecology and the event ledger.
 */

import { describe, expect, it } from 'vitest';
import {
  CANDIDATE_IDENTITY_SCHEMA_VERSION,
  CandidateIdentityError,
  UNKNOWN_MODEL_VERSION,
  candidateIdentity,
  isCandidateIdentity,
  normalizeModelVersion,
  parseCandidateIdentity,
  sameCandidate,
} from '../../src/identity/candidateIdentity';
import { candidateIdentity as candidateIdentityFromStore } from '../../src/decision/posteriorStore';
import { ecologyKey } from '../../src/ecology/pheromoneField';

describe('canonical candidate identity', () => {
  it('formats provider/model@modelVersion and is version-isolated', () => {
    expect(CANDIDATE_IDENTITY_SCHEMA_VERSION).toBe('candidate-identity-v1');
    expect(candidateIdentity('openai', 'gpt-4o', '2024-08-06')).toBe('openai/gpt-4o@2024-08-06');
    expect(candidateIdentity('p', 'm', '1')).not.toBe(candidateIdentity('p', 'm', '2'));
  });

  it('allows "/" inside the model name (e.g. OpenRouter) and parses it back', () => {
    const id = candidateIdentity('openrouter', 'anthropic/claude-3.5-sonnet', '2');
    expect(id).toBe('openrouter/anthropic/claude-3.5-sonnet@2');
    expect(parseCandidateIdentity(id)).toEqual({
      provider: 'openrouter',
      model: 'anthropic/claude-3.5-sonnet',
      modelVersion: '2',
    });
  });

  it('rejects empty or malformed parts instead of inventing an identity', () => {
    expect(() => candidateIdentity('', 'm', '1')).toThrow(CandidateIdentityError);
    expect(() => candidateIdentity('p', '', '1')).toThrow(CandidateIdentityError);
    expect(() => candidateIdentity('p', 'm', '')).toThrow(CandidateIdentityError);
    expect(() => candidateIdentity('p/x', 'm', '1')).toThrow(/must not contain/);
    expect(() => candidateIdentity('p', 'm', '1@2')).toThrow(/must not contain/);
  });

  it('parse returns null for malformed ids and isCandidateIdentity agrees', () => {
    for (const bad of ['', 'no-slash', '/@1', 'p/@1', 'p/m@', 'p/m', 42 as unknown as string]) {
      expect(parseCandidateIdentity(bad)).toBeNull();
      expect(isCandidateIdentity(bad)).toBe(false);
    }
    expect(isCandidateIdentity('p/m@1')).toBe(true);
  });

  it('model version missing is an explicit unknown placeholder, never inherited from another version', () => {
    expect(UNKNOWN_MODEL_VERSION).toBe('unknown');
    expect(normalizeModelVersion(undefined)).toBe('unknown');
    expect(normalizeModelVersion('  ')).toBe('unknown');
    expect(normalizeModelVersion(' 2 ')).toBe('2');
    expect(candidateIdentity('p', 'm', normalizeModelVersion(null))).toBe('p/m@unknown');
  });

  it('sameCandidate compares parsed parts, not raw strings', () => {
    expect(sameCandidate('p/m@1', 'p/m@1')).toBe(true);
    expect(sameCandidate('p/m@1', 'p/m@2')).toBe(false);
    expect(sameCandidate('invalid', 'p/m@1')).toBe(false);
  });

  it('posteriorStore re-exports the same function (no second implementation)', () => {
    expect(candidateIdentityFromStore).toBe(candidateIdentity);
  });

  it('ecology keys stay byte-identical to the historical niche|provider|model@version format', () => {
    expect(ecologyKey({ niche: 'coding', provider: 'p', model: 'm', modelVersion: '1' })).toBe('coding|p|m@1');
  });
});
