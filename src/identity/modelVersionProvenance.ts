/**
 * Model-version provenance.
 *
 * A3M's evidence is only as trustworthy as the identity it is filed under. A
 * version can come from four distinct sources, and they must never be
 * conflated:
 *
 *  - `exact_version`      provider metadata, an explicit immutable model
 *                           identifier, or a documented provider response
 *  - `configured_version` `provider.modelVersions` in this repo's provider
 *                           configuration (an explicit deployment pin)
 *  - `mutable_alias`      a model alias whose target the provider may change
 *  - `unknown_version`    no version evidence at all
 *
 * A version is never inferred from a marketing name, an arbitrary timestamp or
 * a mutable alias. Unknown stays explicitly unknown, so evidence for one exact
 * model version can never silently contaminate another version's capability
 * estimate.
 *
 * See docs/ROUTER_MEMORY_ARCHITECTURE.md §2 item 6 (canonical identity) and
 * ADR-004 (the request fingerprint is the request identity).
 */

import { UNKNOWN_MODEL_VERSION, normalizeModelVersion } from './candidateIdentity';

export const MODEL_VERSION_PROVENANCE_SCHEMA_VERSION = 'model-version-provenance-v1';

export const MODEL_VERSION_SOURCES = [
  'exact_version',
  'configured_version',
  'mutable_alias',
  'unknown_version',
] as const;

export type ModelVersionSource = (typeof MODEL_VERSION_SOURCES)[number];

export interface ModelVersionProvenance {
  /** Version string used in the canonical candidate identity. */
  modelVersion: string;
  /** Where the version came from. Never inferred from a marketing name. */
  source: ModelVersionSource;
  /**
   * Short, privacy-safe description of the evidence behind the version
   * (e.g. `provider.modelVersions`, `immutable-model-identifier:date`).
   * Never contains prompts, completions or credentials.
   */
  evidence: string | null;
}

