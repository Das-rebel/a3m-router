/**
 * Canonical, versioned candidate identity.
 *
 * A candidate is exactly (provider, model, modelVersion). Its canonical string
 * form is `provider/model@modelVersion`. Every selector, updater, replay
 * process, event and evaluation must derive the id from this module instead of
 * formatting the string inline, so a provider/model/version can never acquire
 * two different identities in different parts of the system.
 *
 * The version is part of the identity: a new model version is a DIFFERENT
 * candidate and never inherits reputation from an older one.
 *
 * See docs/ROUTER_MEMORY_ARCHITECTURE.md §2 item 6 (canonical identity).
 */

export const CANDIDATE_IDENTITY_SCHEMA_VERSION = 'candidate-identity-v1';

/**
 * Honest placeholder for a gateway path that genuinely does not know the
 * version yet (e.g. shadow recording of static MODEL_PROFILES today). It is
 * an explicit unknown version, never an inherited one.
 */
export const UNKNOWN_MODEL_VERSION = 'unknown';

export interface CandidateIdentity {
  provider: string;
  model: string;
  modelVersion: string;
}

export class CandidateIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CandidateIdentityError';
  }
}

function requirePart(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new CandidateIdentityError(`candidate identity ${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new CandidateIdentityError(`candidate identity ${field} must be non-empty`);
  }
  return trimmed;
}

/**
 * Resolve a model version to a non-empty string.
 *
 * A missing version is recorded as an explicit `unknown` placeholder rather
 * than fabricated. Consumers that need isolation must still treat `unknown`
 * as one bucket, never as "matches every version".
 */
export function normalizeModelVersion(modelVersion?: string | null): string {
  if (typeof modelVersion !== 'string') return UNKNOWN_MODEL_VERSION;
  const trimmed = modelVersion.trim();
  return trimmed || UNKNOWN_MODEL_VERSION;
}

/**
 * Canonical candidate identity: `provider/model@modelVersion`.
 *
 * - `provider` must not contain `/` or `@` (it is the first segment).
 * - `model` may contain `/` (e.g. OpenRouter names such as
 *   `anthropic/claude-3.5-sonnet`); the first `/` separates provider from
 *   model and the LAST `@` separates the version.
 * - All three parts must be non-empty strings.
 */
export function candidateIdentity(provider: string, model: string, modelVersion: string): string {
  const p = requirePart(provider, 'provider');
  const m = requirePart(model, 'model');
  const v = requirePart(modelVersion, 'modelVersion');
  if (p.includes('/') || p.includes('@')) {
    throw new CandidateIdentityError('candidate identity provider must not contain "/" or "@"');
  }
  if (v.includes('@')) {
    throw new CandidateIdentityError('candidate identity modelVersion must not contain "@"');
  }
  return `${p}/${m}@${v}`;
}

/** Parse `provider/model@modelVersion`; returns null when the id is malformed. */
export function parseCandidateIdentity(identity: string): CandidateIdentity | null {
  if (typeof identity !== 'string') return null;
  const id = identity.trim();
  if (!id) return null;
  const at = id.lastIndexOf('@');
  if (at <= 0 || at === id.length - 1) return null;
  const providerAndModel = id.slice(0, at);
  const modelVersion = id.slice(at + 1);
  const slash = providerAndModel.indexOf('/');
  if (slash <= 0 || slash === providerAndModel.length - 1) return null;
  const provider = providerAndModel.slice(0, slash);
  const model = providerAndModel.slice(slash + 1);
  if (!provider || !model || !modelVersion) return null;
  if (provider.includes('@')) return null;
  return { provider, model, modelVersion };
}

/** True when `identity` is a well-formed canonical candidate identity. */
export function isCandidateIdentity(identity: unknown): identity is string {
  return typeof identity === 'string' && parseCandidateIdentity(identity) !== null;
}

/** True when two canonical identities name the same candidate. */
export function sameCandidate(a: string, b: string): boolean {
  const pa = parseCandidateIdentity(a);
  const pb = parseCandidateIdentity(b);
  if (!pa || !pb) return false;
  return pa.provider === pb.provider && pa.model === pb.model && pa.modelVersion === pb.modelVersion;
}
