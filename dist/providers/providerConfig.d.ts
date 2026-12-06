/**
 * A3M Router - Generic Provider Configuration System
 *
 * Users can configure their available LLM providers via:
 * 1. Environment variables (*_API_KEY patterns)
 * 2. Config file at ~/.config/a3m-router/providers.json
 * 3. Runtime registration via registerProvider()
 *
 * 83 provider entries across free, cheap, mid-tier, premium, and enterprise tiers.
 *
 * SUPPORT HONESTY: an entry in this table means the provider is CONFIGURED,
 * not that it has been tested against its real API. Per-entry support levels
 * and their in-repo evidence live in `PROVIDER_SUPPORT_LEVELS` below and are
 * documented in docs/provider-catalogue.md. Summary (see the catalogue for
 * the full table):
 *   - implemented    (3): anthropic, google, ollama — dedicated request paths
 *                          in src/server/proxyServer.ts.
 *   - configured    (75): reachable through the generic OpenAI-compatible
 *                          dispatcher; per-provider auth/schema/streaming
 *                          compatibility is NOT verified in this repo.
 *   - declared-only  (5): no usable request path (bedrock, vertex, sagemaker,
 *                          opencode, cloudflare_workers).
 *   - smoke-tested / production-verified: none — no repo evidence exists.
 * All built-in prices are manually configured estimates with no verification
 * date (`pricingSource`; `pricingVerified` is intentionally unset).
 */
export type ProviderTier = 'free' | 'cheap' | 'mid' | 'premium' | 'enterprise';
export type ProviderFormat = 'openai' | 'anthropic' | 'google' | 'cohere' | 'aws-bedrock' | 'google-vertex';
export type ProviderType = 'api' | 'cli' | 'local';
export type ProviderStrategy = 'aggressive' | 'balanced' | 'conservative';
/**
 * Evidence-based support level for a provider entry. Assigned from evidence
 * IN THIS REPO only — never from external claims:
 *   - 'declared-only'   : listed, but no usable request path in this repo
 *                         (empty baseUrl, empty models, or a `format` with
 *                         no implemented dispatcher).
 *   - 'configured'      : reachable via the generic OpenAI-compatible
 *                         dispatcher; per-provider compatibility (auth style,
 *                         request/response schema, streaming) NOT verified.
 *   - 'implemented'     : has a dedicated, provider-specific request path in
 *                         src/server/proxyServer.ts.
 *   - 'smoke-tested'    : reserved for entries whose real request/response
 *                         shape is exercised by a repo test. Currently NONE.
 * 'production-verified' is deliberately NOT a level: it cannot be proven
 * from this repo, so it is never claimed.
 */
export type ProviderSupportLevel = 'declared-only' | 'configured' | 'implemented' | 'smoke-tested';
export interface ProviderCost {
    input: number;
    output: number;
}
export interface ProviderDefinition {
    id: string;
    name: string;
    baseUrl: string;
    apiKeyEnv: string;
    models: string[];
    /**
     * @deprecated DEPRECATED NAME — misnomer kept for public API compatibility.
     * The values are USD per 1,000,000 tokens (NOT per 1K), as the old
     * `// per 1M tokens` comment already said. Use `costPerMillion` (same
     * object) or src/utils/costCalc.ts for all cost arithmetic.
     */
    costPerK: ProviderCost;
    /**
     * Documented alias of `costPerK` — the SAME object under a correct name.
     * Values are USD per 1M tokens. Built-in providers get this backfilled to
     * reference the identical object as `costPerK`.
     */
    costPerMillion?: ProviderCost;
    /**
     * Where the prices came from (e.g. "manually configured estimates" for the
     * built-in table — these are NOT verified live prices).
     */
    pricingSource?: string;
    /** ISO date the prices were last verified against the provider (unset = unverified). */
    pricingVerified?: string;
    tier: ProviderTier;
    format: ProviderFormat;
    type: ProviderType;
    priority: number;
    maxTokens: number;
    cliCommand?: string;
    apiKey?: string | null;
    supports_multimodal?: boolean;
    strategy?: ProviderStrategy;
    /** Evidence-based support level (see ProviderSupportLevel). Backfilled onto built-ins. */
    supportLevel?: ProviderSupportLevel;
    /**
     * Where the support level's evidence lives IN THIS REPO (file path plus a
     * short note). Required whenever supportLevel is set.
     */
    supportEvidence?: string;
}
export declare const DEFAULT_PROVIDERS: Record<string, ProviderDefinition>;
/**
 * Provenance of the built-in price table: these values are manually
 * configured estimates, NOT verified live provider prices. Set on every
 * built-in provider below; `pricingVerified` is intentionally left unset
 * (unset = never verified).
 */
export declare const BUILTIN_PRICING_SOURCE = "manually configured estimates";
export declare const PROVIDER_SUPPORT_LEVELS: Record<string, {
    level: ProviderSupportLevel;
    evidenceFile: string;
    note?: string;
}>;
export declare function loadConfig(configPath?: string): Record<string, ProviderDefinition>;
/**
 * Current provider catalogue (built-ins + runtime-registered, including any
 * providers merged by a previous loadConfig()). Unlike getAvailableProviders(),
 * this does NOT trigger config loading or filesystem access, so it is safe
 * for pure lookups (e.g. cost rate resolution) and in tests.
 * Returns a shallow copy; the provider objects themselves are shared.
 */
export declare function getProviderCatalogSnapshot(): Record<string, ProviderDefinition>;
export declare function getAvailableProviders(): Record<string, ProviderDefinition>;
export declare function registerProvider(id: string, config: Partial<ProviderDefinition>): ProviderDefinition;
export declare function deregisterProvider(id: string): void;
export declare function updateProvider(id: string, updates: Partial<ProviderDefinition>): ProviderDefinition | null;
export declare function healthCheck(providerId: string): Promise<{
    healthy: boolean;
    error?: string;
    latency?: number;
    model?: string;
    type?: string;
}>;
export declare function checkAllProviders(): Promise<Record<string, any>>;
export declare function findCheapestAvailableProvider(model?: string): ProviderDefinition | null;
export declare function findFastestAvailableProvider(): ProviderDefinition | null;
export declare function saveConfig(configPath?: string): string;