export interface ModelVersionInput {
  provider?: string;
  model?: string | null;
  /** Explicit version from provider.modelVersions (configuration). */
  configuredVersion?: string | null;
  /**
   * Exact version reported by the provider itself (metadata or a documented
   * response field). Only pass a value that the provider actually returned.
   */
  runtimeExactVersion?: string | null;
  /** Where a runtime exact version came from, e.g. 'provider-metadata'. */
  runtimeEvidence?: string | null;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Extract a version token from an immutable, dated model identifier.
 *
 * Only two documented snapshot shapes are recognised:
 *   - `...-YYYY-MM-DD`   e.g. `gpt-4o-2024-08-06`
 *   - `...-YYYYMMDD`     e.g. `claude-sonnet-4-20250514`
 *     or `anthropic.claude-3-5-sonnet-20241022`
 *
 * The date must be a plausible real date at the end of the identifier.
 * A year alone (e.g. `-2024`), a marketing name or a `-latest` alias is never
 * treated as an immutable version.
 */
export function extractImmutableModelVersion(model: string): string | null {
  const m = nonEmpty(model);
  if (!m) return null;
  const iso = m.match(/(?:^|[-@_.])(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${iso[1]}-${iso[2]}-${iso[3]}`;
    }
  }
  const compact = m.match(/(?:^|[-@_.])(\d{4})(\d{2})(\d{2})$/);
  if (compact) {
    const month = Number(compact[2]);
    const day = Number(compact[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${compact[1]}${compact[2]}${compact[3]}`;
    }
  }
  return null;
}

/** True when the model name is an alias whose target the provider may repoint. */
export function isMutableAliasModel(model: string): boolean {
  const m = nonEmpty(model);
  if (!m) return false;
  if (extractImmutableModelVersion(m)) return false;
  // Anything that is not a dated snapshot is an alias from A3M's point of view:
  // the provider can repoint it without changing its name.
  return true;
}

/**
 * Resolve the version and its provenance for one candidate.
 *
 * Resolution order (most trustworthy evidence first):
 *   1. runtime exact version returned by the provider -> `exact_version`
 *   2. explicit `provider.modelVersions` configuration   -> `configured_version`
 *   3. immutable dated model identifier                -> `exact_version`
 *   4. any other model name (an alias)                 -> `mutable_alias`
 *   5. nothing known                                   -> `unknown_version`
 *
 * In cases 4 and 5 the identity component is the explicit `unknown`
 * placeholder: the alias is recorded, but no version is invented.
 */
export function resolveModelVersionProvenance(input: ModelVersionInput): ModelVersionProvenance {
  const runtimeExact = nonEmpty(input.runtimeExactVersion);
  if (runtimeExact) {
    return {
      modelVersion: normalizeModelVersion(runtimeExact),
      source: 'exact_version',
      evidence: nonEmpty(input.runtimeEvidence) ?? 'provider-response',
    };
  }

  const configured = nonEmpty(input.configuredVersion);
  if (configured) {
    return {
      modelVersion: normalizeModelVersion(configured),
      source: 'configured_version',
      evidence: 'provider.modelVersions',
    };
  }

  const model = nonEmpty(input.model);
  const immutable = model ? extractImmutableModelVersion(model) : null;
  if (immutable) {
    return {
      modelVersion: immutable,
      source: 'exact_version',
      evidence: 'immutable-model-identifier',
    };
  }

  if (model && model !== UNKNOWN_MODEL_VERSION) {
    return {
      modelVersion: UNKNOWN_MODEL_VERSION,
      source: 'mutable_alias',
      evidence: 'mutable-model-alias',
    };
  }

  return {
    modelVersion: UNKNOWN_MODEL_VERSION,
    source: 'unknown_version',
    evidence: null,
  };
}

/** True when `source` is one of the four known provenance classes. */
export function isModelVersionSource(value: unknown): value is ModelVersionSource {
  return typeof value === 'string' && (MODEL_VERSION_SOURCES as readonly string[]).includes(value);
}

/**
 * Best-effort classification of an existing identity component.
 *
 * Used for legacy records that predate the `modelVersionSource` field: a
 * concrete version string is treated as configured (we cannot know whether it
 * came from a provider response), and the `unknown` placeholder is classified
 * from the model name.
 */
export function classifyExistingModelVersion(
  model: string | null | undefined,
  modelVersion: string | null | undefined
): ModelVersionSource {
  const v = nonEmpty(modelVersion);
  if (v && v !== UNKNOWN_MODEL_VERSION) return 'configured_version';
  const m = nonEmpty(model);
  if (!m || m === UNKNOWN_MODEL_VERSION) return 'unknown_version';
  return extractImmutableModelVersion(m) ? 'exact_version' : 'mutable_alias';
}

export interface VersionProvenanceCounts {
  total: number;
  exact_version: number;
  configured_version: number;
  mutable_alias: number;
  unknown_version: number;
  /** Fraction of records with a concrete (non-unknown) version, 0..1. */
  concreteVersionFraction: number;
}

/**
 * Summarise the provenance of a set of records for diagnostics.
 *
 * Counts are raw and the fraction is only reported over the records actually
 * supplied — no projection or extrapolation.
 */
export function summarizeVersionProvenance(
  records: { model?: string | null; modelVersion?: string | null; modelVersionSource?: ModelVersionSource | null }[]
): VersionProvenanceCounts {
  const counts: VersionProvenanceCounts = {
    total: records.length,
    exact_version: 0,
    configured_version: 0,
    mutable_alias: 0,
    unknown_version: 0,
    concreteVersionFraction: 0,
  };
  for (const r of records) {
    const source = isModelVersionSource(r.modelVersionSource)
      ? r.modelVersionSource
      : classifyExistingModelVersion(r.model, r.modelVersion);
    counts[source]++;
  }
  const concrete = counts.exact_version + counts.configured_version;
  counts.concreteVersionFraction = counts.total > 0 ? concrete / counts.total : 0;
  return counts;
}
