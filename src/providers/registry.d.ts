/**
 * Type declaration for the JavaScript provider registry (src/providers/registry.js).
 * The class facade matches the surface used by the LangChain adapter.
 */
export interface RegistryProviderConfig {
  defaultModel?: string;
  models?: string[];
  model?: string;
  [key: string]: unknown;
}

export const PROVIDERS: Map<string, RegistryProviderConfig>;

export function registerProvider(name: string, config: RegistryProviderConfig): void;
export function getProvider(name: string): RegistryProviderConfig | undefined;
export function listProviders(): Array<[string, RegistryProviderConfig]>;
export function removeProvider(name: string): boolean;

export class ProviderRegistry {
  registerProvider(name: string, config: RegistryProviderConfig): void;
  getProvider(name: string): RegistryProviderConfig | undefined;
  listProviders(): Array<[string, RegistryProviderConfig]>;
  removeProvider(name: string): boolean;
  selectModel(): string | undefined;
  getStatus(): { providers: string[]; count: number };
}
