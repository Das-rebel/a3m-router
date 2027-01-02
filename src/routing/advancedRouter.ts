/**
 * A3M Router - Generic Adaptive Routing (RouteLLM Style)
 *
 * Routes queries to the best available LLM based on:
 * - Query features (code, math, creative, etc.)
 * - Provider availability (checks API keys)
 * - Cost optimization
 * - Quality vs speed tradeoff
 *
 * All provider references are dynamically loaded from providerConfig.
 * Users can add/remove providers via environment variables or config files.
 */

import { getAvailableProviders } from "../providers/providerConfig";
import { resolveModelVersionProvenance } from "../identity/modelVersionProvenance";
import { countTokens } from "../utils/tokenUtils";
import { logScaleCostScore } from "../utils/costUtils";
import { quickselectTopK } from "../utils/sorting";
import { globalEcosystemRouter } from "./ecosystemRouter";
import { decisionEngineMode, recordShadow, shadowCandidateIdentity, shadowCandidateModel, type ShadowCandidateInput } from "./shadowDecision";
import { recordMemoryChallengerShadow, resolveChallengerConstraintsFromEnv } from "./memoryChallengerShadow";
import { getGatewayMemory } from "../learning/durableMemory";
import { deriveTaskSignature, type TaskSignature } from "../learning/taskSignature";
import {
  queryNeighbourTaskFromSignature,
  type QueryNeighbourOutcome,
  type QueryNeighbourTask,
} from "../learning/queryNeighbourChallenger";
import { isQualityBearingEvidenceType } from "../learning/eventLedger";
import type { Episode } from "../learning/episodeStore";
import type { MemoryChallengerCandidate } from "../learning/memoryChallenger";
import {
  createDefaultDecisionPolicyRegistry,
  type DecisionCandidate,
  type DecisionInput,
  type DecisionPolicyRegistry,
} from "./decisionPolicy";
import { recordDecisionPolicyShadow } from "./decisionPolicyShadow";
import { buildPriceSnapshot } from './priceSnapshot';

// ============================================================
// ADAPTIVE DIVERSITY (EXP3-inspired, negative frequency-dependence)
//
// OBSERVATION WINDOW: selection counts accumulate since the most recent
// reset — which happens (a) automatically whenever the available provider
// pool changes (detected via the sorted provider-id pool key in routeQuery)
// or (b) manually via resetDiversityState() (eval resets).
//
// TRAFFIC SHARE: share_i = selections_i / totalDecisions over that window.
// As provider i's traffic share f_i grows above uniform (1/n), impose a
// diversity penalty:
//     gamma = sqrt(n * log(n) / (T * G^2))  [Auer et al. 2002, EXP3]
//     penalty_i = min(gamma * (f_i - 1/n), MAX_DIVERSITY_PENALTY)
// Only positive deviation (over-used) is penalised; under-used providers
// get no bonus.
//
// BOUNDEDNESS: the penalty is capped at MAX_DIVERSITY_PENALTY and is only
// ever applied to the canonical final score — never to eligibility. Hard
// constraints (credentials, safety-classifier exclusion, multimodal
// capability, ecosystem availability, budget cap) are decided BEFORE any
// scoring, so diversity can reorder candidates but can never override a
// hard constraint or make an ineligible candidate win.
// ============================================================

/** Per-PROVIDER selection counts over the current observation window */
const _selectionCount: Record<string, number> = {};

/** Total routing decisions in the current observation window */
let _totalDecisions = 0;

/** Sorted provider-id key of the last-seen available pool (for auto-reset) */
let _lastPoolKey: string | null = null;

/** Reward range estimate for gamma computation (quality_score scale 0-1) */
const _REWARD_RANGE = 1.0;

/** Hard upper bound on the diversity penalty (score units, canonical score scale ~[0,1.2]) */
const MAX_DIVERSITY_PENALTY = 0.25;

/**
 * Compute the EXP3-inspired diversity penalty for a provider.
 * Based on: Auer et al. 2002 — "The Nonstochastic Multiarmed Bandit Problem"
 * and the insight that as provider traffic share f_i grows above uniform
 * (1/n), imposing a penalty proportional to (f_i - 1/n) prevents monoculture
 * (competitive exclusion — negative frequency-dependent selection).
 *
 * @param providerId - provider id (from providerConfig), NOT the model key
 * @param nProviders - number of DISTINCT providers among eligible candidates
 * @param recentDecayFactor - optional decay for non-stationary environments
 * @returns penalty in [0, MAX_DIVERSITY_PENALTY]; 0 below 2 providers or
 *          fewer than 2 decisions in the window
 */
function computeDiversityPenalty(
  providerId: string,
  nProviders: number,
  recentDecayFactor = 0.0
): number {
  if (nProviders < 2) return 0;
  if (_totalDecisions < 2) return 0;

  // Genuine traffic share over the observation window (pre-1.1 this compared
  // a raw selection COUNT against the uniform SHARE 1/n — a unit mismatch).
  const share = (_selectionCount[providerId] || 0) / _totalDecisions;
  const uniform = 1.0 / nProviders;

  // Deviation from uniform distribution (can be negative if under-used)
  const deviation = share - uniform;
  if (deviation <= 1e-6) return 0;

  // EXP3 learning rate: gamma = sqrt(n * log(n) / (T * G^2))
  // G = reward range (quality_score in [0,1] → G = 1)
  const T = Math.max(_totalDecisions, 10);
  const gamma = Math.sqrt((nProviders * Math.log(nProviders)) / (T * _REWARD_RANGE * _REWARD_RANGE));

  // Clamp gamma to prevent extreme penalties when T is very small
  const clampedGamma = Math.min(gamma, 0.5);

  // Optional: decay factor for non-stationary environments
  // (higher share = stronger penalty, but decays over time)
  // Currently disabled (recentDecayFactor=0) — re-enable if providers change frequently
  const effectiveGamma = clampedGamma * (1.0 - recentDecayFactor);

  // Bounded: never more than MAX_DIVERSITY_PENALTY regardless of share.
  return Math.min(effectiveGamma * deviation, MAX_DIVERSITY_PENALTY);
}

/**
 * Record that a provider was selected (call after each routing decision).
 * Used to compute the diversity penalty on subsequent decisions.
 */
function recordSelection(providerId: string): void {
  _selectionCount[providerId] = (_selectionCount[providerId] || 0) + 1;
  _totalDecisions += 1;
}

/**
 * Reset traffic tracking (call when provider pool changes or for eval resets).
 */
export function resetDiversityState(): void {
  Object.keys(_selectionCount).forEach(k => delete _selectionCount[k]);
  _totalDecisions = 0;
  _lastPoolKey = null;
}

/**
 * Auto-reset the diversity window when the available provider pool changes,
 * so stale traffic shares from a removed provider's era never penalise the
 * new pool.
 */
function maybeResetForPoolChange(poolKey: string): void {
  if (_lastPoolKey !== null && _lastPoolKey !== poolKey) {
    resetDiversityState();
  }
  _lastPoolKey = poolKey;
}

// ============================================================
// CACHE FOR MODEL PROFILES (avoids O(n*m) rebuild on every routeQuery)
// ============================================================

interface ModelProfile {
  supports_multimodal: boolean;
  name: string;
  provider: string;
  /** Model version from configuration or an immutable model identifier; `unknown` otherwise. */
  modelVersion?: string;
  providerName: string;
  /** A configured price estimate exists; this does not prove the provider's current billed rate. */
  pricing_known: boolean;
  cost_per_1k_input: number;
  cost_per_1k_output: number;
  /** Where the price came from (built-in table, runtime config, ...). */
  pricing_source?: string | null;
  /** When the price was last verified, if known. */
  pricing_verified_at?: string | null;
  /** USD per 1K cache-read tokens, when the provider declares it. */
  cost_per_1k_cache_read?: number | null;
  /** USD per 1K cache-write tokens, when the provider declares it. */
  cost_per_1k_cache_write?: number | null;
  latency_ms: number;
  quality_score: number;
  strengths: string[];
  context_window: number;
  type: string;
  priority: number;
}

