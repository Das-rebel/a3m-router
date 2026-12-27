import { describe, expect, it } from 'vitest';
import {
  ROUTERARENA_MANIFEST_SCHEMA_VERSION,
  selectRouterArenaModel,
  validateRouterArenaManifest,
  type RouterArenaManifest,
} from '../src/benchmark/routerArenaAdapter';
import type { RouteDecision } from '../src/routing/advancedRouter';
import { candidateIdentity } from '../src/identity/candidateIdentity';

const MODEL_KEY = 'openai/gpt-4o-mini';
const CANDIDATE_ID = candidateIdentity('openrouter', MODEL_KEY, '2026-12-01');

const PROFILES = {
  [MODEL_KEY]: {
    name: MODEL_KEY,
    provider: 'openrouter',
    modelVersion: '2026-12-01',
    cost_per_1k_input: 0.15,
    cost_per_1k_output: 0.6,
  },
};

function manifest(overrides: Partial<RouterArenaManifest> = {}): RouterArenaManifest {
  return {
    schemaVersion: ROUTERARENA_MANIFEST_SCHEMA_VERSION,
    decisionPolicy: 'legacy-stateless',
    priceManifest: {
      source: 'RouterArena/model_cost/model_profiles.yaml',
      asOf: '2026-12-27',
      sha256: 'a'.repeat(64),
      currency: 'USD',
      unit: 'USD per 1M tokens',
    },
    candidates: [
      {
        routerArenaModel: 'gpt-4o-mini',
        a3mModelKey: MODEL_KEY,
        candidateId: CANDIDATE_ID,
        costPerMillionUsd: { input: 0.15, output: 0.6 },
      },
    ],
    ...overrides,
  };
}

describe('RouterArena candidate manifest', () => {
  it('validates exact model identity, version and USD-per-million prices', () => {
    const validated = validateRouterArenaManifest(manifest(), PROFILES);
    expect(validated.a3mModelKeys).toEqual([MODEL_KEY]);
    expect(validated.byA3MModelKey.get(MODEL_KEY)?.routerArenaModel).toBe('gpt-4o-mini');
    expect(validated.candidatePoolSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('fails closed when a candidate is unavailable', () => {
    expect(() =>
      validateRouterArenaManifest(
        manifest({
          candidates: [{
            routerArenaModel: 'missing',
            a3mModelKey: 'missing/model',
            candidateId: candidateIdentity('missing', 'model', 'unknown'),
            costPerMillionUsd: { input: 0, output: 0 },
          }],
        }),
        PROFILES,
      ),
    ).toThrow(/unavailable or not configured/);
  });

  it('fails closed on price drift', () => {
    expect(() =>
      validateRouterArenaManifest(
        manifest({
          candidates: [{
            routerArenaModel: 'gpt-4o-mini',
            a3mModelKey: MODEL_KEY,
            candidateId: CANDIDATE_ID,
            costPerMillionUsd: { input: 0.16, output: 0.6 },
          }],
        }),
        PROFILES,
      ),
    ).toThrow(/Price mismatch/);
  });

  it('fails closed on a model-version mismatch', () => {
    expect(() =>
      validateRouterArenaManifest(
        manifest({
          candidates: [{
            routerArenaModel: 'gpt-4o-mini',
            a3mModelKey: MODEL_KEY,
            candidateId: candidateIdentity('openrouter', MODEL_KEY, 'unknown'),
            costPerMillionUsd: { input: 0.15, output: 0.6 },
          }],
        }),
        PROFILES,
      ),
    ).toThrow(/Canonical identity mismatch/);
  });

  it('rejects duplicate RouterArena aliases or duplicate A3M keys', () => {
    const one = manifest().candidates[0];
    expect(() =>
      validateRouterArenaManifest(
        manifest({ candidates: [one, { ...one, a3mModelKey: 'another/model', candidateId: candidateIdentity('another', 'model', '1') }] }),
        { ...PROFILES, 'another/model': { ...PROFILES[MODEL_KEY], name: 'another/model', provider: 'another', modelVersion: '1' } },
      ),
    ).toThrow(/Duplicate RouterArena model alias/);

    expect(() =>
      validateRouterArenaManifest(
        manifest({ candidates: [one, { ...one, routerArenaModel: 'another-router-alias' }] }),
        PROFILES,
      ),
    ).toThrow(/Duplicate A3M model key/);
  });

  it('routes only inside the manifest pool and resets diversity for every prompt', () => {
    const validated = validateRouterArenaManifest(manifest(), PROFILES);
    let resets = 0;
    let seenPrompt = '';
    let seenModels: string[] = [];
    let seenBudget = 0;
    const fakeDecision = { primary_model: MODEL_KEY } as RouteDecision;

    const selection = selectRouterArenaModel('Explain the code', validated, {
      resetDiversity: () => { resets++; },
      route: (prompt, availableModels, budgetMultiplier) => {
        seenPrompt = prompt;
        seenModels = availableModels;
        seenBudget = budgetMultiplier;
        return fakeDecision;
      },
    });

    expect(selection.routerArenaModel).toBe('gpt-4o-mini');
    expect(selection.a3mModelKey).toBe(MODEL_KEY);
    expect(selection.candidateId).toBe(CANDIDATE_ID);
    expect(selection.candidatePoolSha256).toBe(validated.candidatePoolSha256);
    expect(resets).toBe(1);
    expect(seenPrompt).toBe('Explain the code');
    expect(seenModels).toEqual([MODEL_KEY]);
    expect(seenBudget).toBe(1);
  });

  it('rejects a selector result outside the declared candidate pool', () => {
    const validated = validateRouterArenaManifest(manifest(), PROFILES);
    expect(() =>
      selectRouterArenaModel('test', validated, {
        resetDiversity: () => undefined,
        route: () => ({ primary_model: 'outside/model' } as RouteDecision),
      }),
    ).toThrow(/outside the declared RouterArena pool/);
  });
});
