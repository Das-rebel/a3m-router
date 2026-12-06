/**
 * Cost accounting consistency tests (P0-B).
 *
 * Canonical unit: USD per 1,000,000 tokens. All paths (chat handler style,
 * legacy CostTracker) must agree on this unit and on rates resolution.
 * Fixture-based, no network.
 */
import { describe, it, expect } from 'vitest';
import {
  calculateCost,
  estimateCost,
  findRatesForModel,
  normalizeRates,
  TokenUsage,
  RatesPerMillion,
} from '../../src/utils/costCalc';
import { CostTracker } from '../../src/cost/costTracker';
import { BudgetEnforcer, BudgetExceededError } from '../../src/cost/budgetEnforcer';
import { BudgetEnforcer as BudgetEnforcerFromCostTracker } from '../../src/cost/costTracker';
import { DEFAULT_PROVIDERS } from '../../src/providers/providerConfig';
import { estimateCost as estimateCostFromTokens } from '../../src/utils/tokenUtils';

// Reference fixture: gpt-4o-class pricing, USD per 1M tokens.
const RATES: RatesPerMillion = { input: 2.5, output: 10 };
const FIXTURE_USAGE: TokenUsage = { inputTokens: 1000, outputTokens: 1000 };

describe('calculateCost (canonical arithmetic)', () => {
  it('computes the required reference case: 1000 in + 1000 out @ 2.5/10 per 1M = $0.0125 exactly', () => {
    const result = calculateCost(FIXTURE_USAGE, RATES);
    expect(result.total).toBe(0.0125); // 1000/1e6*2.5 + 1000/1e6*10
    expect(result.input).toBe(0.0025);
    expect(result.output).toBe(0.01);
    expect(result.known).toBe(true);
    expect(result.status).toBe('known');
    expect(result.currency).toBe('USD');
  });

  it('returns 0 for missing usage (0/0 tokens)', () => {
    const result = calculateCost({ inputTokens: 0, outputTokens: 0 }, RATES);
    expect(result.total).toBe(0);
    expect(result.known).toBe(true);
  });

  it('handles asymmetric input/output usage', () => {
    // 1.5M input @ 2.5 = $3.75; 0.5M output @ 10 = $5.00
    const result = calculateCost({ inputTokens: 1_500_000, outputTokens: 500_000 }, RATES);
    expect(result.input).toBe(3.75);
    expect(result.output).toBe(5);
    expect(result.total).toBe(8.75);
  });

  it('flags unknown pricing instead of guessing rates', () => {
    for (const rates of [null, undefined]) {
      const result = calculateCost(FIXTURE_USAGE, rates);
      expect(result.known).toBe(false);
      expect(result.status).toBe('unknown');
      expect(result.total).toBe(0);
      expect(result.input).toBe(0);
      expect(result.output).toBe(0);
    }
  });

  it('treats zero rates as known-zero, not unknown', () => {
    const result = calculateCost(FIXTURE_USAGE, { input: 0, output: 0 });
    expect(result.known).toBe(true);
    expect(result.total).toBe(0);
  });

  it('estimateCost uses the same arithmetic (caller labels it as an estimate)', () => {
    expect(estimateCost(1000, 1000, RATES).total).toBe(calculateCost(FIXTURE_USAGE, RATES).total);
  });

  it('normalizeRates passes per-million values through and nulls stay null', () => {
    expect(normalizeRates(RATES)).toEqual(RATES);
    expect(normalizeRates(null)).toBeNull();
    expect(normalizeRates(undefined)).toBeNull();
  });
});