let cachedProfiles: Record<string, ModelProfile> | null = null;
let cacheTimestamp = 0;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function buildModelProfiles(): Record<string, ModelProfile> {
  const profiles: Record<string, ModelProfile> = {};
  const available = getAvailableProviders();

  for (const [providerId, provider] of Object.entries(available)) {
    for (const model of provider.models) {
      const modelKey = model.includes('/') ? model : providerId + '/' + model;
      let costPerKInput = provider.costPerK ? provider.costPerK.input : 0;
      let costPerKOutput = provider.costPerK ? provider.costPerK.output : 0;
      // OpenRouter has a provider-wide {0,0} placeholder for a mixed
      // free/paid model pool. It is not valid pricing for each model.
      let pricingKnown = provider.name !== 'OpenRouter' && Boolean(
        (provider.pricingSource || provider.costPerMillion) &&
        Number.isFinite(provider.costPerK?.input) && provider.costPerK.input >= 0 &&
        Number.isFinite(provider.costPerK?.output) && provider.costPerK.output >= 0
      );

      // OpenRouter: per-model cost overrides for paid models
      if (provider.name === 'OpenRouter') {
        // OpenRouter's :free suffix is an explicit zero-price declaration.
        // Otherwise require one of the pinned model-specific estimates below.
        if (model.toLowerCase().includes(':free')) {
          costPerKInput = 0;
          costPerKOutput = 0;
          pricingKnown = true;
        }
        const orCosts: Record<string, [number, number]> = {
          'openai/gpt-4o': [2.5, 10],
          'anthropic/claude-3.5-sonnet': [3, 15],
          'google/gemini-pro-1.5': [1.25, 5],
          'meta-llama/llama-3.1-70b-instruct': [0.18, 0.18],
          'mistralai/mistral-large': [2, 6],
          // Newer free models (these override the default 0,0 for free tier)
          'gemini-3.5-flash:free': [0, 0],
          'gemini-3.6-flash:free': [0, 0],
          'qwen3.7-flash:free': [0, 0],
          'qwen3.7-max:free': [0, 0],
          'deepseek-v4-flash-latest:free': [0, 0],
        };
        const orKey = model.includes('/') ? model : 'openrouter/' + model;
        // Try matching by full key or by model name
        for (const [pattern, cost] of Object.entries(orCosts)) {
          if (orKey.includes(pattern) || model.includes(pattern.split('/')[1] || pattern)) {
            costPerKInput = cost[0];
            costPerKOutput = cost[1];
            pricingKnown = true;
            break;
          }
        }
      }

      // Assign strengths based on model characteristics
      const strengths: string[] = [];
      if (provider.type === 'cli') {
        strengths.push('free', 'local');
      }
      if (pricingKnown && costPerKInput < 0.3 && provider.name !== 'OpenRouter') {
        strengths.push('budget', 'fast');
      } else if (pricingKnown && costPerKInput > 2) {
        strengths.push('premium', 'reasoning');
      }
      if (provider.name === 'Mistral' || provider.name === 'Groq' || provider.name === 'Cerebras') {
        strengths.push('fast', 'coding');
      }
      // OpenRouter premium free models get quality boosts
      if (provider.name === 'OpenRouter') {
        const modelLower = modelKey.toLowerCase();
        // Premium-tier free models (large, high-context) — these are equivalent to paid mid-tier
        if (modelLower.includes('kimi-k2') || modelLower.includes('qwen3-coder') || 
            modelLower.includes('nemotron-3-ultra') || modelLower.includes('nemotron-3-super') ||
            modelLower.includes('nemotron-3.5-lightning') || modelLower.includes('nemotron-3-nano-omni') ||
            modelLower.includes('hermes-3') || modelLower.includes('gemma-4-31b') ||
            modelLower.includes('laguna-s-2.1') ||
            // Gemini 3.x free models — latest reasoning models
            modelLower.includes('gemini-3.5-flash') || modelLower.includes('gemini-3.6-flash') ||
            // Qwen 3.7 free models — latest with extended context
            modelLower.includes('qwen3.7-flash') || modelLower.includes('qwen3.7-max') ||
            // DeepSeek V4 free
            modelLower.includes('deepseek-v4-flash')) {
          strengths.push('reasoning', 'long-context', 'premium');
        }
        // Mid-tier free models (good quality, smaller) — equivalent to cheap tier
        else if (modelLower.includes('gpt-oss') || modelLower.includes('qwen3-next') ||
                 modelLower.includes('gemma-4-26b') || modelLower.includes('llama-3.3-70b') ||
                 modelLower.includes('nemotron-3-nano-30b') || modelLower.includes('nemotron-nano-9b')) {
          strengths.push('fast', 'reasoning');
        }
        // Budget free models (small models)
        else {
          strengths.push('fast');
        }
      }
      // NVIDIA NIM premium free models (high quality, long context)
      if (provider.name === 'NVIDIA NIM') {
        const modelLower = modelKey.toLowerCase();
        // Premium tier: nemotron-super, gemma-4-31b, llama-3.3-70b
        if (modelLower.includes('nemotron-3-super') || modelLower.includes('gemma-4-31b') ||
            modelLower.includes('llama-3.3-70b') || modelLower.includes('mistral-large') ||
            modelLower.includes('glm-5')) {
          strengths.push('reasoning', 'long-context', 'premium');
        }
        // Mid tier: nemotron-mini, llama-3.1-8b, qwen
        else if (modelLower.includes('nemotron-mini') || modelLower.includes('llama-3.1') ||
                 modelLower.includes('qwen')) {
          strengths.push('fast', 'reasoning');
        }
        // Budget tier
        else {
          strengths.push('fast');
        }
      }
      // Minimax gets a quality boost (capable model, cheap pricing)
      if (provider.name === 'MiniMax') {
        strengths.push('fast', 'reasoning');
      }
      if (provider.name === 'CommandCode') {
        strengths.push('code-aware', 'context-rich');
      }
      if (provider.name === 'OpenCode') {
        strengths.push('free', 'multi-model');
      }
      if (provider.name === 'Google') {
        strengths.push('multilingual', 'long-context');
      }
      if (provider.name === 'OpenAI') {
        strengths.push('reasoning', 'coding', 'analysis');
      }
      if (provider.name === 'Anthropic') {
        strengths.push('reasoning', 'creative', 'analysis');
      }
      // Cloudflare Workers AI models (free but limited)
      if (provider.name === 'Cloudflare Workers AI') {
        strengths.push('free', 'fast');
      }

      // Detect multimodal support
      const supportsMultimodal = provider.supports_multimodal === true;
      
      // Add strategy to strengths for game-theoretic routing
      if (provider.strategy) {
        strengths.push(provider.strategy);
      }
      
      // === QUALITY SCORE ASSIGNMENT ===
      // Priority: premium/reasoning > fast+paid > fast/free > budget > default
      // Free models with premium/reasoning tags get same quality as paid models
      let quality_score: number;
      if (strengths.includes('premium') || strengths.includes('reasoning')) {
        // Premium models (including premium free models like nemotron-3-super:free)
        // get high quality score — same as paid premium models
        quality_score = 0.92;
      } else if (pricingKnown && strengths.includes('fast') && costPerKInput > 0.3) {
        // Fast mid-tier models (Groq, Cerebras, etc.) get competitive quality
        quality_score = 0.89;
      } else if (pricingKnown && strengths.includes('fast') && costPerKInput === 0) {
        // Fast free models (Cloudflare, local models) get moderate quality
        quality_score = 0.78;
      } else if (strengths.includes('budget')) {
        // Budget models (small, cheap)
        quality_score = 0.75;
      } else if (provider.name === 'OpenRouter' && pricingKnown && costPerKInput === 0) {
        // OpenRouter free models that don't match premium patterns get boosted
        quality_score = 0.82;
      } else {
        quality_score = 0.80;
      }
      
      profiles[modelKey] = {
        name: modelKey,
        provider: providerId,
        providerName: provider.name,
        modelVersion: resolveModelVersionProvenance({
          provider: providerId,
          model,
          configuredVersion:
            provider.modelVersions && typeof provider.modelVersions === 'object'
              ? provider.modelVersions[model]
              : undefined,
        }).modelVersion,
        pricing_known: pricingKnown,
        pricing_source: provider.pricingSource ?? null,
        pricing_verified_at: provider.pricingVerified ?? null,
        cost_per_1k_cache_read:
          typeof provider.costPerK?.cacheRead === 'number'
            ? provider.costPerK.cacheRead / 1000
            : null,
        cost_per_1k_cache_write:
          typeof provider.costPerK?.cacheWrite === 'number'
            ? provider.costPerK.cacheWrite / 1000
            : null,
        cost_per_1k_input: costPerKInput,
        cost_per_1k_output: costPerKOutput,
        latency_ms: provider.type === 'cli' ? 5000 : (provider.priority * 200 + 300),
        quality_score,
        strengths,
        context_window: provider.maxTokens || 8192,
        type: provider.type,
        priority: provider.priority,
        supports_multimodal: supportsMultimodal,
      };
    }
  }

  return profiles;
}

// Lazy cache with TTL - replaces refreshModelProfiles()
function getModelProfiles(): Record<string, ModelProfile> {
  const now = Date.now();
  if (!cachedProfiles || (now - cacheTimestamp) > CACHE_TTL_MS) {
    cachedProfiles = buildModelProfiles();
    cacheTimestamp = now;
  }
  return cachedProfiles;
}

// Manual cache invalidation (call if provider config changes)
export function invalidateProfileCache(): void {
  cachedProfiles = null;
  cacheTimestamp = 0;
}

export let MODEL_PROFILES: Record<string, ModelProfile> = {};
try {
  MODEL_PROFILES = buildModelProfiles();
} catch (e) {
  // Circular dependency at module load - will retry on first use
  MODEL_PROFILES = {};
}

// ============================================================
// FEATURE EXTRACTION (v3 - multi-signal complexity scorer)
// ============================================================

export interface QueryFeatures {
  length: number;
  wordCount: number;
  complexity: number;
  has_code: boolean;
  has_math: boolean;  // Math detection (Calculate, integral, etc.)
  requires_reasoning: boolean;
  is_multilingual: boolean;
  is_translation: boolean;
  is_security: boolean;  // Security/penetration testing queries
  is_creative: boolean;  // Creative writing, translation
  is_devops: boolean;    // Infrastructure, databases, DevOps
  is_multimodal: boolean; // Multi-modal queries
  domain: string | null;
  intent: string;
  detected_language: string | null;
  risk_profile: 'low' | 'medium' | 'high';  // Game-theoretic risk classification
}

/**
 * Multimodal keyword check.
 *
 * Behaviour-equivalent to the historical
 * `/image|video|audio|generate.*picture|generate.*image|transcribe|voice/i`
 * but WITHOUT the polynomial-backtracking `generate.*picture` alternative
 * (CodeQL js/polynomial-redos on a user-controlled prompt). `generate.*image`
 * was already subsumed by the `image` alternative. `.` never crossed line
 * terminators, so each line is checked independently.
 */
export function isMultimodalPrompt(text: string): boolean {
  const lowerText = typeof text === 'string' ? text.toLowerCase() : '';
  if (
    lowerText.includes('image') ||
    lowerText.includes('video') ||
    lowerText.includes('audio') ||
    lowerText.includes('transcribe') ||
    lowerText.includes('voice')
  ) {
    return true;
  }
  for (const line of lowerText.split(/[\n\r\u2028\u2029]/)) {
    const firstGenerate = line.indexOf('generate');
    if (firstGenerate >= 0 && line.lastIndexOf('picture') > firstGenerate) return true;
  }
  return false;
}

