/**
 * Evidence-first pluggable decision-policy interface (ADR-011).
 *
 * Every routing policy — the production legacy heuristic, the memory
 * challenger, and future learned policies (RouteLLM-style pairwise, RouterDC
 * multi-candidate, a coding-agent stage controller) — receives the SAME
 * `DecisionInput` and must satisfy the SAME eligibility / constraint gate.
 * A policy may only rank candidates that the shared gate marked eligible.
 *
 * The shared gate enforces:
 *   - the explicit candidate pool (when supplied);
 *   - availability;
 *   - required capabilities (a missing/unknown capability is NOT eligible:
 *     unknown capability stays unknown, never assumed true);
 *   - minimum context window;
 *   - the per-request cost ceiling: an unknown price never satisfies a budget
 *     (unknown prices are not treated as free).
 *
 * Every decision reports: policy id/version/config hash, the selected
 * candidate, the ranked candidates, machine-readable reason codes, a human
 * reasoning string, the estimated cost (null when unknown), evidence ids,
 * whether it is shadow-only, whether it fell back to legacy, the shared
 * eligibility table, and its latency.
 */

import { createHash } from 'node:crypto';
import type { RouteDecision } from './advancedRouter';
import { routeQueryLegacy } from './advancedRouter';
import type { Episode } from '../learning/episodeStore';
import type { TaskSignature } from '../learning/taskSignature';
import {
  selectWithMemoryChallenger,
  type ChallengerConstraints,
  type MemoryChallengerCandidate,
  type MemoryChallengerDecision,
} from '../learning/memoryChallenger';
import { canonicalJson } from '../evaluation/verifierReceipt';

export const DECISION_POLICY_SCHEMA_VERSION = 'decision-policy-v1';

export interface DecisionCandidate {
  /** Canonical identity: provider/model@modelVersion */
  candidateId: string;
  /** Model / profile key used by the legacy heuristic router. */
  model: string;
  provider: string;
  modelVersion: string;
  available: boolean;
  supportsTools: boolean | null;
  supportsStreaming: boolean | null;
  supportsMultimodal: boolean | null;
  /** Context window in tokens, when known. */
  contextWindow: number | null;
  /** True only when the price came from a real pricing source. */
  pricingKnown: boolean;
  /** USD per 1M input / output tokens when known. */
  costPerMillionUsd: { input: number; output: number } | null;
}

export interface DecisionConstraints {
  /** Explicit candidate pool. Candidates outside it are ineligible. */
  allowedCandidates?: string[] | null;
  requireTools?: boolean;
  requireStreaming?: boolean;
  requireMultimodal?: boolean;
  /** Context window must be at least this many tokens. */
  minContextTokens?: number | null;
  estimatedPromptTokens?: number;
  estimatedCompletionTokens?: number;
  /** Per-request budget ceiling in USD. Unknown price cannot satisfy it. */
  maxCostPerRequestUsd?: number | null;
}

export interface DecisionSessionContext {
  sessionId?: string;
  /** Coding-agent stage, when known (ADR-011 stage-aware controller). */
  stage?: 'plan' | 'act' | 'observe' | 'repair' | 'verify' | 'unknown';
  previousCandidateId?: string | null;
  cachedContextTokens?: number | null;
}

export interface DecisionInput {
  requestId: string;
  prompt: string;
  candidates: DecisionCandidate[];
  constraints?: DecisionConstraints;
  taskSignature?: TaskSignature;
  episodes?: Episode[];
  session?: DecisionSessionContext;
  nowMs?: number;
  budgetMultiplier?: number;
}

export interface DecisionEligibility {
  candidateId: string;
  eligible: boolean;
  reasons: string[];
  estimatedCostUsd: number | null;
}

export interface DecisionContext {
  requestId: string;
  eligibility: DecisionEligibility[];
  eligibleCandidateIds: string[];
  eligibleCandidates: DecisionCandidate[];
  estimatedCostUsdByCandidate: Record<string, number | null>;
}