describe('findRatesForModel (rate resolution)', () => {
  it('resolves zero-cost local providers as known-zero (ollama)', () => {
    expect(findRatesForModel('ollama', 'llama3')).toEqual({ input: 0, output: 0 });
    expect(findRatesForModel('lmstudio', 'whatever')).toEqual({ input: 0, output: 0 });
    expect(findRatesForModel('vllm', 'whatever')).toEqual({ input: 0, output: 0 });
  });

  it('strips provider-prefixed model ids ("openai/gpt-4o")', () => {
    expect(findRatesForModel('openai', 'openai/gpt-4o')).toEqual({ input: 2.5, output: 10 });
  });

  it('resolves nested model ids via reverse lookup when provider is unknown', () => {
    // "anthropic/claude-3-opus" -> strip prefix -> anthropic provider default
    expect(findRatesForModel(null, 'anthropic/claude-3-opus')).toEqual({ input: 3, output: 15 });
  });

  it('falls back to the provider default rate for unlisted models', () => {
    expect(findRatesForModel('anthropic', 'claude-9-future-model')).toEqual({ input: 3, output: 15 });
  });

  it('returns null (unknown) when nothing is known', () => {
    expect(findRatesForModel('no-such-provider', 'no-such-model')).toBeNull();
    expect(findRatesForModel(null, 'no-such-model')).toBeNull();
  });
});

describe('providerConfig pricing metadata', () => {
  it('exposes costPerMillion as an alias of the same object as costPerK', () => {
    const openai = DEFAULT_PROVIDERS.openai;
    expect(openai.costPerMillion).toBe(openai.costPerK); // same reference
    expect(openai.costPerK).toEqual({ input: 2.5, output: 10 }); // values unchanged
  });

  it('marks the built-in price table as manually configured estimates, unverified', () => {
    for (const provider of Object.values(DEFAULT_PROVIDERS)) {
      expect(provider.pricingSource).toBe('manually configured estimates');
      expect(provider.pricingVerified).toBeUndefined();
    }
  });
});

describe('reconciliation: chat-handler path vs legacy CostTracker path', () => {
  it('both paths produce identical USD cost for the same fixture', () => {
    // Chat-handler style: resolve rates for the provider/model actually used,
    // then calculateCost on provider-reported usage.
    const rates = findRatesForModel('openai', 'gpt-4o');
    const handlerCost = calculateCost(FIXTURE_USAGE, rates);

    // Legacy CostTracker path (routes through the same shared module).
    const tracker = new CostTracker();
    const trackerCost = tracker.calculateCost('gpt-4o', 1000, 1000);

    expect(rates).toEqual({ input: 2.5, output: 10 });
    expect(trackerCost.total).toBe(handlerCost.total);
    expect(handlerCost.total).toBe(0.0125);
    expect(trackerCost.known).toBe(true);
  });

  it('tracker resolves zero-cost local models via the shared catalogue', () => {
    const tracker = new CostTracker();
    const cost = tracker.calculateCost('llama3', 1000, 1000);
    expect(cost.known).toBe(true);
    expect(cost.total).toBe(0);
  });

  it('tracker flags unknown models instead of fabricating rates', () => {
    const tracker = new CostTracker();
    const cost = tracker.calculateCost('mystery-model-no-pricing', 1000, 1000);
    expect(cost.known).toBe(false);
    expect(cost.total).toBe(0);
  });
});

