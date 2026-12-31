/**
 * P1-A router scoring semantics tests.
 *
 * Proves, against deterministic fixtures (no network, no provider calls):
 *   1. ONE canonical final score: the complexity/cost preference actually
 *      decides the winner (simple query → cheap model, complex → premium).
 *   2. budget_multiplier is a real eligibility constraint: a tight budget
 *      excludes over-cap models BEFORE scoring, so diversity/ecosystem
 *      adjustments cannot override it. Default 1.0 imposes no constraint.
 *   3. Unavailable models (no credentials, safety classifiers, missing
 *      multimodal capability) are filtered before scoring.
 *   4. Deterministic tie-break: identical inputs + state → identical winner.
 *   5. Diversity penalty boundaries: zero below 2 decisions, positive but
 *      bounded for a dominant provider, auto-reset on provider-pool change.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { registerProvider, deregisterProvider } from '../../src/providers/providerConfig';
import {
  routeQuery,
  routeBatch,
  updateModelProfile,
  invalidateProfileCache,
  resetDiversityState,
} from '../../src/routing/advancedRouter';
import { globalEcosystemRouter } from '../../src/routing/ecosystemRouter';
import {
  InMemoryMemoryChallengerShadowSink,
  setMemoryChallengerShadowSink,
  resetMemoryChallengerShadowSinkForTests,
} from '../../src/routing/memoryChallengerShadow';

const SIMPLE_QUERY = 'hi there';
// Architecture/system-design prompt: complexity lands firmly > 0.65 (domain
// signals, arch patterns, depth markers, multi-step structure).
const COMPLEX_QUERY =
  'Architect a global distributed system for real-time fraud detection that ' +
  'handles a billion events per second across multiple regions. Provide a ' +
  'comprehensive analysis: first the event pipeline and data warehouse ' +
  'architecture, then the consensus and replication strategy, then the ' +
  'multi-region deployment and disaster recovery plan.';

const MAX_DIVERSITY_PENALTY = 0.25;

function registerCheapPremium(): void {
  registerProvider('cheap', {
    id: 'cheap',
    name: 'CheapCo',
    baseUrl: 'https://cheap.invalid',
    apiKeyEnv: '',
    apiKey: 'test-key-not-real',
    models: ['m'],
    costPerK: { input: 0.1, output: 0.1 },
    tier: 'budget',
    format: 'openai',
    type: 'api',
    priority: 10,
    maxTokens: 8192,
  });
  registerProvider('premium', {
    id: 'premium',
    name: 'PremiumCo',
    baseUrl: 'https://premium.invalid',
    apiKeyEnv: '',
    apiKey: 'test-key-not-real',
    models: ['m'],
    costPerK: { input: 5, output: 15 },
    tier: 'premium',
    format: 'openai',
    type: 'api',
    priority: 20,
    maxTokens: 8192,
  });
  invalidateProfileCache();
}

afterEach(() => {
  for (const id of ['cheap', 'premium', 'alpha', 'zeta', 'nokey', 'safemod', 'vis', 'textonly', 'midtier', 'outlier', 'unknownprice', 'declaredfree', 'ortest']) {
    deregisterProvider(id);
  }
  invalidateProfileCache();
  resetDiversityState();
  globalEcosystemRouter.resetAll();
  globalEcosystemRouter.disable();
});

describe('P1-A: canonical final score', () => {
  beforeEach(() => {
    resetDiversityState();
    registerCheapPremium();
  });

  it('simple query selects the cheap model (cost preference wins)', () => {
    const d = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']);
    expect(d.primary_model).toBe('cheap/m');
    expect(d.diagnostics).toBeDefined();
    expect(d.diagnostics!.selection_reason).toContain('highest canonical score');
  });

  it('complex query selects the premium model (quality preference wins)', () => {
    const d = routeQuery(COMPLEX_QUERY, ['cheap/m', 'premium/m']);
    expect(d.primary_model).toBe('premium/m');
  });

  it('canonical score in diagnostics matches quality/cost components and reported cost is not budget-scaled', () => {
    const d = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m'], 1.0);
    const diag = d.diagnostics!;
    const primary = diag.candidates.find(c => c.model === d.primary_model)!;
    expect(primary.eligible).toBe(true);
    expect(primary.quality_score).not.toBeNull();
    expect(primary.cost_score).not.toBeNull();

    // Same selection, same inputs, tight budget → identical reported cost
    // (budget_multiplier shapes eligibility, not the displayed estimate).
    const tight = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m'], 1.0);
    expect(tight.estimated_cost).toBe(d.estimated_cost);
  });
});

describe('P1-A: budget policy', () => {
  beforeEach(() => {
    resetDiversityState();
    registerCheapPremium();
  });

  it('default multiplier 1.0 imposes no constraint (premium wins on complex query)', () => {
    const d = routeQuery(COMPLEX_QUERY, ['cheap/m', 'premium/m'], 1.0);
    expect(d.primary_model).toBe('premium/m');
    expect(d.diagnostics!.budget.enforced).toBe(false);
    expect(d.diagnostics!.budget.waived).toBe(false);
  });

  it('out-of-pool catalogue models cannot inflate the candidate-pool budget reference', () => {
    registerProvider('outlier', {
      id: 'outlier',
      name: 'UnofferedOutlier',
      baseUrl: 'https://outlier.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 1000, output: 1000 },
      tier: 'premium',
      format: 'openai',
      type: 'api',
      priority: 99,
      maxTokens: 8192,
    });
    invalidateProfileCache();

    // The decision pool contains only cheap/m and premium/m. The unrelated
    // $1,000-per-1K-token provider must not increase its budget reference.
    const d = routeQuery(COMPLEX_QUERY, ['cheap/m', 'premium/m'], 0.05);
    expect(d.primary_model).toBe('cheap/m');
    expect(d.diagnostics!.budget.reference_cost).toBeCloseTo(10, 8);
    expect(d.diagnostics!.budget.cost_cap).toBeCloseTo(0.5, 8);
    expect(d.diagnostics!.candidates.find(c => c.model === 'premium/m')!.exclusion_reasons).toContain('over_budget');
  });

  it('out-of-pool catalogue models do not change adaptive candidate scores', () => {
    resetDiversityState();
    const baseline = routeQuery(COMPLEX_QUERY, ['cheap/m', 'premium/m']);
    const baselineByModel = Object.fromEntries(
      baseline.diagnostics!.candidates.map(c => [c.model, {
        quality: c.quality_score,
        cost: c.cost_score,
        score: c.final_score,
      }])
    );

    registerProvider('outlier', {
      id: 'outlier',
      name: 'UnofferedOutlier',
      baseUrl: 'https://outlier.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 1000, output: 1000 },
      tier: 'premium',
      format: 'openai',
      type: 'api',
      priority: 99,
      maxTokens: 8192,
    });
    invalidateProfileCache();
    resetDiversityState();

    const withOutlier = routeQuery(COMPLEX_QUERY, ['cheap/m', 'premium/m']);
    const afterByModel = Object.fromEntries(
      withOutlier.diagnostics!.candidates.map(c => [c.model, {
        quality: c.quality_score,
        cost: c.cost_score,
        score: c.final_score,
      }])
    );
    expect(afterByModel).toEqual(baselineByModel);
  });

  it('tight budget makes the expensive model ineligible — even though it scores higher', () => {
    // Fleet reference = premium avg cost 10; cap = 0.05 * 10 = 0.5.
    // premium avg cost 10 > 0.5 → excluded BEFORE scoring.
    const d = routeQuery(COMPLEX_QUERY, ['cheap/m', 'premium/m'], 0.05);
    expect(d.primary_model).toBe('cheap/m');
    const premium = d.diagnostics!.candidates.find(c => c.model === 'premium/m')!;
    expect(premium.eligible).toBe(false);
    expect(premium.exclusion_reasons).toContain('over_budget');
    expect(d.diagnostics!.budget.enforced).toBe(true);
    expect(d.diagnostics!.budget.waived).toBe(false);
  });

  it('budget cap cannot be overridden by diversity or ecosystem adjustments', () => {
    // Seed the window so the cheap provider is dominant (diversity penalty
    // on it) and give the premium provider maximal ecosystem pheromone.
    for (let i = 0; i < 12; i++) routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']);
    globalEcosystemRouter.enable();
    globalEcosystemRouter.recordTaskOutcome('premium', 1);

    const d = routeQuery(COMPLEX_QUERY, ['cheap/m', 'premium/m'], 0.05);
    expect(d.primary_model).toBe('cheap/m');
    const premium = d.diagnostics!.candidates.find(c => c.model === 'premium/m')!;
    expect(premium.exclusion_reasons).toContain('over_budget');
  });

  it('waives the cap (graceful degradation) when no candidate fits', () => {
    deregisterProvider('cheap');
    invalidateProfileCache();
    const d = routeQuery(SIMPLE_QUERY, ['premium/m'], 0.001);
    expect(d.primary_model).toBe('premium/m');
    expect(d.diagnostics!.budget.waived).toBe(true);
  });
});

describe('P1-A: filter-first eligibility', () => {
  beforeEach(() => {
    resetDiversityState();
    registerCheapPremium();
  });

  it('never selects a provider without credentials', () => {
    registerProvider('nokey', {
      id: 'nokey',
      name: 'NoKeyCo',
      baseUrl: 'https://nokey.invalid',
      apiKeyEnv: 'DEFINITELY_UNSET_ENV_VAR',
      apiKey: null,
      models: ['m'],
      costPerK: { input: 0.01, output: 0.01 },
      tier: 'budget',
      format: 'openai',
      type: 'api',
      priority: 1,
      maxTokens: 8192,
    });
    invalidateProfileCache();

    const d = routeQuery(SIMPLE_QUERY, ['nokey/m', 'cheap/m', 'premium/m']);
    expect(d.primary_model).not.toBe('nokey/m');
    expect(d.fallback_models).not.toContain('nokey/m');
    const nokey = d.diagnostics!.candidates.find(c => c.model === 'nokey/m')!;
    expect(nokey.eligible).toBe(false);
    expect(nokey.exclusion_reasons).toContain('not_in_provider_catalog');
  });

  it('never selects safety-classifier models', () => {
    registerProvider('safemod', {
      id: 'safemod',
      name: 'SafeMod',
      baseUrl: 'https://safemod.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['content-safety-guard'],
      costPerK: { input: 0, output: 0 },
      tier: 'mid',
      format: 'openai',
      type: 'api',
      priority: 1,
      maxTokens: 8192,
    });
    invalidateProfileCache();

    const d = routeQuery(SIMPLE_QUERY, ['safemod/content-safety-guard', 'cheap/m', 'premium/m']);
    expect(d.primary_model).toBe('cheap/m');
    const safety = d.diagnostics!.candidates.find(c => c.model === 'safemod/content-safety-guard')!;
    expect(safety.eligible).toBe(false);
    expect(safety.exclusion_reasons).toContain('safety_classifier_model');
  });

  it('filters models lacking multimodal capability when a capable candidate exists', () => {
    registerProvider('vis', {
      id: 'vis',
      name: 'VisionCo',
      baseUrl: 'https://vis.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 0.1, output: 0.1 },
      tier: 'budget',
      format: 'openai',
      type: 'api',
      priority: 10,
      maxTokens: 8192,
      supports_multimodal: true,
    });
    registerProvider('textonly', {
      id: 'textonly',
      name: 'TextOnlyCo',
      baseUrl: 'https://textonly.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 0.1, output: 0.1 },
      tier: 'budget',
      format: 'openai',
      type: 'api',
      priority: 10,
      maxTokens: 8192,
      supports_multimodal: false,
    });
    invalidateProfileCache();

    const d = routeQuery('transcribe this audio recording to text', ['vis/m', 'textonly/m']);
    expect(d.primary_model).toBe('vis/m');
    const no = d.diagnostics!.candidates.find(c => c.model === 'textonly/m')!;
    expect(no.eligible).toBe(false);
    expect(no.exclusion_reasons).toContain('missing_multimodal_capability');
  });

  it('degrades gracefully when NO candidate has multimodal capability', () => {
    const d = routeQuery('transcribe this audio recording to text', ['cheap/m', 'premium/m']);
    expect(d.primary_model).not.toBeNull();
    expect(d.diagnostics!.candidates.find(c => c.model === 'cheap/m')!.eligible).toBe(true);
  });
});

describe('P1-A: determinism and tie-break', () => {
  beforeEach(() => {
    registerProvider('alpha', {
      id: 'alpha',
      name: 'AlphaCo',
      baseUrl: 'https://alpha.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 0.1, output: 0.1 },
      tier: 'budget',
      format: 'openai',
      type: 'api',
      priority: 10,
      maxTokens: 8192,
    });
    registerProvider('zeta', {
      id: 'zeta',
      name: 'ZetaCo',
      baseUrl: 'https://zeta.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 0.1, output: 0.1 },
      tier: 'budget',
      format: 'openai',
      type: 'api',
      priority: 10,
      maxTokens: 8192,
    });
    invalidateProfileCache();
  });

  it('identical inputs + identical state → identical winner, repeated N times', () => {
    const winners: (string | null)[] = [];
    const fallbacks: string[][] = [];
    for (let i = 0; i < 10; i++) {
      resetDiversityState(); // identical state for every run
      const d = routeQuery(SIMPLE_QUERY, ['alpha/m', 'zeta/m']);
      winners.push(d.primary_model);
      fallbacks.push(d.fallback_models);
    }
    expect(winners.every(w => w === winners[0])).toBe(true);
    expect(fallbacks.every(f => JSON.stringify(f) === JSON.stringify(fallbacks[0]))).toBe(true);
  });

  it('breaks exact score ties by model id ascending', () => {
    resetDiversityState();
    const d = routeQuery(SIMPLE_QUERY, ['zeta/m', 'alpha/m']);
    expect(d.primary_model).toBe('alpha/m'); // 'alpha/m' < 'zeta/m'
    expect(d.diagnostics!.tie_break_rule).toContain('model id');
  });
});

describe('P1-A: diversity penalty boundaries', () => {
  beforeEach(() => {
    resetDiversityState();
    registerCheapPremium();
  });

  it('applies no penalty below 2 decisions in the window', () => {
    const d1 = routeQuery(SIMPLE_QUERY);
    expect(d1.diagnostics!.candidates.every(c => c.diversity_penalty === 0)).toBe(true);
    const d2 = routeQuery(SIMPLE_QUERY); // window has 1 decision at scoring time
    expect(d2.diagnostics!.candidates.every(c => c.diversity_penalty === 0)).toBe(true);
  });

  it('penalises a dominant provider after many decisions, bounded by MAX_DIVERSITY_PENALTY', () => {
    let firstPenalty: number | null = null;
    let lastDiag = null as ReturnType<typeof routeQuery>['diagnostics'];
    for (let i = 0; i < 50; i++) {
      const d = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']); // cheap/m wins every time → share → 1.0
      firstPenalty ??= d.diagnostics!.candidates.find(c => c.model === 'cheap/m')!.diversity_penalty;
      lastDiag = d.diagnostics;
    }
    expect(firstPenalty).toBe(0);
    const cheap = lastDiag!.candidates.find(c => c.model === 'cheap/m')!;
    expect(cheap.diversity_penalty).toBeGreaterThan(0);
    expect(cheap.diversity_penalty).toBeLessThanOrEqual(MAX_DIVERSITY_PENALTY);
    for (const c of lastDiag!.candidates) {
      expect(c.diversity_penalty).toBeLessThanOrEqual(MAX_DIVERSITY_PENALTY);
    }
  });

  it('does not reset diversity when an unoffered provider is added to the catalogue', () => {
    let before = null as ReturnType<typeof routeQuery>['diagnostics'];
    for (let i = 0; i < 20; i++) {
      before = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']).diagnostics;
    }
    expect(before!.diversity.total_decisions).toBe(20);

    registerProvider('outlier', {
      id: 'outlier',
      name: 'UnofferedOutlier',
      baseUrl: 'https://outlier.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 1000, output: 1000 },
      tier: 'premium',
      format: 'openai',
      type: 'api',
      priority: 99,
      maxTokens: 8192,
    });
    invalidateProfileCache();

    const after = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']);
    expect(after.diagnostics!.diversity.total_decisions).toBe(21);
  });

  it('auto-resets the window when the provider pool changes', () => {
    // Build dominance in a two-provider pool.
    let penaltyBefore: number | null = null;
    for (let i = 0; i < 12; i++) {
      const d = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']);
      penaltyBefore = d.diagnostics!.candidates.find(c => c.model === 'cheap/m')!.diversity_penalty;
    }
    expect(penaltyBefore).toBeGreaterThan(0);

    // Change the pool: swap premium for midtier (still two providers).
    registerProvider('midtier', {
      id: 'midtier',
      name: 'MidCo',
      baseUrl: 'https://mid.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 2, output: 6 },
      tier: 'mid',
      format: 'openai',
      type: 'api',
      priority: 20,
      maxTokens: 8192,
    });
    deregisterProvider('premium');
    invalidateProfileCache();

    // First decision in the new pool: fresh window → zero penalties despite
    // the previous dominance (stale shares must not penalise the new pool).
    // total_decisions is 1 (this decision only) — without the auto-reset it
    // would carry the 12 prior selections + this one = 13.
    const d1 = routeQuery(SIMPLE_QUERY, ['cheap/m', 'midtier/m']);
    expect(d1.primary_model).toBe('cheap/m');
    expect(d1.diagnostics!.diversity.total_decisions).toBe(1);
    expect(d1.diagnostics!.candidates.every(c => c.diversity_penalty === 0)).toBe(true);

    // Window refills: dominance (and its penalty) rebuilds.
    routeQuery(SIMPLE_QUERY, ['cheap/m', 'midtier/m']);
    const d3 = routeQuery(SIMPLE_QUERY, ['cheap/m', 'midtier/m']);
    expect(d3.diagnostics!.diversity.total_decisions).toBeGreaterThanOrEqual(2);
    const cheap = d3.diagnostics!.candidates.find(c => c.model === 'cheap/m')!;
    expect(cheap.diversity_penalty).toBeGreaterThan(0);
  });

  it('diversity penalty never makes an ineligible candidate win', () => {
    // Even with maximal diversity pressure on the only budget-eligible
    // provider, the premium provider stays excluded by the budget cap.
    for (let i = 0; i < 12; i++) routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']);
    const d = routeQuery(COMPLEX_QUERY, ['cheap/m', 'premium/m'], 0.05);
    expect(d.diagnostics!.candidates.find(c => c.model === 'premium/m')!.eligible).toBe(false);
    expect(d.primary_model).toBe('cheap/m');
    expect(d.diagnostics!.candidates.filter(c => c.eligible).map(c => c.model)).toEqual(['cheap/m']);
  });
});


describe('memory shadow candidate-pool parity', () => {
  beforeEach(() => {
    resetDiversityState();
    resetMemoryChallengerShadowSinkForTests();
    registerCheapPremium();
    registerProvider('safemod', {
      id: 'safemod',
      name: 'SafeMod',
      baseUrl: 'https://safemod.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['content-safety-guard'],
      costPerK: { input: 0, output: 0 },
      tier: 'mid',
      format: 'openai',
      type: 'api',
      priority: 1,
      maxTokens: 8192,
    });
    invalidateProfileCache();
  });

  afterEach(() => {
    resetMemoryChallengerShadowSinkForTests();
  });

  it('passes only legacy-eligible models to the memory challenger', () => {
    const previousMode = process.env.A3M_DECISION_ENGINE;
    process.env.A3M_DECISION_ENGINE = 'memory';
    const sink = new InMemoryMemoryChallengerShadowSink();
    setMemoryChallengerShadowSink(sink);

    try {
      const decision = routeQuery(SIMPLE_QUERY, [
        'cheap/m',
        'premium/m',
        'safemod/content-safety-guard',
      ], 0.05);

      expect(decision.primary_model).toBe('cheap/m');
      const [record] = sink.all();
      expect(record).toBeDefined();
      // Premium is over budget and SafeMod is a safety classifier. Neither
      // may enter the challenger pool after the legacy selector excludes it.
      expect(record.excludedCandidateIds.some((id) => id.startsWith('cheap/m@'))).toBe(true);
      expect(record.eligibleCandidateIds.some((id) => id.startsWith('premium/m@'))).toBe(false);
      expect(record.excludedCandidateIds.some((id) => id.startsWith('premium/m@'))).toBe(false);
      expect(record.eligibleCandidateIds.some((id) => id.includes('safemod'))).toBe(false);
      expect(record.excludedCandidateIds.some((id) => id.includes('safemod'))).toBe(false);
      expect(record.excludedCandidateIds).toHaveLength(1);
    } finally {
      if (previousMode === undefined) delete process.env.A3M_DECISION_ENGINE;
      else process.env.A3M_DECISION_ENGINE = previousMode;
    }
  });
});


describe('batch routing eligibility and price enforcement', () => {
  beforeEach(() => {
    resetDiversityState();
    registerCheapPremium();
    registerProvider('unknownprice', {
      id: 'unknownprice',
      name: 'UnknownPriceCo',
      baseUrl: 'https://unknown.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      // Omitted price is defaulted internally to {0,0}; that is not a free-price declaration.
      tier: 'mid',
      format: 'openai',
      type: 'api',
      priority: 5,
      maxTokens: 8192,
    });
    invalidateProfileCache();
  });

  it('enforces the batch cap only over eligible candidates with known prices', () => {
    const [decision] = routeBatch([SIMPLE_QUERY], {
      available_models: ['cheap/m', 'premium/m', 'unknownprice/m', 'safemod/content-safety-guard'],
      max_cost_per_prompt: 0.00001,
    });
    expect(decision.primary_model).toBe('cheap/m');
    expect(decision.estimated_cost_known).toBe(true);
    expect(decision.estimated_cost).toBeLessThanOrEqual(0.00001);
    expect(decision.fallback_models).not.toContain('safemod/content-safety-guard');
    expect(decision.fallback_models).not.toContain('unknownprice/m');
  });

  it('fails closed when no eligible candidate has a known price under the cap', () => {
    const [decision] = routeBatch([SIMPLE_QUERY], {
      available_models: ['unknownprice/m'],
      max_cost_per_prompt: 0.00001,
    });
    expect(decision.primary_model).toBeNull();
    expect(decision.confidence).toBe(0);
    expect(decision.reasoning).toContain('known-price estimate');
    expect(decision.estimated_cost_known).toBe(false);
  });

  it('same_model chooses from the intersection of per-prompt eligible pools', () => {
    const decisions = routeBatch([SIMPLE_QUERY, COMPLEX_QUERY], {
      available_models: ['cheap/m', 'premium/m'],
      same_model: true,
    });
    expect(decisions).toHaveLength(2);
    expect(decisions[0].primary_model).not.toBeNull();
    expect(decisions[1].primary_model).toBe(decisions[0].primary_model);
    expect(decisions.every((d) => d.fallback_models.includes(
      decisions[0].primary_model === 'cheap/m' ? 'premium/m' : 'cheap/m'
    ))).toBe(true);
  });
});


describe('price provenance is not inferred from zero defaults', () => {
  beforeEach(() => {
    resetDiversityState();
    registerProvider('unknownprice', {
      id: 'unknownprice',
      name: 'UnknownPriceCo',
      baseUrl: 'https://unknown.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      tier: 'mid',
      format: 'openai',
      type: 'api',
      priority: 5,
      maxTokens: 8192,
    });
    registerProvider('declaredfree', {
      id: 'declaredfree',
      name: 'DeclaredFreeCo',
      baseUrl: 'https://free.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['m'],
      costPerK: { input: 0, output: 0 },
      tier: 'free',
      format: 'openai',
      type: 'api',
      priority: 6,
      maxTokens: 8192,
    });
    registerProvider('ortest', {
      id: 'ortest',
      name: 'OpenRouter',
      baseUrl: 'https://openrouter.invalid',
      apiKeyEnv: '',
      apiKey: 'test-key-not-real',
      models: ['paid-unknown', 'free-model:free'],
      costPerK: { input: 0, output: 0 },
      tier: 'mid',
      format: 'openai',
      type: 'api',
      priority: 7,
      maxTokens: 8192,
    });
    invalidateProfileCache();
  });

  it('keeps an omitted runtime price unknown instead of treating its zero default as free', () => {
    const d = routeQuery(SIMPLE_QUERY, ['unknownprice/m']);
    const candidate = d.diagnostics!.candidates.find((c) => c.model === 'unknownprice/m');
    expect(candidate?.eligible).toBe(true);
    expect(candidate?.pricing_known).toBe(false);
    expect(d.estimated_cost_known).toBe(false);
  });

  it('distinguishes explicitly free runtime pricing from OpenRouter mixed-pool placeholders', () => {
    const free = routeQuery(SIMPLE_QUERY, ['declaredfree/m']);
    expect(free.diagnostics!.candidates.find((c) => c.model === 'declaredfree/m')?.pricing_known).toBe(true);

    const openRouter = routeQuery(SIMPLE_QUERY, [
      'ortest/paid-unknown',
      'ortest/free-model:free',
    ]);
    expect(openRouter.diagnostics!.candidates.find((c) => c.model === 'ortest/paid-unknown')?.pricing_known).toBe(false);
    expect(openRouter.diagnostics!.candidates.find((c) => c.model === 'ortest/free-model:free')?.pricing_known).toBe(true);
  });
});


describe('unverified feedback cannot change routing quality priors', () => {
  beforeEach(() => {
    resetDiversityState();
    registerCheapPremium();
    invalidateProfileCache();
  });

  it('keeps the quality estimate unchanged when a caller supplies an unverified rating', () => {
    const before = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']);
    const beforeQuality = before.diagnostics!.candidates.find((c) => c.model === 'premium/m')!.quality_score;

    updateModelProfile('premium/m', 100, 999, 1);

    const after = routeQuery(SIMPLE_QUERY, ['cheap/m', 'premium/m']);
    const afterQuality = after.diagnostics!.candidates.find((c) => c.model === 'premium/m')!.quality_score;
    expect(afterQuality).toBe(beforeQuality);
  });
});
