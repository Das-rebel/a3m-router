/**
 * Option text for candidate profiling.
 *
 * Plain string formatting over a model profile: no dependency on any
 * decision engine or learned weights.
 */

export interface ModelProfileText {
  providerName?: string;
  strengths?: string[];
  quality_score?: number;
  cost_per_1k_input?: number;
  cost_per_1k_output?: number;
  type?: string;
}

/**
 * Build a concise textual profile for a candidate model: identity, provider,
 * type, strengths, quality and average cost. Unseen candidates are still
 * describable, which is why this is text rather than a numeric feature vector.
 */
export function optionTextForModel(model: string, profile: ModelProfileText): string {
  const strengths = (profile.strengths || []).slice(0, 6).join(",");
  const cost =
    profile.cost_per_1k_input != null
      ? ((profile.cost_per_1k_input + (profile.cost_per_1k_output || 0)) / 2).toFixed(4)
      : "?";
  return `${model} provider:${profile.providerName || "?"} type:${profile.type || "api"} strengths:${strengths} quality:${profile.quality_score ?? "?"} cost:${cost}`;
}
