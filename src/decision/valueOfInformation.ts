/**
 * Value of information: should we spend more inference compute?
 *
 * VOI(action) = expected best utility after observing the action
 *              - current best expected utility
 *              - incremental action cost (in utility units)
 *
 * A tractable approximation: the caller supplies the expected best utility
 * after the action (e.g. from a second Monte Carlo pass with tightened
 * posteriors) instead of a nested simulation. Positive VOI is necessary but not
 * sufficient: budget and policy gates are checked separately.
 */

export interface VoiInput {
  currentBestExpectedUtility: number;
  /** Estimate of the best expected utility once the action's evidence is in. */
  expectedBestAfterAction: number;
  actionCostUsd: number;
  /** Utility weight and scale used to convert dollars into utility units. */
  lambdaCost: number;
  costScaleUsd: number;
}

export function estimateValueOfInformation(i: VoiInput): number {
  const gain = i.expectedBestAfterAction - i.currentBestExpectedUtility;
  const cost = i.lambdaCost * (i.actionCostUsd / Math.max(i.costScaleUsd, 1e-6));
  return gain - cost;
}

export function shouldTakeAction(i: VoiInput, minGain = 0): boolean {
  return estimateValueOfInformation(i) > minGain;
}
