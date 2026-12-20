/**
 * Confidence contract for ensemble consensus.
 *
 * The ensemble's own contract: confidence filtering must not depend on any
 * particular decision engine. The value is unchanged so behaviour does not
 * shift.
 */

/**
 * Minimum ensemble agreement ratio before a consensus answer is treated as
 * confident. Below it the answer is still returned, but its reported
 * confidence is capped at this threshold and it is flagged uncertain.
 */
export const MIN_CONFIDENCE = 0.22;