export function extractQueryFeatures(prompt: string): QueryFeatures {
  const lower = prompt.toLowerCase();
  const words = prompt.split(/\s+/);
  const wordCount = words.length;

  // === SIGNAL 1: Domain Detection ===
  const domainSignals: Record<string, { keywords: string[]; weight: number }> = {
    legal: {
      keywords: ['legal', 'law', 'contract', 'liability', 'litigation', 'patent', 'copyright',
                  'regulation', 'compliance', 'constitutional', 'statute', 'jurisdiction',
                  'court', 'ruling', 'precedent', 'attorney', 'amicus', 'sec ', 'fda ',
                  'gdpr', 'ccpa', 'cfpr', 'due diligence', 'merger', 'acquisition',
                  '10-k', 'sec filing', 'forensic', 'embezzlement', 'infringement'],
      weight: 0.35
    },
    medical: {
      keywords: ['clinical', 'medical', 'pharmaceutical', 'oncology', 'drug', 'trial protocol',
                  'diagnosis', 'treatment', 'epidemiolog', 'genome', 'cohort study',
                  'biomarker', 'efficacy', 'pharmacoeconomic', 'biologic', 'vaccine',
                  'sepsis', 'ehr ', 'surgical', 'patient safety', 'fda approval'],
      weight: 0.35
    },
    finance: {
      keywords: ['financial model', 'valuation', 'revenue', 'portfolio', 'derivative',
                  'hedge fund', 'series a', 'series b', 'startup valuation', 'sensitivity analysis',
                  'investment thesis', 'earnings', 'tax optimization', 'forensic accounting',
                  'multinational', 'jurisdiction', 'risk assessment', 'monte carlo',
                  'black-scholes', 'options pricing', 'credit risk'],
      weight: 0.30
    },
    security: {
      keywords: ['security audit', 'penetration', 'vulnerability', 'exploit', 'zero-trust',
                  'threat model', 'incident response', 'malware', 'ransomware',
                  'authentication flow', 'cryptograph', 'encryption', 'timing attack',
                  'supply chain attack', 'owasp', 'compliance', 'risk assessment',
                  'mfa', 'zero-day', 'firewall', 'intrusion'],
      weight: 0.30
    },
    architecture: {
      keywords: ['system design', 'microservice', 'distributed system', 'fault-tolerant',
                  'event-sourced', 'cqrs', 'consensus algorithm', 'real-time pipeline',
                  'high availability', 'multi-region', 'latency sla', 'kafka',
                  'event-driven', 'data warehouse', 'etl', 'streaming', '1m events',
                  'million events', 'scalab', 'infrastruct', 'deploy'],
      weight: 0.25
    },
    data_science: {
      keywords: ['machine learning', 'deep learning', 'neural network', 'transformer',
                  'training data', 'model accuracy', 'hyperparameter', 'cross-validation',
                  'feature engineering', 'data pipeline', 'pandas', 'numpy', 'scikit',
                  'tensorflow', 'pytorch', 'regression', 'classification', 'clustering'],
      weight: 0.30
    },
    ml_research: {
      keywords: ['bert', 'gpt', 'super_glue', 'glue benchmark', 'benchmarks', 'performance comparison',
                  'natural language processing', 'nlp', 'language model', 'transformer model',
                  'fine.tuning', 'pre.training', 'few.shot', 'zero.shot', 'prompt engineering',
                  'model comparison', 'accuracy', 'f1 score', 'bleu', 'rouge', 'perplexity'],
      weight: 0.40
    },
  };

  let detectedDomain: string | null = null;
  let maxDomainScore = 0;
  for (const [domain, signal] of Object.entries(domainSignals)) {
    let domainScore = 0;
    for (const kw of signal.keywords) {
      if (lower.includes(kw)) {
        domainScore += signal.weight;
      }
    }
    if (domainScore > maxDomainScore) {
      maxDomainScore = domainScore;
      detectedDomain = domain;
    }
  }

  // === SIGNAL 2: Code Detection ===
  const codeSignals = [
    'function ', 'def ', 'class ', 'import ', 'const ', 'let ', 'var ',
    '=>', '->', 'async ', 'await ', 'return ', 'if (', 'for (', 'while (',
    'public ', 'private ', 'protected ', 'static ', 'void ', 'int ', 'string ',
    '#include', 'std::', 'cout', 'cin', 'printf(', 'println!',
    'fn ', 'impl ', 'pub ', 'mut ', 'struct ', 'enum ',
    '```', 'python', 'javascript', 'typescript', 'java', 'cpp', 'ruby',
    'write a', 'create a', 'implement', 'algorithm'
  ];
  const hasCode = codeSignals.some(sig => lower.includes(sig));

  // === SIGNAL 3: Reasoning Detection ===
  // === SIGNAL 3: Reasoning Detection ===
  const reasoningSignals = [
    'why', 'how', 'explain', 'analyze', 'compare', 'contrast', 'evaluate',
    'think about', 'reason', 'logic', 'proof', 'derive', '证明', '分析',
    'reasoning', 'step by step', 'thinking', 'thought process'
  ];

  // Check if it's a simple factual "How" query (should NOT trigger reasoning boost)
  const simpleHowPatterns = [
    /^(what|how|who|which|when|where)\s+(is|are|was|were|do|does|did|can|has|have|named|called)/i,
    /^how\s+(many|much|long|tall|old|far)/i,
  ];
  const isSimpleHowQuery = simpleHowPatterns.some(p => p.test(prompt.trim()));
  const requiresReasoning = !isSimpleHowQuery && reasoningSignals.some(sig => lower.includes(sig));

  // === SIGNAL 4: Language Detection ===
  const languagePatterns: [RegExp, string][] = [
    [/[\u4e00-\u9fff]/, 'zh'],
    [/[\u0900-\u097f]/, 'hi'],
    [/[\u0600-\u06ff]/, 'ar'],
    [/[\u0400-\u04ff]/, 'ru'],
    [/[\u0900-\u097f]/, 'hi-latn'],
    [/বাংলা|করুন|হিন্দি|ভারত|ভারতীয়/, 'bn'],
  ];

  let detectedLanguage: string | null = null;
  for (const [pattern, lang] of languagePatterns) {
    if (pattern.test(prompt)) {
      detectedLanguage = lang;
      break;
    }
  }

  // Translation detection
  const translationSignals = ['translate', 'translation', 'into english', 'to english',
    'traducir', 'traduction', 'traduzione', 'übersetzen'];
  const isTranslation = translationSignals.some(sig => lower.includes(sig)) ||
    /to (english|french|german|spanish|chinese|japanese|korean)/i.test(prompt);

  const isMultilingual = detectedLanguage !== null || isTranslation;

  // === SIGNAL 5: Intent Classification ===
  let intent = 'general';
  // Math takes priority over code for math-heavy queries
  if (lower.includes('calculate') || lower.includes('compute') || lower.includes('integral') ||
      lower.includes('derivative') || lower.includes('equation') || lower.includes('formula')) {
    intent = 'math';
  } else if (hasCode) {
    intent = 'code';
  } else if (isTranslation) {
    intent = 'translation';
  } else if (lower.includes('write') || lower.includes('create') || lower.includes('generate')) {
    intent = 'creative';
  } else if (lower.includes('explain') || lower.includes('what is') || lower.includes('how does')) {
    intent = 'explanation';
  }

  // === COMPLEXITY SCORING ===
  // Base complexity from length
  let complexity = Math.min(wordCount / 100, 1.0);

  // === RESEARCH-BACKED COMPLEXITY SIGNALS (from accuracy gap analysis) ===

  // SIGNAL: Jargon Density (+15%) - professional terminology ratio
  const professionalTerms = [
    'liability', 'contract', 'clause', 'statute', 'jurisdiction', 'litigation', 'plaintiff', 'defendant', 'testimony', 'deposition', 'injunction', 'precedent',
    'oncology', 'diagnosis', 'prognosis', 'pathology', 'pharmacology', 'etiology', 'symptomology', 'clinical',
    'portfolio', 'equity', 'derivative', 'arbitrage', 'liquidity', 'amortization', 'collateral', 'fiduciary',
    'architecture', 'protocol', 'schema', 'interface', 'abstraction', 'implementation', 'optimization', 'scalability',
    'hypothesis', 'methodology', 'correlation', 'regression', 'variance', 'covariance', 'multivariate',
    'quantitative', 'qualitative', 'peer-reviewed', 'meta-analysis', 'systematic review', 'empirical',
  ];
  const jargonCount = professionalTerms.filter(t => lower.includes(t)).length;
  const jargonScore = (jargonCount / Math.max(wordCount, 1)) * 0.35;
  complexity += jargonScore;

  // SIGNAL: Task Formality (+10%) - formal professional task markers
  const formalTasks = ['protocol', 'audit', 'brief', 'filing', 'submission', 'application', 'complaint', 'petition', 'motion', 'agreement', 'negotiation', 'mediation', 'arbitration', 'compliance', 'regulatory', 'certification', 'accreditation', 'assessment', 'evaluation', 'appraisal', 'due diligence', 'impact assessment', 'risk assessment', 'investigation', 'inquiry', 'examination'];
  const formalityMatches = formalTasks.filter(t => lower.includes(t)).length;
  if (formalityMatches > 0) complexity += 0.10 + (formalityMatches * 0.03);

  // SIGNAL: Depth Markers (+8%) - comprehensive response requested
  const depthTerms = ['comprehensive', 'detailed', 'thorough', 'in-depth', 'exhaustive', 'systematic', 'methodical', 'rigorous', 'extensive', 'elaborate', 'nuanced', 'multi-faceted', 'holistic', 'deep dive', 'full analysis', 'expert level', 'professional grade', 'end-to-end', 'literature review', 'research report', 'whitepaper', 'technical specification'];
  const depthMatches = depthTerms.filter(t => lower.includes(t)).length;
  if (depthMatches > 0) complexity += 0.08 + (depthMatches * 0.03);

  // SIGNAL: Stakes Language (+5%) - high-stakes domain language
  const highStakes = ['safety-critical', 'liability', 'regulatory', 'compliance', 'legal', 'patent', 'copyright', 'litigation', 'lawsuit', 'penalty', 'fraud', 'malpractice', 'negligence', 'confidential', 'proprietary', 'trade secret', 'intellectual property', 'patient safety', 'clinical trial', 'financial risk', 'market risk', 'operational risk'];
  const stakesMatches = highStakes.filter(s => lower.includes(s)).length;
  if (stakesMatches > 0) complexity += 0.08 + (stakesMatches * 0.02);

  // SIGNAL: Multi-Step Structure (+5%) - sequential reasoning patterns
  const multiStepPatterns = [/first\s+.+\s+then\s+.+\s+finally/i, /step\s+\d+\s*[,.:]\s*step\s+\d+/i, /phase\s*\d+\s*[-–]\s*phase\s*\d+/i, /stage\s*\d+\s*[-–]\s*stage\s*\d+/i, /before\s+.+\s+after\s+.+/i];
  const multiStepMatches = multiStepPatterns.filter(p => p.test(prompt)).length;
  if (multiStepMatches > 0) complexity += 0.07 + (multiStepMatches * 0.02);

  // === MID-TIER SPECIFIC SIGNALS ===
  const midTierJargon = [
    'auth system', 'multi-tenant', 'ci/cd', 'pipeline', 'fraud detection', 'privacy-preserving',
    'netflix-scale', 'sensor fusion', 'autonomous', 'distributed', 'consensus',
    'load balancing', 'rate limiting', 'caching', 'sharding', 'replication',
    'authentication', 'authorization', 'encryption', 'compression', 'serialization',
    // Additional mid-tier technical terms
    'rest api', 'restful', 'graphql', 'grpc', 'websocket', 'webhook',
    'jwt', 'oauth', 'saml', 'ldap', 'token', 'session',
    'microservice', 'monolith', 'container', 'orchestration',
    'database', 'nosql', 'sql', 'cache', 'queue', 'buffer',
    'deployment', 'devops', 'ci cd', 'monitoring', 'logging',
    // Real-time and notification systems
    'real-time', 'notification', 'streaming', 'event-driven', 'async',
    // System design keywords
    'url shortening', 'shorten', 'bit.ly', 'tinyurl',
  ];
  const midJargonMatches = midTierJargon.filter(t => lower.includes(t)).length;
  if (midJargonMatches > 0) complexity += 0.12 + (midJargonMatches * 0.04);

  // Analysis/Design task boost (expanded patterns for mid-tier)
  const analysisDesignPatterns = [
    /analyze\s+.*\s+(impact|implications|consequences|effects)/i,
    /compare\s+.*\s+and\s+.*\s+(vs|with|against)/i,
    // Design patterns - allow flexible matching
    /design\s+(a|an|the)?\s*.{0,35}?(system|architecture|api|service|layer|component|notification|authentication|limiting|caching|shortening)/i,
    /schema\s+for/i,
    /pipeline\s+for/i,
    /how\s+would\s+(you\s+)?(design|implement|build|architect)/i,
    /how\s+do\s+you\s+design/i,
    /implement\s+(a|an|the)?\s*.{0,25}?(caching|rate\s+limiting|auth|notification|search)/i,
    /explain\s+(the\s+)?(cap\s+theorem|difference|relationship|correlation)/i,
    /how\s+(does|would)\s+.+\s+(affect|work|impact)/i,
    // Explain how patterns
    /explain\s+how\s+(oauth|jwt|rest|graphql|websocket|authentication|authorization)/i,
  ];
  const analysisMatches = analysisDesignPatterns.filter(p => p.test(prompt)).length;
  if (analysisMatches > 0) complexity += 0.25 + (analysisMatches * 0.05);

  // Complex system analysis patterns
  const complexSystemPatterns = [
    /explain\s+(the\s+)?(difference|relationship|correlation)/i,
    /how\s+does\s+.*\s+affect\s+.*\s+in\s+.*/i,
  ];
  const complexMatches = complexSystemPatterns.filter(p => p.test(prompt)).length;
  if (complexMatches > 0) complexity += 0.08;

  // === ORIGINAL SIGNALS (enhanced) ===
  // Domain加成 (increased from 0.2 to 0.35)
  if (detectedDomain) complexity += 0.35;

  // Code加成
  if (hasCode) complexity += 0.15;

  // Reasoning加成 (increased from 0.15 to 0.20)
  if (requiresReasoning) complexity += 0.20;

  // Multilingual加成
  if (isMultilingual) complexity += 0.1;

  // Detect new feature flags
  const isSecurity = /penetration testing|security audit|vulnerability|exploit|malware|ransomware|zero.trust|owasp|sql injection|xss|cross.site|csrf|brute.force|authentication bypass|cwe.\d+|authentication|authorization|oauth|saml|jwt|secure.*protocol|cryptograph|ssl|tls|https.*cert|security.*system/i.test(lower);
  const isCreative = /write a story|write a poem|creative|imagination|artistic/i.test(lower) || isTranslation;
  const isDevops = /docker|kubernetes|terraform|ansible|ci.cd|pipeline|sql|nosql|database|sqlserver|mysql|postgres|deploy|container|orchestrat/i.test(lower);
  const isMultimodal = isMultimodalPrompt(lower);

  // === ARCHITECTURAL COMPLEXITY SIGNALS ===
  // Boost complexity for system design / architecture queries
  // These indicate the query needs a capable model
  const archPatterns = [
    /architect\s+(a\s+)?(distributed|real-time|high-availability|fault-tolerant|scalable|multi-region|global)/i,
    /design\s+(a\s+)?(distributed|real-time|high-availability|fault-tolerant|scalable|multi-region|global)\s+(system|architecture|platform|infrastructure)/i,
    /design\s+a\s+system\s+that\s+handles/i,
    /data\s+warehouse\s+architecture/i,
    /security\s+architecture\s+for/i,
    /multi-cloud\s+hybrid/i,
    /disaster\s+recovery\s+strategy/i,
    /zero-downtime\s+deployment/i,
    /petabyte-scale/i,
    /billion\s+events?/i,
    /million\s+transactions?/i,
    /sensor\s+fusion/i,
    /autonomous\s+vehicle/i,
    /fraud\s+detection\s+system/i,
    /privacy-preserving\s+analytics/i,
    /real-time\s+(anomaly|fraud|video)\s+detection/i,
  ];
  const archMatches = archPatterns.filter(p => p.test(prompt)).length;
  if (archMatches > 0) complexity += 0.25 + (archMatches * 0.08);

  // Cap at 1.0
  complexity = Math.min(complexity, 1.0);

  // === SIGNAL: Risk Profile (Game-Theoretic) ===
  // High risk: Security, DevOps, high complexity, OR Creative with moderate complexity
  // Medium risk: Code, Reasoning, Multilingual, Multimodal, Domain-specific, Creative with low complexity
  // Low risk: Simple factual queries with low complexity
  let risk_profile: 'low' | 'medium' | 'high' = 'low';
  
  // HIGH RISK conditions (any one is enough)
  if (isSecurity || isDevops || complexity > 0.75) {
    risk_profile = 'high';
  }
  // Creative content at moderate-high complexity is high risk
  else if (isCreative && complexity > 0.4) {
    risk_profile = 'high';
  }
  // MEDIUM RISK conditions
  else if (hasCode || requiresReasoning || isMultilingual || isMultimodal || detectedDomain !== null) {
    risk_profile = 'medium';
  }
  // Everything else is low risk
  else {
    risk_profile = 'low';
  }

  return {
    length: prompt.length,
    wordCount,
    complexity,
    has_code: hasCode,
    has_math: intent === 'math',  // Math detection
    requires_reasoning: requiresReasoning,
    is_multilingual: isMultilingual,
    is_translation: isTranslation,
    is_security: isSecurity,
    is_creative: isCreative,
    is_devops: isDevops,
    is_multimodal: isMultimodal,
    domain: detectedDomain,
    intent,
    detected_language: detectedLanguage,
    risk_profile,
  };
}

