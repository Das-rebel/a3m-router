"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveModel = resolveModel;
exports.listAvailableModels = listAvailableModels;
const advancedRouter_1 = require("../routing/advancedRouter");
const providerConfig_1 = require("../providers/providerConfig");
// ============================================================
// OPENAI MODEL ALIASES → provider preference order
// ============================================================
const OPENAI_ALIASES = {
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
function resolveModel(modelName, prompt) {
    const available = (0, providerConfig_1.getAvailableProviders)();
    // 1. "auto" → intelligent routing
    if (modelName === "auto") {
        const query = prompt || "";
        const route = (0, advancedRouter_1.routeQuery)(query);
        if (!route.primary_model)
            return null;
        // Resolve the nomination through the full index (handles nested model
        // names like "openai/gpt-4o" living under provider "openrouter"), then
        // walk the router's own fallback order, then degrade to a local model.
        // A missing nomination must never 503 while providers exist.
        const idx = buildModelIndex(available);
        for (const key of [route.primary_model, ...route.fallback_models]) {
            const hit = idx.get(key) || lookupProviderModel(key, available);
            if (hit)
                return hit;
        }
        return firstLocalMapping(available);
    }
    // 1b. "jev-auto" → System One single-pass routing (Jev interface pattern).
    // Lazy + guarded: falls back to the heuristic router if the jev module
    // or its weights are unavailable.
    if (modelName === "jev-auto") {
        const query = prompt || "";
        let route;
        try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { jevRoute } = require("../routing/jev/jevRouter");
            route = jevRoute(query);
        }
        catch {
            route = (0, advancedRouter_1.routeQuery)(query);
        }
        if (!route.primary_model)
            return null;
        return lookupProviderModel(route.primary_model, available);
    }
    // 2. "provider/model" format → direct lookup
    if (modelName.includes("/")) {
        const mapping = lookupProviderModel(modelName, available);
        if (mapping)
            return mapping;
    }
    // 3. OpenAI alias → preference list
    const aliasList = OPENAI_ALIASES[modelName];
    if (aliasList) {
        for (const candidate of aliasList) {
            const mapping = lookupProviderModel(candidate, available);
            if (mapping)
                return mapping;
        }
    }
    // 4. Bare model name → search across all providers
    for (const [providerId, provider] of Object.entries(available)) {
        if (provider.models && provider.models.includes(modelName)) {
            return {
                providerId,
                model: modelName,
                baseUrl: provider.baseUrl || "",
                apiKey: provider.apiKey || null,
                costPerK: provider.costPerK || { input: 0, output: 0 },
                type: provider.type || "api",
            };
        }
    }
    // 5. Fallback → first available provider's first model
    const firstProvider = Object.values(available)[0];
    if (firstProvider && firstProvider.models && firstProvider.models.length > 0) {
        return {
            providerId: firstProvider.id,
            model: firstProvider.models[0],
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
function lookupProviderModel(key, available) {
    const slashIdx = key.indexOf("/");
    const providerId = slashIdx >= 0 ? key.substring(0, slashIdx) : key;
    const model = slashIdx >= 0 ? key.substring(slashIdx + 1) : key;
    const provider = available[providerId];
    if (!provider)
        return null;
    // Verify the model is in the provider's list (or accept if list is empty)
    if (provider.models && provider.models.length > 0 && !provider.models.includes(model)) {
        return null;
    }
    return {
        providerId,
        model,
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
function buildModelIndex(available) {
    const idx = new Map();
    for (const [providerId, provider] of Object.entries(available)) {
        const p = provider;
        for (const model of p.models || []) {
            const mapping = {
                providerId,
                model,
                baseUrl: p.baseUrl || "",
                apiKey: p.apiKey || null,
                costPerK: p.costPerK || { input: 0, output: 0 },
                type: p.type || "api",
            };
            if (!idx.has(`${providerId}/${model}`))
                idx.set(`${providerId}/${model}`, mapping);
            // Bare-name alias — first provider to claim a name wins (deterministic
            // by available-provider iteration order).
            if (!idx.has(model))
                idx.set(model, mapping);
        }
    }
    return idx;
}
/** First available local-tier provider (ollama/lmstudio/vllm) model, if any. */
function firstLocalMapping(available) {
    for (const [providerId, provider] of Object.entries(available)) {
        const p = provider;
        if ((p.type === "local" || providerId === "ollama") && p.models?.length) {
            return {
                providerId,
                model: p.models[0],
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
function listAvailableModels() {
    const available = (0, providerConfig_1.getAvailableProviders)();
    const models = [];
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
//# sourceMappingURL=modelMapper.js.map