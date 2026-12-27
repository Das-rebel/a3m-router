/**
 * RouterArena decision-generation adapter.
 *
 * This adapter covers route selection only. RouterArena performs provider
 * inference and answer evaluation in separate official pipeline steps.
 * It accepts a prompt and returns one model alias in the validated candidate
 * pool. It never reads benchmark labels, category or split metadata.
 */

import { createHash } from 'node:crypto';
import {
  MODEL_PROFILES,
  routeQuery,
  resetDiversityState,
  type RouteDecision,
} from '../routing/advancedRouter';
import {
  normalizeModelVersion,
  parseCandidateIdentity,
} from '../identity/candidateIdentity';

export const ROUTERARENA_MANIFEST_SCHEMA_VERSION = 'routerarena-a3m-manifest-v1';

export interface RouterArenaPriceManifest {
  source: string;
  asOf: string;
  sha256: string;
  currency: 'USD';
  unit: 'USD per 1M tokens';
}

export interface RouterArenaCandidateMapping {
  routerArenaModel: string;
  a3mModelKey: string;
  candidateId: string;
  costPerMillionUsd: { input: number; output: number };
}

export interface RouterArenaManifest {
  schemaVersion: typeof ROUTERARENA_MANIFEST_SCHEMA_VERSION;
  decisionPolicy: 'legacy-stateless';
  priceManifest: RouterArenaPriceManifest;
  candidates: RouterArenaCandidateMapping[];
}

export interface RouterArenaA3MProfile {
  name: string;
  provider: string;
  modelVersion?: string;
  cost_per_1k_input: number;
  cost_per_1k_output: number;
}

export interface ValidatedRouterArenaManifest {
  schemaVersion: typeof ROUTERARENA_MANIFEST_SCHEMA_VERSION;
  decisionPolicy: 'legacy-stateless';
  priceManifest: RouterArenaPriceManifest;
  candidates: RouterArenaCandidateMapping[];
  a3mModelKeys: string[];
  candidatePoolSha256: string;
  byA3MModelKey: Map<string, RouterArenaCandidateMapping>;
}

export interface RouterArenaSelection {
  routerArenaModel: string;
  a3mModelKey: string;
  candidateId: string;
  candidatePoolSha256: string;
  decision: RouteDecision;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('RouterArena manifest: ' + field + ' must be a non-empty string');
  }
  return value.trim();
}

function validPrice(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('RouterArena manifest: ' + field + ' must be a finite non-negative number');
  }
  return value;
}

function samePrice(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(1e-9, Math.abs(a) * 1e-9, Math.abs(b) * 1e-9);
}

/**
 * Validate every declared candidate against the configured A3M profile snapshot.
 * Incomplete mappings, missing candidates, version mismatches and price drift
 * all fail closed rather than silently changing the leaderboard denominator.
 */