function scoreModelFit(model: ModelProfile, features: QueryFeatures): number {
  let score = model.quality_score * 0.6;

  // === ADAPTIVE TIER DETECTION ===
  // Uses cost percentiles computed from actually available providers.
  // If user has only free models → everything is "free" tier.
  // If user has free + groq + openai → quartiles split them naturally.
  const modelCost = (model.cost_per_1k_input + model.cost_per_1k_output) / 2;
  let tierFromModel: string;
  // Premium free models (with 'premium' or 'reasoning' tag) are treated as 'mid' tier
  // They should be selected for quality, not penalized for being "free"
  const isPremiumFree = model.strengths.includes('free') && 
    (model.strengths.includes('premium') || model.strengths.includes('reasoning'));
  if (!model.pricing_known) {
    tierFromModel = 'unknown'; // Missing price is not the free tier.
  } else if (isPremiumFree) {
    tierFromModel = 'mid';  // Treat premium free models as mid-tier for scoring
  } else if (model.strengths.includes('free') || modelCost === 0) {
    tierFromModel = 'free';
  } else if (modelCost <= _costPercentiles.p25) {
    tierFromModel = 'cheap';
  } else if (modelCost <= _costPercentiles.p75) {
    tierFromModel = 'mid';
  } else {
    tierFromModel = 'premium';
  }

  // === ADAPTIVE TIER SCORING ===
  // Boost/penalty scales with how well the model's tier matches the query complexity
  // Simple queries (0-0.3): strongly prefer free/cheap
  // Medium queries (0.3-0.5): prefer cheap/mid
  // Complex queries (0.5-0.65): prefer mid
  // Very complex (0.65+): prefer premium/mid
  if (features.complexity < 0.3) {
    if (tierFromModel === 'free') score += 0.20;
    else if (tierFromModel === 'cheap') score += 0.10;
    else if (tierFromModel === 'mid') score -= 0.05;
    else if (tierFromModel === 'premium') score -= 0.15;
  } else if (features.complexity < 0.5) {
    if (tierFromModel === 'cheap') score += 0.20;
    else if (tierFromModel === 'free') score += 0.10;
    else if (tierFromModel === 'mid') score += 0.05;
    else if (tierFromModel === 'premium') score -= 0.05;
  } else if (features.complexity <= 0.65) {
    if (tierFromModel === 'mid') score += 0.30;
    else if (tierFromModel === 'cheap') score += 0.10;
    else if (tierFromModel === 'premium') score += 0.10;
    else if (tierFromModel === 'free') score -= 0.20;
  } else {
    if (tierFromModel === 'premium') score += 0.35;
    else if (tierFromModel === 'mid') score += 0.15;
    else if (tierFromModel === 'cheap') score -= 0.15;
    else if (tierFromModel === 'free') score -= 0.30;
  }

  // Domain match (reduced for budget models)
  // Premium models get +0.2 for domain match
  // Budget/free models get only +0.05 (they lack capability for complex domains)
  if (features.domain) {
    const domainBonus: Record<string, string[]> = {
      code: ['code-aware', 'coding', 'fast'],
      medical: ['reasoning', 'analysis'],
      legal: ['reasoning', 'analysis', 'context-rich'],
      finance: ['analysis', 'reasoning'],
      security: ['reasoning', 'analysis'],
      architecture: ['context-rich', 'long-context'],
      data_science: ['coding', 'fast', 'reasoning'],
    };
    const bonuses = domainBonus[features.domain] || [];
    if (bonuses.some(b => model.strengths.includes(b))) {
      // Separate budget from premium free models
      const isBudget = model.strengths.includes('budget');
      const isPremiumFree = model.strengths.includes('free') && 
        (model.strengths.includes('premium') || model.strengths.includes('reasoning'));
      const isBudgetFree = model.strengths.includes('free') && !isPremiumFree;
      
      if (isBudget) {
        score += 0.05;  // Budget models get minimal domain boost
      } else if (isPremiumFree) {
        score += 0.15;  // Premium free models get significant boost (quality match)
      } else if (isBudgetFree) {
        score += 0.05;  // Budget free models get minimal boost
      } else {
        score += 0.25;  // Paid premium models get full boost
      }
    }
  }

  // For complex queries (complexity > 0.5), budget/free models get penalty
  if (features.complexity > 0.5) {
    if (model.strengths.includes('budget') || model.strengths.includes('free')) {
      score *= 0.7;  // 30% penalty for budget models on complex queries
    }
  }

  // Code bonus
  if (features.has_code && model.strengths.includes('coding')) {
    score += 0.15;
  }

  // Multilingual bonus
  if (features.is_multilingual && model.strengths.includes('multilingual')) {
    score += 0.15;
  }

  // Multimodal bonus - if query needs multimodal, prefer models that support it
  if (features.is_multimodal && model.supports_multimodal) {
    score += 0.25;  // Strong bonus for multimodal-capable models
  } else if (features.is_multimodal && !model.supports_multimodal) {
    score *= 0.5;  // Heavy penalty for non-multimodal models on multimodal queries
  }

  // === GAME-THEORETIC: Risk-Profile to Strategy Matching ===
  // High risk queries → conservative (minimax) strategy
  // Medium risk queries → balanced (Nash equilibrium) strategy
  // Low risk queries → aggressive (maximin regret) strategy
  const providerStrategies = model.strengths || [];
  if (features.risk_profile === 'high' && providerStrategies.includes('conservative')) {
    score += 0.30;  // Strong bonus for conservative providers on high-risk queries
  } else if (features.risk_profile === 'high' && providerStrategies.includes('aggressive')) {
    score *= 0.5;   // Heavy penalty for aggressive providers on high-risk queries
  } else if (features.risk_profile === 'low' && providerStrategies.includes('aggressive')) {
    score += 0.15;  // Bonus for aggressive providers on low-risk queries
  } else if (features.risk_profile === 'low' && providerStrategies.includes('conservative')) {
    score *= 0.8;   // Mild penalty for conservative providers on low-risk (cost waste)
  }

  // Free tier preference for simple queries — ONLY for truly budget free models
  // Premium free models (nemotron-super, gemma-4-31b, etc.) should be selected on quality,
  // not because they're free, so they don't get this bonus
  if (features.complexity < 0.5 && model.strengths.includes('free')) {
    const isBudgetFree = !model.strengths.includes('premium') && !model.strengths.includes('reasoning');
    if (isBudgetFree) {
      score += 0.05;  // Small bonus only — prevent budget free models from hitting cap
    }
    // Premium free models: NO bonus — they're selected on quality merits
  }

  // Fast provider for simple queries
  if (features.complexity < 0.4 && model.strengths.includes('fast')) {
    score += 0.15;
  }

  // Premium for complex queries
  if (features.complexity > 0.6 && model.strengths.includes('premium')) {
    score += 0.15;
  }

  return Math.min(score, 1.0);
}

