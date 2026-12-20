/**
 * Ecological memory: niche-specific specialisation assembled from a
 * time-decayed pheromone field and response thresholds.
 *
 * It exposes a bounded exploration floor so under-sampled but eligible
 * candidates remain reachable; the floor never applies to hard-ineligible
 * candidates because those are removed before this layer runs.
 */

import { NichePheromoneField, ecologyKey, type KeyParts, type PheromoneConfig, COMPETENCE_PHEROMONE } from './pheromoneField';
import { ResponseThresholdStore } from './nicheThresholds';

export interface EcologicalScore {
  key: string;
  pheromone: number;
  activation: number;
  score: number;
}

export interface EcologicalConfig {
  pheromone?: PheromoneConfig;
  explorationFloor?: number;
  defaultThreshold?: number;
  minThresholdSamples?: number;
}

export class EcologicalMemory {
  readonly pheromone: NichePheromoneField;
  readonly thresholds: ResponseThresholdStore;
  readonly explorationFloor: number;

  constructor(config: EcologicalConfig = {}) {
    this.pheromone = new NichePheromoneField(config.pheromone ?? COMPETENCE_PHEROMONE);
    this.thresholds = new ResponseThresholdStore(config.defaultThreshold ?? 0.5, config.minThresholdSamples ?? 5);
    this.explorationFloor = config.explorationFloor ?? 0.05;
  }

  /**
   * Score a candidate for a niche. `stimulus` is a calibrated task-difficulty
   * signal (e.g. the niche-weighted complexity in [0,1]).
   */
  score(parts: KeyParts, stimulus: number, nowMs: number): EcologicalScore {
    const key = ecologyKey(parts);
    const pheromone = this.pheromone.get(key, nowMs);
    const act = this.thresholds.activationFor(key, Math.max(stimulus, 1e-6));
    // Additive floor keeps unexplored candidates reachable without inflating
    // proven ones; multiplicative by activation so specialisation still counts.
    const score = Math.max(this.explorationFloor, pheromone * act);
    return { key, pheromone, activation: act, score };
  }

  /**
   * Learn from an independently verified outcome. This is the only entry
   * point: transport results must never be passed here.
   */
  recordVerified(parts: KeyParts, stimulus: number, quality: number, nowMs = Date.now()): void {
    const key = ecologyKey(parts);
    this.pheromone.deposit(key, quality, nowMs);
    this.thresholds.observe(key, Math.max(stimulus, 1e-6), quality >= 0.5, nowMs);
  }

  /** Apply the exploration floor across a set of eligible keys' raw scores. */
  applyFloor(raw: Record<string, number>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) out[k] = Math.max(v, this.explorationFloor);
    return out;
  }

  reset(): void {
    this.pheromone.reset();
    this.thresholds.reset();
  }
}
