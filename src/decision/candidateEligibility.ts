/**
 * Hard eligibility gates. These run BEFORE any utility scoring and can never
 * be overridden by a high expected score: an ineligible candidate is not a
 * low-ranked candidate, it is not a candidate.
 */

import type { RiskClass } from '../intelligence/taskContext';

export interface Candidate {
  /** Stable identity: provider/model/modelVersion. */
  id: string;
  provider: string;
  model: string;
  modelVersion: string;
  costPer1kInputUsd: number;
  costPer1kOutputUsd: number;
  maxContextTokens?: number;
  /** Transport availability from ALC / health. */
  available: boolean;
  supportsTools?: boolean;
  supportsStreaming?: boolean;
  /** e.g. "restricted" data residency or safety labels. */
  policyLabels?: string[];
}

export interface EligibilityContext {
  estimatedInputTokens: number;
  estimatedOutputTokens?: number;
  riskClass: RiskClass;
  requiresTools?: boolean;
  streaming?: boolean;
  /** Projected cost ceiling for this request, if any. */
  remainingBudgetUsd?: number;
  allowedProviders?: string[];
  /** Providers whose policy may not serve `riskClass`. */
  restrictedProviders?: string[];
}

export type RejectionReason =
  | 'unavailable'
  | 'context_too_small'
  | 'tools_unsupported'
  | 'streaming_unsupported'
  | 'provider_not_allowed'
  | 'policy_restricted'
  | 'over_budget'
  | 'invalid_pricing';

export interface Rejection {
  candidate: Candidate;
  reason: RejectionReason;
}

export interface EligibilityResult {
  eligible: Candidate[];
  rejected: Rejection[];
}

export function projectedCostUsd(
  c: Candidate,
  inputTokens: number,
  outputTokens: number
): number {
  return (inputTokens / 1000) * c.costPer1kInputUsd + (outputTokens / 1000) * c.costPer1kOutputUsd;
}

export function filterEligible(candidates: Candidate[], ctx: EligibilityContext): EligibilityResult {
  const eligible: Candidate[] = [];
  const rejected: Rejection[] = [];
  const outputTokens = ctx.estimatedOutputTokens ?? ctx.estimatedInputTokens;
  for (const c of candidates) {
    const reject = (reason: RejectionReason) => rejected.push({ candidate: c, reason });

    if (!c.available) {
      reject('unavailable');
      continue;
    }
    if (
      !Number.isFinite(c.costPer1kInputUsd) ||
      !Number.isFinite(c.costPer1kOutputUsd) ||
      c.costPer1kInputUsd < 0 ||
      c.costPer1kOutputUsd < 0
    ) {
      reject('invalid_pricing');
      continue;
    }
    if (c.maxContextTokens != null && ctx.estimatedInputTokens > c.maxContextTokens) {
      reject('context_too_small');
      continue;
    }
    if (ctx.requiresTools && c.supportsTools === false) {
      reject('tools_unsupported');
      continue;
    }
    if (ctx.streaming && c.supportsStreaming === false) {
      reject('streaming_unsupported');
      continue;
    }
    if (ctx.allowedProviders && !ctx.allowedProviders.includes(c.provider)) {
      reject('provider_not_allowed');
      continue;
    }
    if (
      (ctx.riskClass === 'high' || ctx.riskClass === 'restricted') &&
      ctx.restrictedProviders?.includes(c.provider)
    ) {
      reject('policy_restricted');
      continue;
    }
    if (ctx.remainingBudgetUsd != null && projectedCostUsd(c, ctx.estimatedInputTokens, outputTokens) > ctx.remainingBudgetUsd) {
      reject('over_budget');
      continue;
    }
    eligible.push(c);
  }
  return { eligible, rejected };
}
