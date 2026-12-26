/**
 * Niche-conditioned pheromone memory with elapsed-time decay.
 *
 * Keys are (niche, provider, model, modelVersion). Decay is a function of
 * elapsed time, not of request count, so a quiet service does not "forget"
 * merely because traffic stopped, and a busy one does not evaporate instantly.
 *
 * Two signal types deliberately use different half-lives: model COMPETENCE
 * decays slowly (weeks), provider AVAILABILITY should react quickly (minutes).
 * Construct separate instances with the appropriate config.
 */

import { candidateIdentity, parseCandidateIdentity } from '../identity/candidateIdentity';

export interface PheromoneConfig {
  /** Evaporation per deposit, in [0,1). */
  rho: number;
  /** Deposit size for a fully verified success. */
  delta: number;
  /** Time for a trail to halve. */
  halfLifeMs: number;
}

export const COMPETENCE_PHEROMONE: PheromoneConfig = {
  rho: 0.03,
  delta: 0.35,
  halfLifeMs: 14 * 24 * 60 * 60 * 1000,
};

export const AVAILABILITY_PHEROMONE: PheromoneConfig = {
  rho: 0.05,
  delta: 0.5,
  halfLifeMs: 10 * 60 * 1000,
};

export function decayFactor(elapsedMs: number, halfLifeMs: number): number {
  if (!(elapsedMs > 0)) return 1;
  if (!(halfLifeMs > 0)) return 0;
  return Math.pow(0.5, elapsedMs / halfLifeMs);
}

export interface KeyParts {
  niche: string;
  provider: string;
  model: string;
  modelVersion: string;
}

/** Version is part of the key: reputation never transfers to a new version. */
export function ecologyKey(p: KeyParts): string {
  // Validate/normalise through the canonical identity, then keep the
  // historical `niche|provider|model@version` key format for compatibility.
  const parsed = parseCandidateIdentity(candidateIdentity(p.provider, p.model, p.modelVersion))!;
  return `${p.niche}|${parsed.provider}|${parsed.model}@${parsed.modelVersion}`;
}

interface Entry {
  tau: number;
  lastMs: number;
}

export class NichePheromoneField {
  readonly config: PheromoneConfig;
  private entries = new Map<string, Entry>();

  constructor(config: PheromoneConfig = COMPETENCE_PHEROMONE) {
    this.config = config;
  }

  /** Decayed trail value at `nowMs` (0 when unseen). */
  get(key: string, nowMs: number): number {
    const e = this.entries.get(key);
    if (!e) return 0;
    return e.tau * decayFactor(nowMs - e.lastMs, this.config.halfLifeMs);
  }

  /**
   * Deposit quality-scaled pheromone. Only verified task quality should reach
   * this method; transport success belongs to the availability field.
   */
  deposit(key: string, quality: number, nowMs: number): void {
    const q = Number.isFinite(quality) ? Math.min(1, Math.max(0, quality)) : 0;
    const current = this.get(key, nowMs);
    const next = (1 - this.config.rho) * current + this.config.delta * q;
    this.entries.set(key, { tau: next, lastMs: nowMs });
  }

  /** Decayed snapshot, pruning trails that have effectively vanished. */
  snapshot(nowMs: number, epsilon = 1e-6): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, e] of this.entries) {
      const v = e.tau * decayFactor(nowMs - e.lastMs, this.config.halfLifeMs);
      if (v > epsilon) out[k] = v;
      else this.entries.delete(k);
    }
    return out;
  }

  reset(): void {
    this.entries.clear();
  }
}
