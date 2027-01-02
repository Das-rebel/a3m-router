/**
 * Session and cache economics (ADR-011 P1).
 */

import { describe, expect, it } from 'vitest';
import {
  SESSION_ECONOMICS_SCHEMA_VERSION,
  costPerVerifiedCompletionUsd,
  estimateSessionEconomics,
  type SessionEconomicsInput,
} from '../../src/routing/sessionEconomics';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const CHEAP = { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.2 };

function input(overrides: Partial<SessionEconomicsInput> = {}): SessionEconomicsInput {
  return {
    candidateId: 'acme/a@1',
    price: PRICE,
    promptTokens: 1000,
    completionTokens: 500,
    ...overrides,
  };
}

describe('estimateSessionEconomics', () => {
  it('declares its schema version', () => {
    expect(SESSION_ECONOMICS_SCHEMA_VERSION).toBe('session-economics-v1');
  });

  it('estimates prompt + completion cost from known prices', () => {
    const e = estimateSessionEconomics(input());
    expect(e.schemaVersion).toBe(SESSION_ECONOMICS_SCHEMA_VERSION);
    expect(e.costKnown).toBe(true);
    // 1000*1/1e6 + 500*2/1e6 = 0.001 + 0.001 = 0.002
    expect(e.requestCostUsd).toBeCloseTo(0.002, 12);
    expect(e.totalWorkflowCostUsd).toBeCloseTo(0.002, 12);
    expect(e.retryCostUsd).toBe(0);
    expect(e.repairCostUsd).toBe(0);
    expect(e.modelSwitchCostUsd).toBe(0);
    expect(e.reasonCodes).toEqual([]);
  });

  it('returns unavailable costs when the price is unknown (never zero)', () => {
    const e = estimateSessionEconomics(input({ price: null }));
    expect(e.costKnown).toBe(false);
    expect(e.requestCostUsd).toBeNull();
    expect(e.totalWorkflowCostUsd).toBeNull();
    expect(e.cacheSavingsUsd).toBeNull();
    expect(e.reasonCodes).toContain('price_unknown');
  });

  it('returns unavailable costs when token estimates are missing', () => {
    expect(estimateSessionEconomics(input({ promptTokens: null })).costKnown).toBe(false);
    expect(estimateSessionEconomics(input({ completionTokens: undefined })).costKnown).toBe(false);
    expect(estimateSessionEconomics(input({ promptTokens: -1 })).costKnown).toBe(false);
  });

  it('prices cached context at the cache-read multiplier and reports the savings', () => {
    const e = estimateSessionEconomics(
      input({ cachedContextTokens: 5000, cacheReadMultiplier: 0.1 })
    );
    // prompt 0.001 + cached 5000*1*0.1/1e6 = 0.0005 + output 0.001 -> 0.0025
    expect(e.requestCostUsd).toBeCloseTo(0.0025, 12);
    expect(e.cacheSavingsUsd).toBeCloseTo(0.0045, 12);
    expect(e.reasonCodes).toContain('cached_context');
  });

  it('assumes no cache discount by default (multiplier 1)', () => {
    const e = estimateSessionEconomics(input({ cachedContextTokens: 5000 }));
    expect(e.cacheSavingsUsd).toBe(0);
    expect(e.requestCostUsd).toBeCloseTo(0.007, 12); // 0.001+0.005+0.001
  });

  it('charges cached context at full input price when switching models', () => {
    const e = estimateSessionEconomics(
      input({
        cachedContextTokens: 5000,
        cacheReadMultiplier: 0.1,
        previousCandidateId: 'acme/other@1',
      })
    );
    // cached read at full price: 1000*1 + 5000*1 + 500*2 = 0.007
    expect(e.requestCostUsd).toBeCloseTo(0.007, 12);
    // premium due to lost cache = 5000 * 1 * (1 - 0.1) / 1e6 = 0.0045
    expect(e.modelSwitchCostUsd).toBeCloseTo(0.0045, 12);
    expect(e.cacheSavingsUsd).toBe(0);
    expect(e.reasonCodes).toContain('model_switch');
    // the premium is already inside requestCostUsd; total does not double count it
    expect(e.totalWorkflowCostUsd).toBeCloseTo(0.007, 12);
  });

  it('does not charge a switch cost when the previous candidate is the same', () => {
    const e = estimateSessionEconomics(
      input({
        previousCandidateId: 'acme/a@1',
        cachedContextTokens: 5000,
        cacheReadMultiplier: 0.1,
      })
    );
    expect(e.isSameModelAsPrevious).toBe(true);
    expect(e.modelSwitchCostUsd).toBe(0);
    expect(e.reasonCodes).toContain('same_model');
  });

  it('prices reasoning-effort tokens as output', () => {
    const e = estimateSessionEconomics(input({ reasoningTokens: 1000 }));
    // 1000*1 + 500*2 + 1000*2 = 0.001 + 0.001 + 0.002 = 0.004
    expect(e.requestCostUsd).toBeCloseTo(0.004, 12);
    expect(e.reasonCodes).toContain('reasoning_effort');
  });

  it('prices retries and repair attempts as extra calls', () => {
    const e = estimateSessionEconomics(
      input({ expectedRetries: 2, expectedRepairAttempts: 1 })
    );
    expect(e.retryCostUsd).toBeCloseTo(0.004, 12);
    expect(e.repairCostUsd).toBeCloseTo(0.002, 12);
    expect(e.totalWorkflowCostUsd).toBeCloseTo(0.008, 12);
    expect(e.reasonCodes).toContain('retries');
    expect(e.reasonCodes).toContain('repair_attempts');
  });

  it('is deterministic', () => {
    const i = input({ cachedContextTokens: 5000, cacheReadMultiplier: 0.25 });
    expect(estimateSessionEconomics(i)).toEqual(estimateSessionEconomics(i));
  });
});

describe('costPerVerifiedCompletionUsd', () => {
  it('divides the full workflow cost by the estimated success probability', () => {
    const e = estimateSessionEconomics(input());
    expect(costPerVerifiedCompletionUsd(e, 0.5)).toBeCloseTo(0.004, 12);
  });

  it('returns null when the cost or the success probability is unavailable', () => {
    const e = estimateSessionEconomics(input());
    expect(costPerVerifiedCompletionUsd(e, null)).toBeNull();
    expect(costPerVerifiedCompletionUsd(e, 0)).toBeNull();
    const unknown = estimateSessionEconomics(input({ price: null }));
    expect(costPerVerifiedCompletionUsd(unknown, 0.9)).toBeNull();
  });

  it('uses the cheaper candidate when its cost per verified completion is lower', () => {
    const a = estimateSessionEconomics(input({ price: PRICE }));
    const b = estimateSessionEconomics(input({ price: CHEAP }));
    expect(costPerVerifiedCompletionUsd(b, 0.8)!).toBeLessThan(
      costPerVerifiedCompletionUsd(a, 0.9)!
    );
  });
});