describe('budget units (USD-denominated)', () => {
  it('CostTracker budgets consume exactly the USD values produced by calculateCost', () => {
    // Budgets here are USD: spend 0.0125 of a 1.0 USD monthly limit.
    const tracker = new CostTracker({ monthly_limit: 1 });
    const snapshot = tracker.record('openai', 'gpt-4o', 1000, 1000);
    expect(snapshot.total_cost).toBe(0.0125);
    expect(tracker.getRemainingBudget().monthly).toBe(1 - 0.0125);
    expect(tracker.getSummary().total_cost).toBe(0.0125);
  });

  it('BudgetEnforcer from costTracker is the SAME class as from budgetEnforcer (no duplicate impl)', () => {
    expect(BudgetEnforcerFromCostTracker).toBe(BudgetEnforcer);
  });

  it('BudgetEnforcer spend/limits are USD and consume the shared calculation', () => {
    const enforcer = new BudgetEnforcer();
    enforcer.setBudget('key-1', 1.0); // 1.00 USD monthly limit

    // Spend comes straight from the canonical calculation, not a converted value.
    const rates = findRatesForModel('openai', 'gpt-4o');
    const cost = calculateCost(FIXTURE_USAGE, rates);
    expect(cost.total).toBe(0.0125);

    enforcer.recordSpend('key-1', cost.total);
    const record = enforcer.getSpend('key-1')!;
    expect(record.spent).toBe(0.0125);      // USD, not 12.5 cents
    expect(record.remaining).toBe(1 - 0.0125);
    expect(enforcer.checkBudget('key-1', 0).remaining).toBeCloseTo(1 - 0.0125, 10);
  });

  it('BudgetEnforcer hard cap blocks requests once the USD budget is exhausted', () => {
    const enforcer = new BudgetEnforcer();
    enforcer.setBudget('key-2', 0.01, { hardCap: true });

    enforcer.recordSpend('key-2', 0.0125); // one fixture request already exceeds the cap
    const result = enforcer.checkBudget('key-2', 0);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('USD');
    expect(result.reason).not.toContain('cents');
  });

  it('BudgetExceededError reports USD, not cents', () => {
    const err = new BudgetExceededError('key-3', 0.0125, 0.01);
    expect(err.message).toContain('USD');
    expect(err.message).not.toContain('cents');
    expect(err.remaining).toBeCloseTo(-0.0025, 10);
  });

  it('BudgetEnforcer emits threshold warnings from USD spend (80%)', () => {
    const enforcer = new BudgetEnforcer();
    enforcer.setBudget('key-4', 1.0, { alertThresholds: [0.8] });
    const warnings: any[] = [];
    enforcer.on('budget:warning', (w: any) => warnings.push(w));

    enforcer.recordSpend('key-4', 0.85); // 85% of the 1 USD budget
    expect(warnings.some((w) => w.threshold === 0.8 && w.spent === 0.85)).toBe(true);
  });

  it('full reconciliation: handler path, legacy tracker and BudgetEnforcer agree for one fixture', () => {
    const usage = FIXTURE_USAGE;

    // Path 1: chat-handler style (rates for provider actually used).
    const handlerCost = calculateCost(usage, findRatesForModel('openai', 'gpt-4o'));

    // Path 2: legacy CostTracker.
    const trackerCost = new CostTracker().calculateCost('gpt-4o', usage.inputTokens, usage.outputTokens);

    // Path 3: BudgetEnforcer ledger fed by the shared calculation.
    const enforcer = new BudgetEnforcer();
    enforcer.setBudget('recon', 1.0);
    enforcer.recordSpend('recon', handlerCost.total);
    const ledgerSpent = enforcer.getSpend('recon')!.spent;

    expect(handlerCost.total).toBe(0.0125);
    expect(trackerCost.total).toBe(handlerCost.total);
    expect(ledgerSpent).toBe(handlerCost.total);
  });
});

// ---------------------------------------------------------------------------
// Pre-request estimate path (src/utils/tokenUtils.ts)
// ---------------------------------------------------------------------------

describe('tokenUtils.estimateCost (pre-request estimate)', () => {
  it('uses the canonical per-million unit (1000+1000 tokens @ 2.5/10 = 0.0125)', () => {
    const estimateCost = estimateCostFromTokens;
    expect(estimateCost(1000, 1000, 'gpt-4o')).toBeCloseTo(0.0125, 10);
  });

  it('does NOT fall back to GPT-4o pricing for an unknown model', () => {
    const estimateCost = estimateCostFromTokens;
    expect(estimateCost(1_000_000, 1_000_000, 'totally-unknown-model-xyz')).toBe(0);
  });

  it('returns 0 for zero-cost local providers', () => {
    const estimateCost = estimateCostFromTokens;
    expect(estimateCost(1_000_000, 1_000_000, 'llama3')).toBe(0);
  });
});