function costEfficiency(model: ModelProfile, features: QueryFeatures): number {
  // Use log-scale cost score for better mid-range differentiation.
  // Unknown price is neutral/no cost advantage, never treated as free.
  if (!model.pricing_known) return 0;
  const avg_cost = (model.cost_per_1k_input + model.cost_per_1k_output) / 2;
  const cost_score = logScaleCostScore(avg_cost);

  // Simple queries weigh cost more heavily (0.6)
  // Mid queries weigh cost moderately (0.3) since quality matters more for system design
  // Complex queries weigh cost less (0.15) since quality matters more
  const weight = features.complexity < 0.5 ? 0.6 : features.complexity < 0.65 ? 0.3 : 0.15;
  // Unknown pricing receives no cost advantage. It is not equivalent to zero-cost.
  return model.pricing_known ? cost_score * weight : 0;
}

// ============================================================
// ROUTING
// ============================================================

// ============================================================
// CANONICAL FINAL SCORE — ONE formula, used everywhere.
//
//     final_score = quality_score * complexity_bias
//                 + cost_score    * (1 - complexity_bias)
//
// where quality_score = scoreModelFit(profile, features) ∈ [0,1] and
// cost_score = costEfficiency(profile, features) ∈ [0,1] (log-scale,
// cheaper ⇒ higher). complexity_bias ∈ [0.3, 0.9] derives from query
// complexity plus the quality gap of the available fleet (see routeQuery).
//
// This single score drives: initial candidate selection (quickselectTopK),
// the diversity adjustment (subtracted), the ecosystem rescore (multiplied
// and re-normalised), and the final ranking. Tie-break: equal final_score
// is broken by model id ascending — deterministic, independent of object
// iteration order and of quickselect's internal pivot choice.
// (Pre-1.1 the quickselect used this weighted score but the FINAL ranking
// sorted by `quality + cost`, discarding the user's complexity/cost
// preference for the actual winner.)
// ============================================================

// ============================================================
// BUDGET POLICY — budget_multiplier is a real budget constraint.
//
// The per-request cost ceiling is
//     cap = budget_multiplier * reference_cost
// where reference_cost = max over ALL currently available model profiles of
// (cost_per_1k_input + cost_per_1k_output) / 2 — i.e. the fleet's most
// expensive model is the "full budget" reference spend.
//   - budget_multiplier = 1.0 (default) ⇒ cap = the most expensive model ⇒
//     nothing is excluded (legacy behavior preserved).
//   - budget_multiplier < 1 ⇒ candidates whose average unit cost exceeds
//     the cap are INELIGIBLE: filtered BEFORE scoring, before diversity and
//     ecosystem adjustments — no score adjustment can override the budget.
//   - Graceful degradation: if EVERY structurally-eligible candidate exceeds
//     the cap, the cap is waived (a routing decision must still be
//     returned); the waiver is recorded in diagnostics.budget.waived.
// The chosen model's reported estimated_cost is the plain estimate —
// pre-1.1 it was multiplied by budget_multiplier (a display multiplier
// masquerading as budget-aware routing).
// ============================================================

/** Why a requested model was excluded, decided BEFORE any scoring. */
export type CandidateExclusionReason =
  | 'not_in_provider_catalog'
  | 'safety_classifier_model'
  | 'missing_multimodal_capability'
  | 'ecosystem_circuit_open'
  | 'over_budget'
  | 'unknown_pricing';

export interface CandidateDiagnostic {
  model: string;
  provider: string;
  eligible: boolean;
  exclusion_reasons: CandidateExclusionReason[];
  quality_score: number | null;
  cost_score: number | null;
  final_score: number | null;
  diversity_penalty: number;
  pricing_known?: boolean;
}

/** Additive decision diagnostics. Never contains keys, request content, or secrets. */
export interface RouteDiagnostics {
  canonical_score_formula: string;
  tie_break_rule: string;
  budget: {
    multiplier: number;
    reference_cost: number;
    cost_cap: number;
    enforced: boolean;
    waived: boolean;
  };
  constraints_applied: string[];
  diversity: { window: string; total_decisions: number };
  selection_reason: string;
  candidates: CandidateDiagnostic[];
}

export interface RouteDecision {
  primary_model: string | null;
  fallback_models: string[];
  confidence: number;
  reasoning: string;
  estimated_cost: number;
  /** False means no configured estimate is available; true does not guarantee current billed rates. */
  estimated_cost_known?: boolean;
  estimated_latency_ms: number;
  features?: QueryFeatures;
  provider_type?: string;
  /** Additive (1.1+): decision diagnostics — safe for logs, no secrets. */
  diagnostics?: RouteDiagnostics;
}

// Cost percentile cache for adaptive tier detection (updated on each routeQuery call)
let _costPercentiles: { p25: number; p50: number; p75: number } = { p25: 0, p50: 0.5, p75: 1.0 };

// ============================================================
// ADAPTIVE SCORING CORE
// ============================================================

interface ScoringCandidate {
  name: string;
  profile: ModelProfile;
  quality_score: number;
  cost_score: number;
  diversity_penalty: number;
  total_score: number;
}

/**
 * The authoritative legacy eligibility computation.
 *
 * Eligibility is decided BEFORE any scoring: catalog presence, credentials,
 * safety-classifier exclusion, multimodal capability, ecosystem circuit state
 * and the budget cap gate the candidate pool. Score adjustments happen later
 * and can only REORDER eligible candidates.
 *
 * This is extracted as a pure function so that the decision-policy registry
 * receives the SAME eligible set the production router uses, rather than a
 * re-derived approximation (ADR-011).
 */
export interface LegacyEligibilityInput {
  candidateNames: string[];
  profiles: Record<string, ModelProfile | undefined>;
  features: ReturnType<typeof extractQueryFeatures>;
  budgetMultiplier: number;
}

export interface LegacyEligibilityResult {
  eligibleNames: string[];
  exclusion: Map<string, CandidateExclusionReason[]>;
  budgetWaived: boolean;
  budgetEligible: string[];
  structurallyEligible: string[];
  /** Whether a relative budget cap was enforced at all. */
  budgetEnforced: boolean;
  /** The reference cost the cap is expressed against. */
  budgetReference: number;
  /** The absolute per-request cost cap. */
  budgetCap: number;
  /** Whether multimodal capability was required for this pool. */
  requireMultimodal: boolean;
}

export function computeLegacyEligibility(input: LegacyEligibilityInput): LegacyEligibilityResult {
  const { candidateNames, profiles, features, budgetMultiplier } = input;

  // Roster hygiene: safety/moderation classifiers must never be chat candidates.
  const isNotSafetyModel = (name: string) =>
    !/content.?safety|moderation|guard|shield|llamaguard|prompt.?guard/i.test(name);

  const exclusion = new Map<string, CandidateExclusionReason[]>();

  // Missing capability: on multimodal queries, models without multimodal
  // support are ineligible — but only if at least one candidate supports it.
  const hasMultimodalCandidate = candidateNames.some(
    (n) => profiles[n] && profiles[n].supports_multimodal === true
  );
  const requireMultimodal = features.is_multimodal && hasMultimodalCandidate;

  for (const name of candidateNames) {
    const reasons: CandidateExclusionReason[] = [];
    if (!profiles[name]) {
      reasons.push('not_in_provider_catalog');
    } else {
      if (!isNotSafetyModel(name)) reasons.push('safety_classifier_model');
      if (!profiles[name].pricing_known && budgetMultiplier < 1) reasons.push('unknown_pricing');
      if (requireMultimodal && profiles[name].supports_multimodal !== true) {
        reasons.push('missing_multimodal_capability');
      }
      if (
        globalEcosystemRouter.cfg.enabled &&
        !globalEcosystemRouter.isAvailable(profiles[name].provider)
      ) {
        reasons.push('ecosystem_circuit_open');
      }
    }
    if (reasons.length > 0) exclusion.set(name, reasons);
  }

  // === BUDGET CAP ===
  const candidateProfiles = candidateNames
    .map((name) => profiles[name])
    .filter((profile): profile is ModelProfile => profile !== undefined);
  const candidateAvgCosts = candidateProfiles
    .filter((p) => p.pricing_known)
    .map((p) => (p.cost_per_1k_input + p.cost_per_1k_output) / 2);
  const budgetReference = candidateAvgCosts.length > 0 ? Math.max(...candidateAvgCosts) : 0;
  const budgetCap = budgetMultiplier * budgetReference;
  const withinBudget = (name: string) => {
    const profile = profiles[name];
    if (profile === undefined || !profile.pricing_known) return false;
    return (profile.cost_per_1k_input + profile.cost_per_1k_output) / 2 <= budgetCap + 1e-12;
  };

  const structurallyEligible = candidateNames.filter((n) => !exclusion.has(n));
  const budgetEnforced = budgetMultiplier < 1;
  const budgetEligible = budgetEnforced
    ? structurallyEligible.filter(withinBudget)
    : structurallyEligible;
  const budgetWaived = budgetEnforced && structurallyEligible.length > 0 && budgetEligible.length === 0;
  const eligibleNames = budgetWaived ? structurallyEligible : budgetEligible;
  if (!budgetWaived) {
    const eligibleSet = new Set(budgetEligible);
    for (const name of structurallyEligible) {
      if (!eligibleSet.has(name)) {
        const r = exclusion.get(name);
        if (r) r.push('over_budget');
        else exclusion.set(name, ['over_budget']);
      }
    }
  }

  return {
    eligibleNames,
    exclusion,
    budgetWaived,
    budgetEligible,
    structurallyEligible,
    budgetEnforced,
    budgetReference,
    budgetCap,
    requireMultimodal,
  };
}