export function validateRouterArenaManifest(
  manifest: RouterArenaManifest,
  profiles: Record<string, RouterArenaA3MProfile> =
    MODEL_PROFILES as unknown as Record<string, RouterArenaA3MProfile>
): ValidatedRouterArenaManifest {
  if (manifest?.schemaVersion !== ROUTERARENA_MANIFEST_SCHEMA_VERSION) {
    throw new Error('RouterArena manifest schema must be ' + ROUTERARENA_MANIFEST_SCHEMA_VERSION);
  }
  if (manifest.decisionPolicy !== 'legacy-stateless') {
    throw new Error('RouterArena adapter currently supports only the legacy-stateless policy');
  }

  const price = manifest.priceManifest;
  requiredString(price?.source, 'priceManifest.source');
  requiredString(price?.asOf, 'priceManifest.asOf');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(price.asOf) || !Number.isFinite(Date.parse(price.asOf + 'T00:00:00Z'))) {
    throw new Error('RouterArena manifest: priceManifest.asOf must be YYYY-MM-DD');
  }
  if (price.currency !== 'USD' || price.unit !== 'USD per 1M tokens') {
    throw new Error('RouterArena manifest: prices must use USD per 1M tokens');
  }
  if (!/^[a-f0-9]{64}$/i.test(price.sha256)) {
    throw new Error('RouterArena manifest: priceManifest.sha256 must be a SHA-256 hex digest');
  }
  if (!Array.isArray(manifest.candidates) || manifest.candidates.length === 0) {
    throw new Error('RouterArena manifest must declare at least one candidate');
  }

  const routerAliases = new Set<string>();
  const a3mKeys = new Set<string>();
  const candidateIds = new Set<string>();
  const mappings: RouterArenaCandidateMapping[] = [];

  for (let i = 0; i < manifest.candidates.length; i++) {
    const raw = manifest.candidates[i];
    const routerArenaModel = requiredString(raw?.routerArenaModel, 'candidates[' + i + '].routerArenaModel');
    const a3mModelKey = requiredString(raw?.a3mModelKey, 'candidates[' + i + '].a3mModelKey');
    const candidateId = requiredString(raw?.candidateId, 'candidates[' + i + '].candidateId');
    const inputPrice = validPrice(raw?.costPerMillionUsd?.input, 'candidates[' + i + '].costPerMillionUsd.input');
    const outputPrice = validPrice(raw?.costPerMillionUsd?.output, 'candidates[' + i + '].costPerMillionUsd.output');

    if (routerAliases.has(routerArenaModel)) {
      throw new Error('Duplicate RouterArena model alias: ' + routerArenaModel);
    }
    if (a3mKeys.has(a3mModelKey)) {
      throw new Error('Duplicate A3M model key: ' + a3mModelKey);
    }
    if (candidateIds.has(candidateId)) {
      throw new Error('Duplicate canonical candidate identity: ' + candidateId);
    }

    const profile = profiles[a3mModelKey];
    if (!profile) {
      throw new Error('A3M candidate is unavailable or not configured: ' + a3mModelKey);
    }
    if (profile.name !== a3mModelKey) {
      throw new Error('A3M profile key/name mismatch for ' + a3mModelKey);
    }

    const parsed = parseCandidateIdentity(candidateId);
    if (!parsed) {
      throw new Error('Malformed canonical candidate identity: ' + candidateId);
    }
    const expectedVersion = normalizeModelVersion(profile.modelVersion);
    const allowedModelNames = new Set([
      profile.name,
      profile.name.startsWith(profile.provider + '/')
        ? profile.name.slice(profile.provider.length + 1)
        : profile.name,
    ]);
    if (
      parsed.provider !== profile.provider ||
      parsed.modelVersion !== expectedVersion ||
      !allowedModelNames.has(parsed.model)
    ) {
      throw new Error(
        'Canonical identity mismatch for ' + a3mModelKey +
        ': provider/model/version must match the configured A3M profile'
      );
    }

    const profileInput = validPrice(profile.cost_per_1k_input, 'A3M profile input price');
    const profileOutput = validPrice(profile.cost_per_1k_output, 'A3M profile output price');
    if (!samePrice(profileInput, inputPrice) || !samePrice(profileOutput, outputPrice)) {
      throw new Error(
        'Price mismatch for ' + routerArenaModel + ' mapped to ' + a3mModelKey +
        ': RouterArena manifest input/output=' + inputPrice + '/' + outputPrice +
        '; A3M profile=' + profileInput + '/' + profileOutput +
        '. Refresh the isolated A3M provider config or the pinned price manifest.'
      );
    }

    routerAliases.add(routerArenaModel);
    a3mKeys.add(a3mModelKey);
    candidateIds.add(candidateId);
    mappings.push({
      routerArenaModel,
      a3mModelKey,
      candidateId,
      costPerMillionUsd: { input: inputPrice, output: outputPrice },
    });
  }

  const canonicalPool = mappings
    .slice()
    .sort((a, b) => a.routerArenaModel.localeCompare(b.routerArenaModel))
    .map((m) => ({
      routerArenaModel: m.routerArenaModel,
      a3mModelKey: m.a3mModelKey,
      candidateId: m.candidateId,
      costPerMillionUsd: m.costPerMillionUsd,
    }));
  const candidatePoolSha256 = createHash('sha256')
    .update(JSON.stringify(canonicalPool))
    .digest('hex');

  return {
    schemaVersion: ROUTERARENA_MANIFEST_SCHEMA_VERSION,
    decisionPolicy: 'legacy-stateless',
    priceManifest: { ...price },
    candidates: mappings,
    a3mModelKeys: mappings.map((m) => m.a3mModelKey),
    candidatePoolSha256,
    byA3MModelKey: new Map(mappings.map((m) => [m.a3mModelKey, m])),
  };
}

export interface RouterArenaAdapterDependencies {
  route?: (prompt: string, availableModels: string[], budgetMultiplier: number) => RouteDecision;
  resetDiversity?: () => void;
}

/**
 * Make one stateless legacy routing decision over exactly the manifest candidate
 * pool. Diversity state is reset before each prompt, preventing benchmark row
 * order and prior prompts from affecting a selection.
 *
 * Call only in the isolated RouterArena benchmark worker, never in the live
 * gateway request path.
 */
export function selectRouterArenaModel(
  prompt: string,
  manifest: ValidatedRouterArenaManifest,
  dependencies: RouterArenaAdapterDependencies = {},
): RouterArenaSelection {
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new Error('RouterArena prompt must be a non-empty string');
  }

  const reset = dependencies.resetDiversity ?? resetDiversityState;
  const route = dependencies.route ?? routeQuery;
  reset();

  const decision = route(prompt, manifest.a3mModelKeys, 1.0);
  if (!decision.primary_model) {
    throw new Error('A3M legacy router did not select an eligible RouterArena candidate');
  }
  const mapping = manifest.byA3MModelKey.get(decision.primary_model);
  if (!mapping) {
    throw new Error('A3M selected a model outside the declared RouterArena pool: ' + decision.primary_model);
  }

  return {
    routerArenaModel: mapping.routerArenaModel,
    a3mModelKey: mapping.a3mModelKey,
    candidateId: mapping.candidateId,
    candidatePoolSha256: manifest.candidatePoolSha256,
    decision,
  };
}
