/**
 * Escalation policy: may we spend one more model call after a weak result?
 *
 * All conditions are necessary: the result was not verified, attempts remain,
 * the budget can pay, and the verifier's score is below the task's target (or
 * unknown). Uncertainty alone is not a reason to escalate.
 */

import type { BudgetController } from '../decision/budgetController';

export interface EscalationInput {
  verified: boolean;
  verifierScore?: number;
  qualityTarget: number;
  attemptsUsed: number;
  maxModelCalls: number;
  budget: BudgetController;
  nextCandidateCostUsd: number;
}

export function shouldEscalate(i: EscalationInput): boolean {
  if (i.verified) return false;
  if (i.attemptsUsed >= i.maxModelCalls) return false;
  if (i.budget.exhausted() !== null) return false;
  if (!i.budget.canAffordModelCall(i.nextCandidateCostUsd)) return false;
  if (i.verifierScore == null) return true; // unverified: a second opinion is allowed
  return i.verifierScore < i.qualityTarget;
}