export function routeQueryLegacy(prompt: string, available_models?: string[], budget_multiplier: number = 1.0): RouteDecision {
  // Use cached profiles instead of rebuilding on every routeQuery call.
  const profiles = getModelProfiles();

  const features = extractQueryFeatures(prompt);
  // The explicit candidate pool is the complete decision universe for this
  // request. Deduplicate it so duplicate aliases cannot distort percentiles,
  // provider counts, budget references or diagnostics.
  const candidate_names = available_models
    ? [...new Set(available_models)]
    : Object.keys(profiles);
  // === FILTER FIRST — eligibility is decided BEFORE any scoring ===
  // See computeLegacyEligibility(): the authoritative gate is a pure function
  // shared with the decision-policy registry.
  const {
    eligibleNames,
    exclusion,
    budgetWaived,
    budgetEnforced,
    budgetReference,
    budgetCap,
    requireMultimodal,
  } = computeLegacyEligibility({
    candidateNames: candidate_names,
    profiles,
    features,
    budgetMultiplier: budget_multiplier,
  });

  const diagnosticsCandidates: CandidateDiagnostic[] = candidate_names.map((name): CandidateDiagnostic | null => {
    const r = exclusion.get(name);
    if (r) {
      return {
        model: name,
        provider: profiles[name]?.provider ?? '',
        eligible: false,
        exclusion_reasons: [...r],
        quality_score: null,
        cost_score: null,
        final_score: null,
        diversity_penalty: 0,
        pricing_known: profiles[name]?.pricing_known ?? false,
      };
    }
    return null;
  }).filter((d): d is CandidateDiagnostic => d !== null);

  // Diversity history is scoped to the declared candidate pool, not the
  // full local catalogue and not per-query capability/budget exclusions.
  const poolKey = candidate_names.filter(name => profiles[name]).sort().join(',');
  maybeResetForPoolChange(poolKey);

  if (eligibleNames.length === 0) {
    _costPercentiles = { p25: 0, p50: 0.5, p75: 1.0 };
    return {
      primary_model: null,
      fallback_models: [],
      confidence: 0,
      reasoning: "No providers available - configure API keys in ~/.config/a3m-router/providers.json",
      estimated_cost: 0,
      estimated_cost_known: false,
      estimated_latency_ms: 0,
    };
  }

  // Adaptive cost tiers are computed only from eligible candidates. This
  // keeps model ranking invariant to unrelated models in the global catalogue.
  const eligibleProfiles = eligibleNames.map(name => profiles[name]);
  const pricedProfiles = eligibleProfiles.filter((profile) => profile.pricing_known);
  const allCosts = pricedProfiles
    .map(p => (p.cost_per_1k_input + p.cost_per_1k_output) / 2)
    .sort((a, b) => a - b);
  _costPercentiles = {
    p25: allCosts[Math.floor(allCosts.length * 0.25)] ?? 0,
    p50: allCosts[Math.floor(allCosts.length * 0.50)] ?? 0.5,
    p75: allCosts[Math.floor(allCosts.length * 0.75)] ?? 1.0,
  };

  // === ADAPTIVE SCORING: Dynamic tier boundaries based on eligible providers ===
  // Instead of fixed complexity thresholds, analyze only the actual eligible pool.

  // Gather provider statistics for adaptive scoring
  const allProfiles = pricedProfiles;
  const freeModels = allProfiles.filter(p => (p.cost_per_1k_input + p.cost_per_1k_output) === 0);
  const paidModels = allProfiles.filter(p => (p.cost_per_1k_input + p.cost_per_1k_output) > 0);

  // Calculate the "value gap" — how much better paid models are than free ones
  const avgFreeQuality = freeModels.length > 0
    ? freeModels.reduce((s, p) => s + p.quality_score, 0) / freeModels.length
    : 0.72;
  const avgPaidQuality = paidModels.length > 0
    ? paidModels.reduce((s, p) => s + p.quality_score, 0) / paidModels.length
    : 0.85;
  const qualityGap = avgPaidQuality - avgFreeQuality;

  // Adaptive complexity bias:
  // - If quality gap is large (paid models are much better), weight quality more
  // - If quality gap is small (free models are good enough), weight cost more
  // - Scale by complexity: complex queries need quality, simple queries need cost savings
  const baseComplexityBias = features.complexity < 0.3 ? 0.3
    : features.complexity <= 0.5 ? 0.5
    : features.complexity <= 0.65 ? 0.7
    : 0.85;

  // Adjust bias based on quality gap: bigger gap → more weight on quality
  const gapAdjustment = Math.min(qualityGap * 0.5, 0.15); // max 0.15 adjustment
  const complexity_bias = Math.min(baseComplexityBias + gapAdjustment, 0.9);

  // Adaptive quality floor: scale with complexity and available quality
  // For complex queries, require at least avgPaidQuality if paid models exist
  const adaptiveQualityFloor = features.complexity > 0.5
    ? Math.max(avgPaidQuality - 0.1, 0.75)
    : 0;

  // Canonical final score — see the CANONICAL FINAL SCORE block above.
  const candidates: ScoringCandidate[] = eligibleNames.map(name => {
    const profile = profiles[name];
    const quality_score = scoreModelFit(profile, features);
    const cost_score = costEfficiency(profile, features);
    return {
      name,
      profile,
      quality_score,
      cost_score,
      diversity_penalty: 0,
      total_score: quality_score * complexity_bias + cost_score * (1 - complexity_bias),
    };
  });

  // Initial candidate selection uses the SAME canonical score as the final
  // ranking (pre-1.1 the quickselect result was discarded by a `quality +
  // cost` re-sort that ignored the user's complexity/cost preference).
  const scoreFn = (c: ScoringCandidate) => c.total_score;
  let topCandidates = quickselectTopK(candidates, 4, scoreFn);

  // === DIVERSITY PENALTY (EXP3-inspired, negative frequency-dependence) ===
  // Bounded traffic-share penalty (see ADAPTIVE DIVERSITY block above).
  // Subtracted from the canonical score only — it can reorder eligible
  // candidates, never override eligibility.
  const nProviders = new Set(candidates.map(c => c.profile.provider)).size;
  for (const c of candidates) {
    c.diversity_penalty = computeDiversityPenalty(c.profile.provider, nProviders);
    c.total_score -= c.diversity_penalty;
  }
  for (const d of diagnosticsCandidates) {
    const match = candidates.find(c => c.name === d.model);
    if (match) d.diversity_penalty = match.diversity_penalty;
  }

  // === ECOSYSTEM RESCORE (P1, feature-flagged; docs/design/ECOSYSTEM_ROUTING.md) ===
  // ALC load-factor derating × bounded pheromone reinforcement, with an
  // EXP3 uniform-mix floor so no candidate is starved (fixes the Gause
  // lockout found in examples/ecosystem-router-sim.py). Inert unless the
  // ecosystem router is enabled (env A3M_ECOSYSTEM_ROUTING=1 or config).
  // Operates on the canonical score (plus diversity adjustment). Keyed by
  // provider id (pre-1.1 it passed the model key, mismatching the provider
  // ids used everywhere else in ecosystem state).
  if (globalEcosystemRouter.cfg.enabled) {
    const wrapped = candidates.map((c) => ({ provider: c.profile.provider, score: c.total_score, ref: c }));
    for (const r of globalEcosystemRouter.rescore(wrapped)) {
      r.ref.total_score = r.score;
    }
  }

  // === FINAL RANKING — canonical score, deterministic tie-break ===
  candidates.sort((a, b) =>
    b.total_score - a.total_score ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  );
  topCandidates = candidates.slice(0, 4);

  // Adaptive quality floor: for complex queries, prefer models above the floor
  let qualityFloorApplied = false;
  if (adaptiveQualityFloor > 0) {
    const qualified = topCandidates.filter(c => c.quality_score >= adaptiveQualityFloor);
    if (qualified.length > 0) {
      topCandidates = qualified;
      qualityFloorApplied = true;
    }
    // If no model meets the floor, keep original topCandidates (graceful degradation)
  }

  const primary = topCandidates[0];
  const secondary = topCandidates.slice(1, 3);

  // Record selection for diversity tracking (after final decision, before return)
  recordSelection(primary.profile.provider);

  // Calculate confidence based on score gap
  let confidence = 0.5;
  if (candidates.length > 1) {
    const gap = primary.total_score - candidates[1].total_score;
    confidence = Math.min(0.95, 0.5 + gap * 2);
  }

  // === DIAGNOSTICS (additive; no keys, no request content) ===
  const constraints: string[] = [];
  if (diagnosticsCandidates.length > 0) constraints.push('ineligible candidates filtered before scoring');
  if (requireMultimodal) constraints.push('multimodal capability required');
  if (globalEcosystemRouter.cfg.enabled) constraints.push('ecosystem availability filter');
  constraints.push(!budgetEnforced ? 'no relative budget cap' : budgetWaived ? 'budget cap waived (no candidate fit)' : 'budget cap');
  if (nProviders > 1 && candidates.some(c => c.diversity_penalty > 0)) constraints.push('diversity penalty');
  if (globalEcosystemRouter.cfg.enabled) constraints.push('ecosystem rescore');
  if (qualityFloorApplied) constraints.push('adaptive quality floor');

  const runnerUp = candidates.length > 1 ? candidates[1] : null;
  const selection_reason = runnerUp
    ? `highest canonical score under constraints: ${primary.name} (${primary.total_score.toFixed(4)}) ` +
      `over ${runnerUp.name} (${runnerUp.total_score.toFixed(4)}); ties broken by model id`
    : `only eligible candidate: ${primary.name}`;

  const finalDiagnostics: RouteDiagnostics = {
    canonical_score_formula: 'final_score = quality_score * complexity_bias + cost_score * (1 - complexity_bias)',
    tie_break_rule: 'equal final_score broken by model id ascending',
    budget: {
      multiplier: budget_multiplier,
      reference_cost: budgetReference,
      cost_cap: budgetCap,
      enforced: budgetCap < budgetReference,
      waived: budgetWaived,
    },
    constraints_applied: constraints,
    diversity: {
      window: 'selections since last provider-pool change or resetDiversityState()',
      total_decisions: _totalDecisions,
    },
    selection_reason,
    candidates: diagnosticsCandidates,
  };
  for (const c of candidates) {
    finalDiagnostics.candidates.push({
      model: c.name,
      provider: c.profile.provider,
      eligible: true,
      exclusion_reasons: [],
      quality_score: c.quality_score,
      cost_score: c.cost_score,
      final_score: c.total_score,
      diversity_penalty: c.diversity_penalty,
      pricing_known: c.profile.pricing_known,
    });
  }

  // Build reasoning
  const reasons: string[] = [];
  if (features.has_code) reasons.push("code detected");
  if (features.requires_reasoning) reasons.push("reasoning needed");
  if (features.complexity > 0.6) reasons.push("high complexity");
  if (features.is_multilingual) reasons.push("multilingual");
  if (features.is_translation) reasons.push("translation");
  if (primary.profile.strengths.includes("free")) reasons.push("free tier");

  // Token-based estimate (not character count) so the reported cost is in the
  // canonical USD-per-1M unit. The completion size is a documented heuristic.
  const estimated_input_tokens = countTokens(prompt);
  const estimated_output_tokens = Math.max(1, Math.round(estimated_input_tokens * 1.5));
  // Plain estimate — budget_multiplier shapes ELIGIBILITY (see BUDGET
  // POLICY); it is no longer multiplied into the reported cost.
  const estimated_cost = primary.profile.pricing_known
    ? (estimated_input_tokens * primary.profile.cost_per_1k_input +
        estimated_output_tokens * primary.profile.cost_per_1k_output) / 1_000_000
    : 0;

  return {
    primary_model: primary.name,
    fallback_models: secondary.map(c => c.name),
    confidence,
    reasoning: `Selected ${primary.profile.providerName || primary.profile.provider}/${primary.name} for ${reasons.join(", ") || "general query"}`,
    estimated_cost,
    estimated_cost_known: primary.profile.pricing_known,
    estimated_latency_ms: primary.profile.latency_ms,
    features,
    provider_type: primary.profile.type,
    diagnostics: finalDiagnostics,
  };
}

