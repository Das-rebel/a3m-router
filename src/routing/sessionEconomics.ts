/**
 * Session and cache economics (ADR-011 P1).
 *
 * A decision policy should minimise the FULL workflow cost per independently
 * verified completion, not just the per-request token cost. This module
 * estimates the cost of one candidate for one request, including:
 *
 *   - prompt tokens (new this request) at the candidate's input price;
 *   - cached context tokens re-sent for context, read at a configurable
 *     cache-read multiplier (default 1.0: no cache discount is assumed unless
 *     the provider's discount is known and supplied);
 *   - completion tokens plus reasoning-effort tokens (hidden reasoning, priced
 *     as output) when known;
 *   - expected retries and repair attempts, each priced as one more full request;
 *   - the model-switch penalty: when the session switches to a different model,
 *     the prompt cache is lost, so cached context is read at FULL input price
 *     instead of the cache-read price.
 *
 * Unknown prices never become zero: any missing price or token estimate makes
 * the affected cost `null` (unavailable) and `costKnown` false.
 */

export const SESSION_ECONOMICS_SCHEMA_VERSION = 'session-economics-v1';

export interface SessionModelPrice {
  /** USD per 1 million input tokens. */
  inputUsdPerMillion: number;
  /** USD per 1 million output tokens. */
  outputUsdPerMillion: number;
}

export interface SessionEconomicsInput {
  candidateId: string;
  /** Known price of the candidate, or null when unknown. */
  price: SessionModelPrice | null;
  /** Estimated prompt tokens for THIS request (not counting cached context). */
  promptTokens: number | null | undefined;
  /** Estimated completion tokens (visible output). */
  completionTokens: number | null | undefined;
  /** Extra hidden reasoning tokens, priced as output tokens. Default 0. */
  reasoningTokens?: number | null;
  /** Cached context tokens re-sent with this request. Default 0. */
  cachedContextTokens?: number | null;
  /**
   * Fraction of the input price paid for cached tokens, 0..1.
   * Default 1.0 (no assumed discount).
   */
  cacheReadMultiplier?: number | null;
  /** Expected retries for this request (each priced as a full extra call). Default 0. */
  expectedRetries?: number | null;
  /** Expected repair attempts (each priced as a full extra call). Default 0. */
  expectedRepairAttempts?: number | null;
  /** Previous candidate in the session, when known. */
  previousCandidateId?: string | null;
}

export interface SessionEconomicsEstimate {
  schemaVersion: typeof SESSION_ECONOMICS_SCHEMA_VERSION;
  candidateId: string;
  costKnown: boolean;
  /** Cost of the first call, including cache pricing (full price on a switch). */
  requestCostUsd: number | null;
  /** Money saved by the cache versus paying full input price for cached tokens. */
  cacheSavingsUsd: number | null;
  /** Expected extra cost of retries (null when unknown). */
  retryCostUsd: number | null;
  /** Expected extra cost of repair attempts (null when unknown). */
  repairCostUsd: number | null;
  /**
   * Extra input cost caused by losing the prompt cache on a model switch
   * (cached context priced at full input price instead of cache price).
   * It is already part of `requestCostUsd` and is NOT added again.
   */
  modelSwitchCostUsd: number | null;
  /** True when this candidate is the same as the previous session candidate. */
  isSameModelAsPrevious: boolean;
  /** request + retries + repairs (the switch premium is already inside request). */
  totalWorkflowCostUsd: number | null;
  reasonCodes: string[];
}

