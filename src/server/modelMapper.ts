/**
 * A3M Router - Model Mapper
 *
 * Maps OpenAI-compatible model names to our provider/model pairs.
 * Supports:
 *   - "auto" → intelligent routing via advancedRouter
 *   - "gpt-4" → best available premium provider
 *   - "gpt-3.5-turbo" → best available fast provider
 *   - "groq/llama-3.3-70b" → specific provider/model
 *   - "claude-3.5-sonnet" → Anthropic provider
 *   - "gemini-2.0-flash" → Google provider
 */

import { routeQuery } from "../routing/advancedRouter";
import { getAvailableProviders } from "../providers/providerConfig";
import {
  resolveModelVersionProvenance,
  type ModelVersionSource,
} from "../identity/modelVersionProvenance";

// ============================================================
// TYPE DEFINITIONS
// ============================================================

export interface ModelMapping {
  providerId: string;
  model: string;
  /** Model version used in the canonical candidate identity (`unknown` when not known). */
  modelVersion?: string;
  /** Where `modelVersion` came from (exact / configured / mutable alias / unknown). */
  modelVersionSource?: ModelVersionSource;
  baseUrl: string;
  apiKey: string | null;
  costPerK: { input: number; output: number };
  type: string;
}

/**
 * Resolve the model version and its provenance for a provider/model.
 *
 * The version comes from an explicit `provider.modelVersions[model]` entry or
 * from an immutable dated model identifier. Anything else is an explicit
 * `unknown` placeholder marked as a mutable alias — a version is never
 * invented from a marketing name.
 */
function modelProvenanceFor(provider: any, model: string): {
  modelVersion: string;
  modelVersionSource: ModelVersionSource;
} {
  const versions = provider?.modelVersions;
  const configured = versions && typeof versions === 'object' ? versions[model] : undefined;
  const resolved = resolveModelVersionProvenance({
    provider: provider?.id,
    model,
    configuredVersion: typeof configured === 'string' ? configured : undefined,
  });
  return { modelVersion: resolved.modelVersion, modelVersionSource: resolved.source };
}

// ============================================================
// OPENAI MODEL ALIASES → provider preference order
// ============================================================

const OPENAI_ALIASES: Record<string, string[]> = {
  "gpt-4": ["openai/gpt-4o", "anthropic/claude-3.5-sonnet", "google/gemini-2.5-pro", "mistral/mistral-large-latest"],
  "gpt-4-turbo": ["openai/gpt-4-turbo", "openai/gpt-4o", "anthropic/claude-3.5-sonnet"],
  "gpt-4o": ["openai/gpt-4o", "anthropic/claude-3.5-sonnet", "google/gemini-2.5-pro"],
  "gpt-4o-mini": ["openai/gpt-4o-mini", "groq/llama-3.3-70b-versatile", "google/gemini-2.0-flash", "mistral/mistral-small-latest"],
  "gpt-3.5-turbo": ["groq/llama-3.3-70b-versatile", "cerebras/llama3.1-8b", "google/gemini-2.0-flash", "mistral/mistral-small-latest", "deepseek/deepseek-chat"],
  "claude-3.5-sonnet": ["anthropic/claude-3.5-sonnet"],
  "claude-3-opus": ["anthropic/claude-3-opus"],
  "claude-3-haiku": ["anthropic/claude-3-haiku"],
  "gemini-2.0-flash": ["google/gemini-2.0-flash"],
  "gemini-2.5-pro": ["google/gemini-2.5-pro"],
  "o1": ["openai/gpt-4o", "anthropic/claude-3.5-sonnet"],
  "o1-mini": ["openai/gpt-4o-mini", "groq/llama-3.3-70b-versatile"],
  "o3-mini": ["openai/gpt-4o-mini", "google/gemini-2.5-flash"],
};

// ============================================================
// MODEL MAPPING
// ============================================================

/**
 * Resolve an OpenAI-compatible model name to a concrete provider/model pair.
 *
 * Resolution order:
 *  1. "auto" → route through advancedRouter
 *  2. "provider/model" format → direct lookup
 *  3. OpenAI alias → preference list lookup
 *  4. Bare model name → search across all providers
 *  5. Fallback → first available provider's first model
 */