// ============================================================
// PUBLIC ROUTING ENTRY (rollout-safe wrapper)
// ============================================================

let _shadowSeq = 0;
let _memorySeq = 0;

/**
 * Public entry point. The legacy heuristic remains authoritative in EVERY
 * rollout mode; `shadow` records what the Monte-Carlo adaptive policy would
 * pick, `memory` records what the memory-driven challenger would pick. The
 * legacy decision object is returned untouched, so experimental routing can
 * never change the selected model here.
 */
// ============================================================
// PLUGGABLE DECISION POLICY REGISTRY (ADR-011)
// ============================================================

/** The only policy allowed to influence production routing. */
export const PRODUCTION_DECISION_POLICY = 'legacy_heuristic';

let _decisionPolicyRegistry: DecisionPolicyRegistry | null = null;
let _decisionRequestSeq = 0;

/**
 * The registry used by routeQuery(). Its `legacy_heuristic` policy wraps
 * routeQueryLegacy, so the production decision is exactly the legacy decision.
 */
export function getDecisionPolicyRegistry(): DecisionPolicyRegistry {
  if (!_decisionPolicyRegistry) {
    _decisionPolicyRegistry = createDefaultDecisionPolicyRegistry({
      legacySelector: routeQueryLegacy,
    });
  }
  return _decisionPolicyRegistry;
}

/** Replace the registry (tests only). Pass null to reset to the default. */
export function setDecisionPolicyRegistry(registry: DecisionPolicyRegistry | null): void {
  _decisionPolicyRegistry = registry;
}

/**
 * The policy id configured for production.
 *
 * Only `legacy_heuristic` may influence production routing. Any other
 * A3M_DECISION_POLICY value is reported and ignored: non-legacy policies are
 * shadow-only (ADR-011).
 */
export function productionDecisionPolicyId(): string {
  const configured = (process.env.A3M_DECISION_POLICY || '').trim();
  if (!configured || configured === PRODUCTION_DECISION_POLICY) {
    return PRODUCTION_DECISION_POLICY;
  }
  console.warn(
    `[a3m-router] Decision policy '${configured}' is shadow-only and cannot influence production routing; ` +
      `using '${PRODUCTION_DECISION_POLICY}'.`
  );
  return PRODUCTION_DECISION_POLICY;
}

/**
 * Build the common DecisionInput for routeQuery().
 *
 * Every model name the caller offered is included in the same order, so the
 * legacy policy sees exactly the pool it would have received before the
 * registry integration (including names that are not in the provider catalog,
 * which legacy reports as not_in_provider_catalog). The shared gate therefore
 * cannot filter the legacy pool.
 */
/**
 * Build the canonical DecisionInput for the policy registry.
 *
 * The registry must receive the SAME eligible set the production router uses,
 * and the SAME customer memory the shadow policies are meant to learn from.
 * Candidates are therefore marked available/unavailable using the
 * authoritative legacy eligibility gate, and the input carries the task
 * signature, the historical episodes and the query-neighbour index built from
 * those episodes (ADR-011, ADR-013).
 */
function buildDecisionInput(
  prompt: string,
  available_models?: string[],
  budget_multiplier: number = 1.0
): DecisionInput {
  const profiles = getModelProfiles();
  const names =
    available_models && available_models.length > 0
      ? [...new Set(available_models)]
      : Object.keys(profiles);

  // The authoritative eligibility gate, shared with the production router.
  const features = extractQueryFeatures(prompt);
  let eligibleNames: string[] = names;
  try {
    const result = computeLegacyEligibility({
      candidateNames: names,
      profiles,
      features,
      budgetMultiplier: budget_multiplier,
    });
    eligibleNames = result.eligibleNames;
  } catch {
    // If the gate cannot be computed, fall back to "all available" rather
    // than silently excluding everything.
    eligibleNames = names;
  }
  const eligibleSet = new Set(eligibleNames);

  const candidates: DecisionCandidate[] = names.map((name) => {
    const profile = profiles[name];
    const isEligible = eligibleSet.has(name);
    if (!profile) {
      return {
        candidateId: `${name}@unknown`,
        model: name,
        provider: 'unknown',
        modelVersion: 'unknown',
        available: isEligible,
        supportsTools: null,
        supportsStreaming: null,
        supportsMultimodal: null,
        contextWindow: null,
        pricingKnown: false,
        costPerMillionUsd: null,
      };
    }
    return {
      candidateId: `${profile.name}@${profile.modelVersion ?? 'unknown'}`,
      model: profile.name,
      provider: profile.provider,
      modelVersion: profile.modelVersion ?? 'unknown',
      available: isEligible,
      // The legacy profile does not declare tool/streaming capability.
      supportsTools: null,
      supportsStreaming: null,
      supportsMultimodal: profile.supports_multimodal === true ? true : null,
      contextWindow: profile.context_window ?? null,
      pricingKnown: profile.pricing_known === true,
      costPerMillionUsd:
        profile.pricing_known === true
          ? { input: profile.cost_per_1k_input, output: profile.cost_per_1k_output }
          : null,
    };
  });

  // The privacy-safe task signature for this request.
  let taskSignature: TaskSignature | undefined;
  try {
    taskSignature = deriveTaskSignature({ prompt });
  } catch {
    taskSignature = undefined;
  }

  // The customer's durable memory: historical episodes and the neighbour index
  // derived from them. Never the prompt text — only signature terms.
  let episodes: Episode[] | undefined;
  let neighbourTasks: QueryNeighbourTask[] | undefined;
  try {
    const mem = getGatewayMemory();
    const list = mem ? mem.episodes() : [];
    if (list.length > 0) {
      episodes = list;
      neighbourTasks = buildNeighbourTasksFromEpisodes(list);
    }
  } catch {
    episodes = undefined;
    neighbourTasks = undefined;
  }

  // The pinned price snapshot for this decision (ADR-013 step 1). It records
  // exactly which price table was in force, so a reported cost advantage can
  // be reproduced later.
  const priceSnapshot = buildPriceSnapshot(
    names.map((name) => {
      const profile = profiles[name];
      return {
        model: name,
        provider: profile?.provider ?? 'unknown',
        modelVersion: profile?.modelVersion ?? 'unknown',
        pricingKnown: profile?.pricing_known === true,
        costPer1kInput: profile?.pricing_known === true ? profile.cost_per_1k_input : null,
        costPer1kOutput: profile?.pricing_known === true ? profile.cost_per_1k_output : null,
        costPer1kCacheRead: profile?.cost_per_1k_cache_read ?? null,
        costPer1kCacheWrite: profile?.cost_per_1k_cache_write ?? null,
        pricingSource: profile?.pricing_source ?? null,
        pricingVerified: profile?.pricing_verified_at ?? null,
      };
    }),
    { capturedAt: new Date().toISOString() }
  );

  return {
    requestId: `route-${Date.now()}-${++_decisionRequestSeq}`,
    prompt,
    candidates,
    // The legacy production policy applies its own safety/capability/budget
    // rules and must receive exactly the caller's candidate pool and budget
    // multiplier, so no extra constraints are imposed here.
    constraints: {},
    budgetMultiplier: budget_multiplier,
    priceSnapshot,
    ...(taskSignature ? { taskSignature } : {}),
    ...(episodes ? { episodes } : {}),
    ...(neighbourTasks ? { neighbourTasks } : {}),
    nowMs: Date.now(),
  };
}

/**
 * Build the privacy-safe query-neighbour index from durable episodes.
 *
 * Only signature terms and verified outcomes are used — never prompt text.
 */
function buildNeighbourTasksFromEpisodes(episodes: Episode[]): QueryNeighbourTask[] {
  const tasks: QueryNeighbourTask[] = [];
  for (const episode of episodes) {
    const request = episode.request;
    if (!request) continue;
    const outcomes: QueryNeighbourOutcome[] = [];
    for (const attempt of episode.attempts ?? []) {
      const verification = attempt.verification;
      if (!verification) continue;
      // Only quality-bearing evidence may become a success/failure outcome.
      if (!isQualityBearingEvidenceType(verification.evidenceType)) continue;
      if (verification.outcome !== 'success' && verification.outcome !== 'failure') continue;
      outcomes.push({
        candidateId: attempt.candidateId,
        outcome: verification.outcome,
      });
    }
    if (outcomes.length === 0) continue;
    tasks.push(
      queryNeighbourTaskFromSignature({
        taskId: request.requestId,
        taskSignature: request.taskSignature,
        outcomes,
      })
    );
  }
  return tasks;
}