function finiteNonNegative(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function validPrice(p: SessionModelPrice | null | undefined): p is SessionModelPrice {
  return (
    !!p &&
    finiteNonNegative(p.inputUsdPerMillion) &&
    finiteNonNegative(p.outputUsdPerMillion)
  );
}

/**
 * Estimate the full workflow cost of one candidate for this request.
 *
 * Deterministic and pure. Missing prices or token estimates yield null costs
 * and `costKnown: false`; nothing is silently treated as zero.
 */
export function estimateSessionEconomics(
  input: SessionEconomicsInput
): SessionEconomicsEstimate {
  const reasonCodes: string[] = [];
  const switching =
    input.previousCandidateId != null && input.previousCandidateId !== input.candidateId;
  const sameCandidate =
    input.previousCandidateId != null && input.previousCandidateId === input.candidateId;

  if (!validPrice(input.price)) {
    reasonCodes.push('price_unknown');
    return {
      schemaVersion: SESSION_ECONOMICS_SCHEMA_VERSION,
      candidateId: input.candidateId,
      costKnown: false,
      requestCostUsd: null,
      cacheSavingsUsd: null,
      retryCostUsd: null,
      repairCostUsd: null,
      modelSwitchCostUsd: null,
      isSameModelAsPrevious: sameCandidate,
      totalWorkflowCostUsd: null,
      reasonCodes,
    };
  }

  if (
    !finiteNonNegative(input.promptTokens) ||
    !finiteNonNegative(input.completionTokens)
  ) {
    reasonCodes.push('token_estimate_unavailable');
    return {
      schemaVersion: SESSION_ECONOMICS_SCHEMA_VERSION,
      candidateId: input.candidateId,
      costKnown: false,
      requestCostUsd: null,
      cacheSavingsUsd: null,
      retryCostUsd: null,
      repairCostUsd: null,
      modelSwitchCostUsd: null,
      isSameModelAsPrevious: sameCandidate,
      totalWorkflowCostUsd: null,
      reasonCodes,
    };
  }

  const price = input.price;
  const promptTokens = input.promptTokens as number;
  const completionTokens = input.completionTokens as number;
  const reasoningTokens = finiteNonNegative(input.reasoningTokens) ? input.reasoningTokens : 0;
  const cachedTokens = finiteNonNegative(input.cachedContextTokens)
    ? input.cachedContextTokens
    : 0;
  const cacheMultiplier = finiteNonNegative(input.cacheReadMultiplier)
    ? Math.min(1, input.cacheReadMultiplier)
    : 1;
  const retries = finiteNonNegative(input.expectedRetries) ? input.expectedRetries : 0;
  const repairAttempts = finiteNonNegative(input.expectedRepairAttempts)
    ? input.expectedRepairAttempts
    : 0;

  // On a model switch the prompt cache is lost: cached context is re-read at
  // the full input price. Otherwise it is read at the cache-read multiplier.
  const effectiveCacheMultiplier = switching ? 1 : cacheMultiplier;

  const promptCost = (promptTokens * price.inputUsdPerMillion) / 1_000_000;
  const cachedCost =
    (cachedTokens * price.inputUsdPerMillion * effectiveCacheMultiplier) / 1_000_000;
  const outputCost =
    ((completionTokens + reasoningTokens) * price.outputUsdPerMillion) / 1_000_000;

  const requestCostUsd = promptCost + cachedCost + outputCost;
  const cacheSavingsUsd =
    (cachedTokens * price.inputUsdPerMillion * (1 - effectiveCacheMultiplier)) / 1_000_000;
  const modelSwitchCostUsd = switching
    ? (cachedTokens * price.inputUsdPerMillion * (1 - cacheMultiplier)) / 1_000_000
    : 0;

  // Retries and repairs repeat the request (documented simplification: each
  // is priced as one more full request at the same cost).
  const retryCostUsd = retries * requestCostUsd;
  const repairCostUsd = repairAttempts * requestCostUsd;

  if (switching) reasonCodes.push('model_switch');
  if (sameCandidate) reasonCodes.push('same_model');
  if (cachedTokens > 0) reasonCodes.push('cached_context');
  if (reasoningTokens > 0) reasonCodes.push('reasoning_effort');
  if (retries > 0) reasonCodes.push('retries');
  if (repairAttempts > 0) reasonCodes.push('repair_attempts');

  const totalWorkflowCostUsd = requestCostUsd + retryCostUsd + repairCostUsd;

  return {
    schemaVersion: SESSION_ECONOMICS_SCHEMA_VERSION,
    candidateId: input.candidateId,
    costKnown: true,
    requestCostUsd,
    cacheSavingsUsd,
    retryCostUsd,
    repairCostUsd,
    modelSwitchCostUsd,
    isSameModelAsPrevious: sameCandidate,
    totalWorkflowCostUsd,
    reasonCodes,
  };
}

/**
 * Expected full-workflow cost per verified completion for a candidate.
 * Returns null when the cost or the success probability is unavailable.
 */
export function costPerVerifiedCompletionUsd(
  economics: SessionEconomicsEstimate,
  estimatedSuccessProbability: number | null | undefined
): number | null {
  if (
    !economics.costKnown ||
    economics.totalWorkflowCostUsd == null ||
    typeof estimatedSuccessProbability !== 'number' ||
    !Number.isFinite(estimatedSuccessProbability) ||
    estimatedSuccessProbability <= 0
  ) {
    return null;
  }
  return economics.totalWorkflowCostUsd / Math.min(1, estimatedSuccessProbability);
}