export function resolveModel(modelName: string, prompt?: string): ModelMapping | null {
  const available = getAvailableProviders();

  // 1. "auto" → intelligent routing
  // "jev-auto" is retained as a documented alias of "auto": JEV was removed,
  // so both now route heuristically through advancedRouter.
  if (modelName === "auto" || modelName === "jev-auto") {
    const query = prompt || "";
    const route = routeQuery(query);
    if (!route.primary_model) return null;
    // Resolve the nomination through the full index (handles nested model
    // names like "openai/gpt-4o" living under provider "openrouter"), then
    // walk the router's own fallback order, then degrade to a local model.
    // A missing nomination must never 503 while providers exist.
    const idx = buildModelIndex(available);
    for (const key of [route.primary_model, ...route.fallback_models]) {
      const hit = idx.get(key) || lookupProviderModel(key, available);
      if (hit) return hit;
    }
    return firstLocalMapping(available);
  }

  // 2. "provider/model" format → direct lookup
  if (modelName.includes("/")) {
    const mapping = lookupProviderModel(modelName, available);
    if (mapping) return mapping;
  }

  // 3. OpenAI alias → preference list
  const aliasList = OPENAI_ALIASES[modelName];
  if (aliasList) {
    for (const candidate of aliasList) {
      const mapping = lookupProviderModel(candidate, available);
      if (mapping) return mapping;
    }
  }

  // 4. Bare model name → search across all providers
  for (const [providerId, provider] of Object.entries(available)) {
    if (provider.models && provider.models.includes(modelName)) {
      return {
        providerId,
        model: modelName,
        ...modelProvenanceFor(provider, modelName),
        baseUrl: provider.baseUrl || "",
        apiKey: provider.apiKey || null,
        costPerK: provider.costPerK || { input: 0, output: 0 },
        type: provider.type || "api",
      };
    }
  }

  // 5. Fallback → first available provider's first model
  const firstProvider = Object.values(available)[0] as any;
  if (firstProvider && firstProvider.models && firstProvider.models.length > 0) {
    return {
      providerId: firstProvider.id,
      model: firstProvider.models[0],
      ...modelProvenanceFor(firstProvider, firstProvider.models[0]),
      baseUrl: firstProvider.baseUrl || "",
      apiKey: firstProvider.apiKey || null,
      costPerK: firstProvider.costPerK || { input: 0, output: 0 },
      type: firstProvider.type || "api",
    };
  }

  return null;
}

/**
 * Look up a "provider/model" key against the available providers map.
 */
function lookupProviderModel(key: string, available: Record<string, any>): ModelMapping | null {
  const slashIdx = key.indexOf("/");
  const providerId = slashIdx >= 0 ? key.substring(0, slashIdx) : key;
  const model = slashIdx >= 0 ? key.substring(slashIdx + 1) : key;

  const provider = available[providerId];
  if (!provider) return null;

  // Verify the model is in the provider's list (or accept if list is empty)
  if (provider.models && provider.models.length > 0 && !provider.models.includes(model)) {
    return null;
  }

  return {
    providerId,
    model,
    ...modelProvenanceFor(provider, model),
    baseUrl: provider.baseUrl || "",
    apiKey: provider.apiKey || null,
    costPerK: provider.costPerK || { input: 0, output: 0 },
    type: provider.type || "api",
  };
}

/**
 * Index every available provider/model for robust resolution.
 *
 * Key problem this solves: router profiles use provider-INNER model names for
 * nested rosters (OpenRouter models are literally named "openai/gpt-4o"), so
 * routeQuery nominates "openai/gpt-4o" — which lookupProviderModel parses as
 * provider="openai" and misses (hard 503: "No provider available"). The index
 * registers both the full key ("openrouter/openai/gpt-4o") and the bare model
 * name ("openai/gpt-4o") so either form resolves.
 */
function buildModelIndex(available: Record<string, any>): Map<string, ModelMapping> {
  const idx = new Map<string, ModelMapping>();
  for (const [providerId, provider] of Object.entries(available)) {
    const p = provider as any;
    for (const model of p.models || []) {
      const mapping: ModelMapping = {
        providerId,
        model,
        ...modelProvenanceFor(p, model),
        baseUrl: p.baseUrl || "",
        apiKey: p.apiKey || null,
        costPerK: p.costPerK || { input: 0, output: 0 },
        type: p.type || "api",
      };
      if (!idx.has(`${providerId}/${model}`)) idx.set(`${providerId}/${model}`, mapping);
      // Bare-name alias — first provider to claim a name wins (deterministic
      // by available-provider iteration order).
      if (!idx.has(model)) idx.set(model, mapping);
    }
  }
  return idx;
}

/** First available local-tier provider (ollama/lmstudio/vllm) model, if any. */
function firstLocalMapping(available: Record<string, any>): ModelMapping | null {
  for (const [providerId, provider] of Object.entries(available)) {
    const p = provider as any;
    if ((p.type === "local" || providerId === "ollama") && p.models?.length) {
      return {
        providerId,
        model: p.models[0],
        ...modelProvenanceFor(p, p.models[0]),
        baseUrl: p.baseUrl || "",
        apiKey: null,
        costPerK: p.costPerK || { input: 0, output: 0 },
        type: p.type || "local",
      };
    }
  }
  return null;
}

/**
 * List all available models in OpenAI-compatible format.
 */
export function listAvailableModels(): Array<{
  id: string;
  object: string;
  created: number;
  owned_by: string;
}> {
  const available = getAvailableProviders();
  const models: Array<{ id: string; object: string; created: number; owned_by: string }> = [];

  for (const [providerId, provider] of Object.entries(available)) {
    if (provider.models) {
      for (const model of provider.models) {
        models.push({
          id: providerId + "/" + model,
          object: "model",
          created: Math.floor(Date.now() / 1000),
          owned_by: provider.name || providerId,
        });
      }
    }
  }

  // Add aliases
  for (const alias of Object.keys(OPENAI_ALIASES)) {
    models.push({
      id: alias,
      object: "model",
      created: Math.floor(Date.now() / 1000),
      owned_by: "a3m-router",
    });
  }

  return models;
}