export interface DecisionOutput {
  schemaVersion: typeof DECISION_POLICY_SCHEMA_VERSION;
  policyId: string;
  policyVersion: string;
  policyConfigHash: string;
  selectedCandidateId: string | null;
  selectedModel: string | null;
  /** Eligible candidates in the policy's order (selected first when selected). */
  rankedCandidateIds: string[];
  reasonCodes: string[];
  reasoning: string;
  estimatedCostUsd: number | null;
  estimatedCostKnown: boolean;
  /** Direct estimate of verified task completion, 0..1. Null until calibrated evidence exists. */
  estimatedSuccessProbability: number | null;
  evidenceIds: string[];
  shadowOnly: boolean;
  fellBackToLegacy: boolean;
  eligibility: DecisionEligibility[];
  latencyMs: number;
}

export interface DecisionPolicy {
  readonly id: string;
  readonly version: string;
  readonly shadowOnly: boolean;
  readonly description: string;
  /** Deterministic hash of the policy configuration. */
  readonly configHash: string;
  decide(input: DecisionInput, context: DecisionContext): DecisionOutput;
}

export interface DecisionPolicyDescriptor {
  id: string;
  version: string;
  shadowOnly: boolean;
  description: string;
  configHash: string;
}

/** Deterministic SHA-256 of a policy configuration object. */
export function decisionPolicyConfigHash(config: unknown): string {
  return createHash('sha256').update(canonicalJson(config)).digest('hex');
}

function estimateCost(
  candidate: DecisionCandidate,
  constraints: DecisionConstraints
): number | null {
  if (!candidate.pricingKnown || !candidate.costPerMillionUsd) return null;
  const prompt = constraints.estimatedPromptTokens;
  const completion = constraints.estimatedCompletionTokens;
  if (typeof prompt !== 'number' || typeof completion !== 'number') return null;
  if (prompt < 0 || completion < 0) return null;
  return (
    (prompt * candidate.costPerMillionUsd.input) / 1_000_000 +
    (completion * candidate.costPerMillionUsd.output) / 1_000_000
  );
}

/**
 * The shared eligibility / constraint gate. Every policy receives its output,
 * and a policy may never select a candidate that is not eligible here.
 */
export function evaluateDecisionEligibility(input: DecisionInput): DecisionContext {
  const constraints: DecisionConstraints = input.constraints ?? {};
  const allowed =
    constraints.allowedCandidates != null ? new Set(constraints.allowedCandidates) : null;

  const eligibility: DecisionEligibility[] = [];
  const estimatedCostUsdByCandidate: Record<string, number | null> = {};

  for (const candidate of input.candidates) {
    const reasons: string[] = [];
    if (allowed && !allowed.has(candidate.candidateId)) reasons.push('not_in_candidate_pool');
    if (!candidate.available) reasons.push('unavailable');
    if (constraints.requireTools && candidate.supportsTools !== true) {
      reasons.push('missing_capability:tools');
    }
    if (constraints.requireStreaming && candidate.supportsStreaming !== true) {
      reasons.push('missing_capability:streaming');
    }
    if (constraints.requireMultimodal && candidate.supportsMultimodal !== true) {
      reasons.push('missing_capability:multimodal');
    }
    if (
      constraints.minContextTokens != null &&
      (candidate.contextWindow == null ||
        candidate.contextWindow < constraints.minContextTokens)
    ) {
      reasons.push('context_window_insufficient');
    }

    const estimatedCostUsd = estimateCost(candidate, constraints);
    estimatedCostUsdByCandidate[candidate.candidateId] = estimatedCostUsd;

    if (constraints.maxCostPerRequestUsd != null) {
      if (estimatedCostUsd == null) {
        reasons.push('price_unknown_for_budget');
      } else if (estimatedCostUsd > constraints.maxCostPerRequestUsd) {
        reasons.push('over_budget');
      }
    }

    eligibility.push({
      candidateId: candidate.candidateId,
      eligible: reasons.length === 0,
      reasons,
      estimatedCostUsd,
    });
  }

  const eligibleCandidateIds = eligibility
    .filter((e) => e.eligible)
    .map((e) => e.candidateId);
  const eligibleSet = new Set(eligibleCandidateIds);

  return {
    requestId: input.requestId,
    eligibility,
    eligibleCandidateIds,
    eligibleCandidates: input.candidates.filter((c) => eligibleSet.has(c.candidateId)),
    estimatedCostUsdByCandidate,
  };
}

