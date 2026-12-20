/**
 * Task understanding: a privacy-minimising description of what the request
 * needs. Derived from structure and cheap lexical cues only; the text itself is
 * never stored.
 */

export const NICHE_TAXONOMY = [
  'retrieval', // simple lookup / factual answer
  'coding', // code, debugging, repository work
  'reasoning', // maths, logic, proofs
  'research', // synthesis across sources
  'agentic', // tool-intensive execution
  'extraction', // structured extraction / transformation
  'creative', // open-ended generation
  'high_stakes', // regulated / risky
] as const;

export type Niche = (typeof NICHE_TAXONOMY)[number];

export type RiskClass = 'low' | 'medium' | 'high' | 'restricted';

export interface TaskContext {
  /** Multi-label, weights sum to 1 unless empty. */
  nicheWeights: Record<string, number>;
  /** Calibrated [0,1] estimate of task difficulty. */
  complexity: number;
  /** Calibrated [0,1] estimate of required reasoning depth. */
  reasoningDepth: number;
  toolRequirements: string[];
  contextSizeTokens?: number;
  riskClass: RiskClass;
  /** Required success probability, [0,1], when meaningful. */
  qualityTarget: number;
  budgetUsd?: number;
  latencyTargetMs?: number;
  streaming: boolean;
  constraints: string[];
}

export interface TaskContextInput {
  messageText: string;
  messageCount?: number;
  streaming: boolean;
  hasTools?: boolean;
  toolNames?: string[];
  budgetUsd?: number;
  latencyTargetMs?: number;
  riskClass?: RiskClass;
  qualityTarget?: number;
  constraints?: string[];
}

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** Rough token estimate: ~4 characters per token. Never exact, only for gating. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const NICHE_CUES: Record<Niche, RegExp> = {
  retrieval: /\b(what|who|when|where|which|define|meaning|fact|lookup|find)\b/i,
  coding: /\b(code|bug|debug|function|class|typescript|python|compile|stack|trace|test|repo|git|error)\b/i,
  reasoning: /\b(prove|derive|solve|equation|math|logic|why|step by step|calculate)\b/i,
  research: /\b(research|compare|survey|paper|sources|summar|literature|evidence)\b/i,
  agentic: /\b(run|execute|book|send|apply|browse|open|click|deploy|file|tool)\b/i,
  extraction: /\b(extract|parse|convert|json|csv|table|transform|format|schema)\b/i,
  creative: /\b(write|story|poem|brainstorm|name|slogan|draft|creative)\b/i,
  high_stakes: /\b(medical|legal|lawsuit|diagnos|prescription|financial advice|tax|contract|emergency)\b/i,
};

/**
 * Multi-label weighted niche estimate. Words are the only signal; an empty or
 * ambiguous message yields the uniform-ish fallback rather than a brittle
 * single label.
 */
export function classifyNiche(text: string): Record<string, number> {
  const raw: Record<string, number> = {};
  for (const n of NICHE_TAXONOMY) {
    const matches = text.match(new RegExp(NICHE_CUES[n].source, 'gi'));
    if (matches) raw[n] = matches.length;
  }
  const total = Object.values(raw).reduce((a, b) => a + b, 0);
  if (total === 0) return { retrieval: 1 };
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = v / total;
  return out;
}

export function deriveTaskContext(input: TaskContextInput): TaskContext {
  const text = input.messageText ?? '';
  const tokens = estimateTokens(text);
  const tools = input.toolNames ?? [];
  const complexity = clamp01(
    0.15 + tokens / 8000 + (input.messageCount ?? 1) / 40 + (input.hasTools ? 0.15 : 0) + (tools.length > 3 ? 0.15 : 0)
  );
  const nicheWeights = classifyNiche(text);
  const reasoningDepth = clamp01(
    (nicheWeights.reasoning ?? 0) * 0.8 + (nicheWeights.coding ?? 0) * 0.5 + complexity * 0.4
  );
  const riskClass: RiskClass = input.riskClass ?? ((nicheWeights.high_stakes ?? 0) > 0.2 ? 'high' : 'low');
  const toolRequirements = [...new Set(tools)];
  if (input.hasTools && toolRequirements.length === 0) toolRequirements.push('tools');
  return {
    nicheWeights,
    complexity,
    reasoningDepth,
    toolRequirements,
    contextSizeTokens: tokens,
    riskClass,
    qualityTarget: clamp01(input.qualityTarget ?? 0.8),
    budgetUsd: input.budgetUsd,
    latencyTargetMs: input.latencyTargetMs,
    streaming: input.streaming,
    constraints: input.constraints ?? [],
  };
}
