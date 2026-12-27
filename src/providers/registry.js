/**
 * Provider Registry - Central registry for all A3M Router providers
 */
export const PROVIDERS = new Map();

// Register providers by name
export function registerProvider(name, config) {
  PROVIDERS.set(name, config);
}

// Get provider by name
export function getProvider(name) {
  return PROVIDERS.get(name);
}

// List all registered providers
export function listProviders() {
  return [...PROVIDERS.entries()];
}

// Remove provider by name
export function removeProvider(name) {
  return PROVIDERS.delete(name);
}

// Export all providers

/**
 * Object-oriented facade used by the LangChain adapter.
 * Keeps the same PROVIDERS map as the functional exports.
 */
export class ProviderRegistry {
  registerProvider(name, config) {
    registerProvider(name, config);
  }

  getProvider(name) {
    return getProvider(name);
  }

  listProviders() {
    return listProviders();
  }

  removeProvider(name) {
    return removeProvider(name);
  }

  /** Return the first registered `provider/model` identifier, or undefined. */
  selectModel() {
    for (const [provider, config] of PROVIDERS.entries()) {
      if (!config) continue;
      const models = Array.isArray(config.models) ? config.models : [];
      const model = config.defaultModel || models[0] || config.model;
      if (typeof model === 'string' && model.trim()) return `${provider}/${model.trim()}`;
    }
    return undefined;
  }

  getStatus() {
    return { providers: [...PROVIDERS.keys()], count: PROVIDERS.size };
  }
}