export function routeQuery(prompt: string, available_models?: string[], budget_multiplier: number = 1.0): RouteDecision {
  // The production decision goes through the pluggable decision-policy
  // registry (ADR-011). legacy_heuristic is the sole production policy; its
  // selector is routeQueryLegacy, so the legacy scorer runs exactly once and
  // the diversity/selection counters are updated exactly once.
  let decision: RouteDecision | null = null;
  const registry = getDecisionPolicyRegistry();
  const policyId = productionDecisionPolicyId();
  let decisionInput: DecisionInput | null = null;
  try {
    decisionInput = buildDecisionInput(prompt, available_models, budget_multiplier);
    const output = registry.decide(policyId, decisionInput);
    if (output.legacyDecision) decision = output.legacyDecision;
  } catch (err) {
    console.warn(
      `[a3m-router] decision policy '${policyId}' failed; falling back to the legacy heuristic: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (!decision) {
    decision = routeQueryLegacy(prompt, available_models, budget_multiplier);
  }

  // A non-legacy A3M_DECISION_POLICY is shadow-only: record its recommendation
  // next to the production choice; it never influences the result.
  const shadowPolicyId = (process.env.A3M_DECISION_POLICY || '').trim();
  if (shadowPolicyId && shadowPolicyId !== PRODUCTION_DECISION_POLICY && decisionInput) {
    const legacyCandidateId =
      decisionInput.candidates.find((c) => c.model === decision!.primary_model)?.candidateId ??
      null;
    recordDecisionPolicyShadow({
      requestId: decisionInput.requestId,
      policyId: shadowPolicyId,
      input: decisionInput,
      legacyCandidateId,
      registry,
    });
  }
  const engineMode = decisionEngineMode();
  if (engineMode === 'shadow') {
    const profiles = getModelProfiles();
    const ids = (decision.diagnostics?.candidates ?? [])
      .filter((candidate) => candidate.eligible)
      .map((candidate) => candidate.model);
    const candidates: ShadowCandidateInput[] = ids
      .filter((id) => profiles[id])
      .map((id) => ({
        id,
        provider: profiles[id].provider,
        // Explicit version from provider.modelVersions, else an honest unknown placeholder.
        modelVersion: profiles[id].modelVersion ?? 'unknown',
        costPer1kInputUsd: profiles[id].cost_per_1k_input,
        costPer1kOutputUsd: profiles[id].cost_per_1k_output,
        latencyMs: profiles[id].latency_ms,
      }));
    // Compare like with like: the legacy pick is converted through the exact
    // same canonical identity as the shadow candidates.
    const legacyInput = decision.primary_model
      ? candidates.find((c) => c.id === decision.primary_model)
      : undefined;
    recordShadow({
      requestId: `shadow-${Date.now()}-${++_shadowSeq}`,
      prompt,
      legacyCandidateId: legacyInput ? shadowCandidateIdentity(legacyInput) : decision.primary_model,
      candidates,
      nowMs: Date.now(),
    });
  } else if (engineMode === 'memory') {
    // Memory-backed shadow policy: record the challenger recommendation; the
    // legacy decision is still returned unchanged. Never throws into routing.
    try {
      const profiles = getModelProfiles();
      const ids = (decision.diagnostics?.candidates ?? [])
      .filter((candidate) => candidate.eligible)
      .map((candidate) => candidate.model);
      const candidates: MemoryChallengerCandidate[] = [];
      const byLegacyId = new Map<string, MemoryChallengerCandidate>();
      for (const id of ids) {
        const p = profiles[id];
        if (!p) continue;
        const modelVersion = p.modelVersion ?? 'unknown';
        const input = { id, provider: p.provider, modelVersion };
        const cand: MemoryChallengerCandidate = {
          candidateId: shadowCandidateIdentity(input),
          provider: p.provider,
          model: shadowCandidateModel(input),
          modelVersion,
          available: true,
          maxContextTokens: p.context_window,
          // Tool/streaming support stays unknown until the provider catalogue
          // explicitly declares it; never fabricate capability metadata.
          supportsMultimodal: p.supports_multimodal,
          costPer1kInputUsd: p.cost_per_1k_input,
          costPer1kOutputUsd: p.cost_per_1k_output,
          latencyMsHint: p.latency_ms,
        };
        candidates.push(cand);
        byLegacyId.set(id, cand);
      }
      const legacyInput = decision.primary_model ? byLegacyId.get(decision.primary_model) : undefined;
      const mem = getGatewayMemory();
      const overrides = resolveChallengerConstraintsFromEnv();
      if (overrides.invalid.length > 0) {
        console.warn(
          `[a3m-router] Ignoring invalid memory challenger configuration: ${overrides.invalid.join('; ')}`
        );
      }
      recordMemoryChallengerShadow({
        requestId: `memory-${Date.now()}-${++_memorySeq}`,
        prompt,
        legacyCandidateId: legacyInput ? legacyInput.candidateId : decision.primary_model,
        candidates,
        episodes: mem ? mem.episodes() : [],
        constraints: overrides.constraints,
        nowMs: Date.now(),
      });
    } catch {
      /* shadow must never fail routing */
    }
  }
  return decision;
}

// ============================================================
// BATCH ROUTING
// ============================================================

export function routeBatch(prompts: string[], options: {
  same_model?: boolean;
  max_cost_per_prompt?: number;
  /** Optional explicit candidate pool shared by all batch prompts. */
  available_models?: string[];
} = {}): RouteDecision[] {
  const decisions = prompts.map((p) => routeQuery(p, options.available_models));
  // With neither constraint requested, preserve the established independent
  // per-prompt choices. Do not silently rewrite routes based on catalogue order.
  if (!options.same_model && options.max_cost_per_prompt === undefined) return decisions;

  const profiles = getModelProfiles();
  type BatchCandidate = {
    model: string;
    score: number;
    profile: ModelProfile;
    estimatedCost: number | null;
  };

  const candidateRows: BatchCandidate[][] = decisions.map((decision, index) => {
    return (decision.diagnostics?.candidates ?? [])
      .filter((candidate) => candidate.eligible)
      .map((candidate) => {
        const profile = profiles[candidate.model];
        if (!profile) return null;
        let estimatedCost: number | null = null;
        if (profile.pricing_known) {
          const inputTokens = countTokens(prompts[index], candidate.model);
          const outputTokens = Math.max(1, Math.round(inputTokens * 1.5));
          estimatedCost =
            (inputTokens * profile.cost_per_1k_input +
              outputTokens * profile.cost_per_1k_output) / 1_000_000;
        }
        return {
          model: candidate.model,
          score: candidate.final_score ?? Number.NEGATIVE_INFINITY,
          profile,
          estimatedCost,
        };
      })
      .filter((row): row is BatchCandidate => row !== null)
      .filter((row) =>
        options.max_cost_per_prompt === undefined ||
        (row.estimatedCost !== null && row.estimatedCost <= options.max_cost_per_prompt)
      )
      .sort((a, b) => b.score - a.score || a.model.localeCompare(b.model));
  });

  const applyCandidate = (
    decision: RouteDecision,
    model: string,
    ranked: BatchCandidate[]
  ): void => {
    const chosen = ranked.find((row) => row.model === model);
    if (!chosen) return;
    decision.primary_model = chosen.model;
    decision.estimated_cost_known = chosen.estimatedCost !== null;
    if (chosen.estimatedCost !== null) decision.estimated_cost = chosen.estimatedCost;
    decision.estimated_latency_ms = chosen.profile.latency_ms;
    decision.provider_type = chosen.profile.type;
    decision.fallback_models = ranked
      .filter((row) => row.model !== chosen.model)
      .map((row) => row.model);
    decision.reasoning =
      `Selected ${chosen.model} from the request's eligible candidate pool` +
      (options.max_cost_per_prompt === undefined
        ? chosen.estimatedCost === null ? '; price is unknown' : ''
        : ` under max_cost_per_prompt=${options.max_cost_per_prompt} USD`);
  };

  if (options.same_model && decisions.length > 0) {
    const common = candidateRows[0].filter((row) =>
      candidateRows.every((rows) => rows.some((other) => other.model === row.model))
    );
    common.sort((a, b) => {
      const scoreA = candidateRows.reduce(
        (sum, rows) => sum + (rows.find((x) => x.model === a.model)?.score ?? 0),
        0
      );
      const scoreB = candidateRows.reduce(
        (sum, rows) => sum + (rows.find((x) => x.model === b.model)?.score ?? 0),
        0
      );
      return scoreB - scoreA || a.model.localeCompare(b.model);
    });
    if (common.length === 0) {
      decisions.forEach((decision) => {
        decision.primary_model = null;
        decision.fallback_models = [];
        decision.confidence = 0;
        decision.estimated_cost_known = false;
        decision.reasoning =
          'No single model is eligible for every batch prompt' +
          (options.max_cost_per_prompt === undefined
            ? '.'
            : ` and has a known-price estimate within max_cost_per_prompt=${options.max_cost_per_prompt} USD.`);
      });
      return decisions;
    }
    const chosenModel = common[0].model;
    decisions.forEach((decision, index) =>
      applyCandidate(decision, chosenModel, candidateRows[index])
    );
    return decisions;
  }

  decisions.forEach((decision, index) => {
    const ranked = candidateRows[index];
    if (ranked.length === 0) {
      decision.primary_model = null;
      decision.fallback_models = [];
      decision.confidence = 0;
      decision.estimated_cost_known = false;
      decision.reasoning =
        `No eligible candidate has a known-price estimate within max_cost_per_prompt=${options.max_cost_per_prompt} USD.`;
      return;
    }
    const current = ranked.find((row) => row.model === decision.primary_model);
    applyCandidate(decision, current?.model ?? ranked[0].model, ranked);
  });

  return decisions;
}

// ============================================================
// TASK RECOMMENDATIONS
// ============================================================

export function recommendForTask(task: string) {
  const features = extractQueryFeatures(task);
  const decision = routeQuery(task);
  return {
    primary: decision.primary_model,
    fallbacks: decision.fallback_models,
    reason: decision.reasoning,
    features,
  };
}

// ============================================================
// ONLINE LEARNING - Update model profiles from feedback
// ============================================================

/**
 * @deprecated Unverified request ratings must not change model capability estimates.
 * Use the workload evidence ledger and authenticated verifier outcomes for task-quality
 * learning. This compatibility helper only maintains a descriptive latency estimate.
 */
export function updateModelProfile(
  model_name: string,
  actual_latency_ms: number,
  _actual_cost: number,
  _quality_rating: number
): void {
  const profiles = getModelProfiles();
  const profile = profiles[model_name];
  if (!profile || !Number.isFinite(actual_latency_ms) || actual_latency_ms < 0) return;

  const alpha = 0.2; // Latency EWMA only; unverified quality and request cost are not priors.
  profile.latency_ms = profile.latency_ms * (1 - alpha) + actual_latency_ms * alpha;
}

// ============================================================
// PROVIDER HEALTH CHECK
// ============================================================

export async function getProviderHealth() {
  const { checkAllProviders } = require("../providers/providerConfig");
  return checkAllProviders();
}

// ============================================================
// Default export
// ============================================================

module.exports = {
  extractQueryFeatures,
  isMultimodalPrompt,
  routeQuery,
  routeBatch,
  recommendForTask,
  updateModelProfile,
  getProviderHealth,
  MODEL_PROFILES,
  invalidateProfileCache,
  resetDiversityState,
};

module.exports.default = module.exports;