function baseOutput(
  policy: {
    id: string;
    version: string;
    configHash: string;
    shadowOnly: boolean;
  },
  context: DecisionContext,
  startedAt: number
): DecisionOutput {
  return {
    schemaVersion: DECISION_POLICY_SCHEMA_VERSION,
    policyId: policy.id,
    policyVersion: policy.version,
    policyConfigHash: policy.configHash,
    selectedCandidateId: null,
    selectedModel: null,
    rankedCandidateIds: [],
    reasonCodes: [],
    reasoning: '',
    estimatedCostUsd: null,
    estimatedCostKnown: false,
    estimatedSuccessProbability: null,
    evidenceIds: [],
    shadowOnly: policy.shadowOnly,
    fellBackToLegacy: false,
    eligibility: context.eligibility,
    latencyMs: Math.max(0, Date.now() - startedAt),
  };
}

function finalize(
  out: DecisionOutput,
  input: DecisionInput,
  context: DecisionContext,
  startedAt: number
): DecisionOutput {
  const selected = out.selectedCandidateId;
  if (selected != null && !context.eligibleCandidateIds.includes(selected)) {
    // Safety invariant: a policy may only select an eligible candidate.
    return {
      ...out,
      selectedCandidateId: null,
      selectedModel: null,
      reasonCodes: [...out.reasonCodes, 'eligibility_gate_rejected_selection'],
      reasoning: `${out.reasoning} [rejected: ${selected} is not eligible under the shared constraints]`,
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
  }
  const selectedCandidate =
    selected != null ? input.candidates.find((c) => c.candidateId === selected) : undefined;
  return {
    ...out,
    selectedCandidateId: selected,
    selectedModel: selectedCandidate ? selectedCandidate.model : null,
    latencyMs: Math.max(0, Date.now() - startedAt),
  };
}

// ============================================================
// Policy 1: legacy heuristic (production default)
// ============================================================

export interface LegacyHeuristicPolicyOptions {
  /** Injectable legacy selector for tests; defaults to routeQueryLegacy. */
  selector?: (prompt: string, availableModels?: string[], budgetMultiplier?: number) => RouteDecision;
  shadowOnly?: boolean;
}

export function createLegacyHeuristicPolicy(
  options: LegacyHeuristicPolicyOptions = {}
): DecisionPolicy {
  const selector = options.selector ?? routeQueryLegacy;
  const config = {
    id: 'legacy_heuristic',
    version: '1',
    shadowOnly: options.shadowOnly === true,
    selector: options.selector ? 'injected' : 'routeQueryLegacy',
  };
  const configHash = decisionPolicyConfigHash(config);

  return {
    id: config.id,
    version: config.version,
    shadowOnly: config.shadowOnly,
    description:
      'Production legacy heuristic: complexity tiering plus provider health.',
    configHash,
    decide(input, context) {
      const startedAt = Date.now();
      const out = baseOutput(
        { id: config.id, version: config.version, configHash, shadowOnly: config.shadowOnly },
        context,
        startedAt
      );
      if (context.eligibleCandidates.length === 0) {
        out.reasonCodes = ['no_eligible_candidate'];
        out.reasoning = 'No candidate satisfies the shared eligibility constraints.';
        return finalize(out, input, context, startedAt);
      }

      const eligibleModels = context.eligibleCandidates.map((c) => c.model);
      let decision: RouteDecision;
      try {
        decision = selector(input.prompt, eligibleModels, input.budgetMultiplier ?? 1.0);
      } catch (err) {
        out.reasonCodes = ['legacy_selector_error'];
        out.reasoning = `Legacy selector threw: ${err instanceof Error ? err.message : String(err)}`;
        return finalize(out, input, context, startedAt);
      }

      const byModel = new Map(context.eligibleCandidates.map((c) => [c.model, c.candidateId]));
      const orderedCandidates: string[] = [];
      for (const m of [decision.primary_model, ...(decision.fallback_models ?? [])]) {
        if (!m) continue;
        const cid = byModel.get(m);
        if (cid && !orderedCandidates.includes(cid)) orderedCandidates.push(cid);
      }
      for (const c of context.eligibleCandidates) {
        if (!orderedCandidates.includes(c.candidateId)) orderedCandidates.push(c.candidateId);
      }

      const selectedCandidateId = orderedCandidates[0] ?? null;
      out.selectedCandidateId = selectedCandidateId;
      out.rankedCandidateIds = orderedCandidates;
      out.reasonCodes = ['legacy_heuristic'];
      out.reasoning = decision.reasoning || 'Legacy heuristic selection.';
      out.estimatedCostKnown = decision.estimated_cost_known !== false;
      out.estimatedCostUsd =
        out.estimatedCostKnown && typeof decision.estimated_cost === 'number'
          ? decision.estimated_cost
          : null;
      out.evidenceIds = [];
      out.estimatedSuccessProbability = null;
      return finalize(out, input, context, startedAt);
    },
  };
}

// ============================================================
// Policy 2: memory challenger (evidence-driven)
// ============================================================

export interface MemoryChallengerPolicyOptions {
  constraints?: ChallengerConstraints;
  nowMs?: number;
  configLabel?: string;
}

export function createMemoryChallengerPolicy(
  options: MemoryChallengerPolicyOptions = {}
): DecisionPolicy {
  const config = {
    id: 'memory_challenger',
    version: '1',
    shadowOnly: true,
    constraints: options.constraints ?? null,
    configLabel: options.configLabel ?? 'default',
    behavior: 'never-selects-ineligible; returns null on backoff',
  };
  const configHash = decisionPolicyConfigHash(config);

  return {
    id: config.id,
    version: config.version,
    shadowOnly: config.shadowOnly,
    description:
      'Evidence-driven memory challenger over candidate-task trajectories; backoff returns no selection.',
    configHash,
    decide(input, context) {
      const startedAt = Date.now();
      const out = baseOutput(
        { id: config.id, version: config.version, configHash, shadowOnly: config.shadowOnly },
        context,
        startedAt
      );
      if (!input.taskSignature) {
        out.reasonCodes = ['no_task_signature'];
        out.reasoning = 'No task signature supplied; memory challenger cannot evaluate evidence.';
        out.fellBackToLegacy = true;
        return finalize(out, input, context, startedAt);
      }
      if (context.eligibleCandidates.length === 0) {
        out.reasonCodes = ['no_eligible_candidate'];
        out.reasoning = 'No candidate satisfies the shared eligibility constraints.';
        return finalize(out, input, context, startedAt);
      }
      if (!input.episodes || input.episodes.length === 0) {
        out.reasonCodes = ['no_evidence'];
        out.reasoning = 'No historical episodes supplied; memory challenger backs off.';
        out.fellBackToLegacy = true;
        return finalize(out, input, context, startedAt);
      }

      const candidates: MemoryChallengerCandidate[] = context.eligibleCandidates.map((c) => ({
        candidateId: c.candidateId,
        provider: c.provider,
        model: c.model,
        modelVersion: c.modelVersion,
        available: c.available,
        maxContextTokens: c.contextWindow ?? undefined,
        supportsTools: c.supportsTools === true,
        supportsMultimodal: c.supportsMultimodal === true,
        supportsStreaming: c.supportsStreaming === true,
        costPer1kInputUsd: c.costPerMillionUsd
          ? c.costPerMillionUsd.input / 1000
          : undefined,
        costPer1kOutputUsd: c.costPerMillionUsd
          ? c.costPerMillionUsd.output / 1000
          : undefined,
      }));

      let decision: MemoryChallengerDecision;
      try {
        decision = selectWithMemoryChallenger({
          requestId: input.requestId,
          prompt: input.prompt,
          taskSignature: input.taskSignature,
          candidates,
          episodes: input.episodes,
          nowMs: input.nowMs ?? options.nowMs ?? Date.now(),
          constraints: options.constraints ?? {},
        });
      } catch (err) {
        out.reasonCodes = ['memory_challenger_error'];
        out.reasoning = `Memory challenger threw: ${err instanceof Error ? err.message : String(err)}`;
        return finalize(out, input, context, startedAt);
      }

      const selected =
        decision.backoff.shouldUseLegacy || !decision.selectedCandidate
          ? null
          : decision.selectedCandidate;
      const ranked: string[] =
        decision.selectedCandidate && !decision.backoff.shouldUseLegacy
          ? [
              decision.selectedCandidate,
              ...decision.fallbackOrder.filter((c) => c !== decision.selectedCandidate),
            ]
          : [...decision.fallbackOrder];

      const evidenceIds = (decision.retrieval?.selected ?? [])
        .map((m: { request?: { requestId?: string }; episode?: { request?: { requestId?: string } } }) =>
          m.request?.requestId ?? m.episode?.request?.requestId ?? null
        )
        .filter((x): x is string => typeof x === 'string');

      const assessment = selected
        ? decision.assessments.find((a) => a.candidateId === selected)
        : undefined;
      const qualityLower = assessment?.verifiedQuality?.lowerBound ?? null;

      out.selectedCandidateId = selected;
      out.rankedCandidateIds = ranked;
      out.reasonCodes = selected
        ? ['memory_challenger', `selection_reason:${decision.selectionReason}`]
        : ['memory_challenger', 'memory_backoff', `backoff_reason:${decision.backoff.reason}`];
      out.reasoning = selected
        ? `Memory challenger selected ${selected} (${decision.selectionReason}) from ${input.episodes.length} episode(s).`
        : `Memory challenger backed off to legacy (${decision.backoff.reason}).`;
      out.estimatedCostUsd = selected
        ? context.estimatedCostUsdByCandidate[selected] ?? null
        : null;
      out.estimatedCostKnown = out.estimatedCostUsd != null;
      out.evidenceIds = evidenceIds;
      // Only report a success probability when the evidence produced a quality
      // lower bound; otherwise it stays unknown (null).
      out.estimatedSuccessProbability =
        typeof qualityLower === 'number' ? Math.max(0, Math.min(1, qualityLower)) : null;
      out.fellBackToLegacy = selected === null;

      return finalize(out, input, context, startedAt);
    },
  };
}

// ============================================================
// Policy 3: cheapest eligible (stateless baseline)
// ============================================================

export function createCheapestEligiblePolicy(): DecisionPolicy {
  const config = { id: 'cheapest_eligible', version: '1', shadowOnly: true };
  const configHash = decisionPolicyConfigHash(config);
  return {
    id: config.id,
    version: config.version,
    shadowOnly: config.shadowOnly,
    description:
      'Stateless baseline: the eligible candidate with the lowest known estimated request cost.',
    configHash,
    decide(input, context) {
      const startedAt = Date.now();
      const out = baseOutput(
        { id: config.id, version: config.version, configHash, shadowOnly: config.shadowOnly },
        context,
        startedAt
      );
      // Unknown price is never treated as free: only candidates with a known
      // estimated cost can be selected by the cost baseline.
      const priced = context.eligibleCandidates
        .map((c) => ({
          candidateId: c.candidateId,
          cost: context.estimatedCostUsdByCandidate[c.candidateId],
        }))
        .filter((x): x is { candidateId: string; cost: number } => x.cost != null)
        .sort(
          (a, b) => a.cost - b.cost || a.candidateId.localeCompare(b.candidateId)
        );
      if (priced.length === 0) {
        out.reasonCodes =
          context.eligibleCandidates.length === 0
            ? ['no_eligible_candidate']
            : ['no_known_price_estimate'];
        out.reasoning =
          context.eligibleCandidates.length === 0
            ? 'No candidate satisfies the shared eligibility constraints.'
            : 'No eligible candidate has a known price estimate; unknown prices are not treated as free.';
        return finalize(out, input, context, startedAt);
      }
      const best = priced[0];
      out.selectedCandidateId = best.candidateId;
      out.rankedCandidateIds = [
        ...priced.map((x) => x.candidateId),
        ...context.eligibleCandidates
          .map((c) => c.candidateId)
          .filter((cid) => !priced.some((x) => x.candidateId === cid)),
      ];
      out.reasonCodes = ['cheapest_eligible'];
      out.reasoning = `Selected the cheapest eligible candidate with a known price estimate: ${best.candidateId} at ${best.cost.toFixed(6)} USD.`;
      out.estimatedCostUsd = best.cost;
      out.estimatedCostKnown = true;
      return finalize(out, input, context, startedAt);
    },
  };
}

// ============================================================
// Policy 4: random eligible (deterministic baseline)
// ============================================================

export function createRandomEligiblePolicy(seed = 1337): DecisionPolicy {
  const config = { id: 'random_eligible', version: '1', shadowOnly: true, seed };
  const configHash = decisionPolicyConfigHash(config);
  return {
    id: config.id,
    version: config.version,
    shadowOnly: config.shadowOnly,
    description:
      'Stateless baseline: a deterministic pseudo-random pick among eligible candidates.',
    configHash,
    decide(input, context) {
      const startedAt = Date.now();
      const out = baseOutput(
        { id: config.id, version: config.version, configHash, shadowOnly: config.shadowOnly },
        context,
        startedAt
      );
      if (context.eligibleCandidates.length === 0) {
        out.reasonCodes = ['no_eligible_candidate'];
        out.reasoning = 'No candidate satisfies the shared eligibility constraints.';
        return finalize(out, input, context, startedAt);
      }
      const key = `${seed}|${input.requestId}|${input.prompt}`;
      let h = 2166136261;
      for (let i = 0; i < key.length; i++) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      const idx = (h >>> 0) % context.eligibleCandidates.length;
      const chosen = context.eligibleCandidates[idx];
      out.selectedCandidateId = chosen.candidateId;
      out.rankedCandidateIds = [
        chosen.candidateId,
        ...context.eligibleCandidates
          .map((c) => c.candidateId)
          .filter((cid) => cid !== chosen.candidateId),
      ];
      out.reasonCodes = ['random_eligible'];
      out.reasoning = `Deterministic seeded pick among ${context.eligibleCandidates.length} eligible candidate(s): ${chosen.candidateId}.`;
      out.estimatedCostUsd = context.estimatedCostUsdByCandidate[chosen.candidateId] ?? null;
      out.estimatedCostKnown = out.estimatedCostUsd != null;
      return finalize(out, input, context, startedAt);
    },
  };
}

// ============================================================
// Registry
// ============================================================

/**
 * Registry of decision policies. Any policy, regardless of id, is run through
 * the shared eligibility gate, and its selection is checked against the
 * eligible set by `finalize`.
 */
export class DecisionPolicyRegistry {
  private readonly policies = new Map<string, DecisionPolicy>();

  register(policy: DecisionPolicy): this {
    if (!policy || !policy.id) throw new Error('A decision policy must have an id');
    if (this.policies.has(policy.id)) {
      throw new Error(`Decision policy already registered: ${policy.id}`);
    }
    this.policies.set(policy.id, policy);
    return this;
  }

  get(id: string): DecisionPolicy | undefined {
    return this.policies.get(id);
  }

  has(id: string): boolean {
    return this.policies.has(id);
  }

  list(): DecisionPolicyDescriptor[] {
    return [...this.policies.values()].map((p) => ({
      id: p.id,
      version: p.version,
      shadowOnly: p.shadowOnly,
      description: p.description,
      configHash: p.configHash,
    }));
  }

  evaluateEligibility(input: DecisionInput): DecisionContext {
    return evaluateDecisionEligibility(input);
  }

  decide(policyId: string, input: DecisionInput): DecisionOutput {
    const policy = this.policies.get(policyId);
    if (!policy) throw new Error(`Unknown decision policy: ${policyId}`);
    const context = evaluateDecisionEligibility(input);
    const startedAt = Date.now();
    const raw = policy.decide(input, context);
    // Enforce the shared gate even if a policy implementation misbehaves.
    const finalized = finalize(raw, input, context, startedAt);
    return {
      ...finalized,
      policyId: policy.id,
      policyVersion: policy.version,
      policyConfigHash: policy.configHash,
      shadowOnly: policy.shadowOnly,
    };
  }
}

/**
 * Create a registry with the built-in policies registered.
 *
 * The production default (`legacy_heuristic`) is the only non-shadow policy;
 * the memory challenger and the stateless baselines are shadow-only.
 */
export function createDefaultDecisionPolicyRegistry(
  options: {
    legacySelector?: LegacyHeuristicPolicyOptions['selector'];
    memoryConstraints?: ChallengerConstraints;
    randomSeed?: number;
  } = {}
): DecisionPolicyRegistry {
  return new DecisionPolicyRegistry()
    .register(createLegacyHeuristicPolicy({ selector: options.legacySelector }))
    .register(
      createMemoryChallengerPolicy(
        options.memoryConstraints ? { constraints: options.memoryConstraints } : {}
      )
    )
    .register(createCheapestEligiblePolicy())
    .register(createRandomEligiblePolicy(options.randomSeed ?? 1337));
}
