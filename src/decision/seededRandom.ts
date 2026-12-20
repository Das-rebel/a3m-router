/**
 * Reproducible pseudo-random numbers for decision sampling.
 *
 * Core decisions and tests must never use Math.random(): a decision has to be
 * replayable from its recorded seed. mulberry32 is a small, fast, well-known
 * 32-bit generator with good enough statistical quality for sampling.
 */

export interface RandomSource {
  /** Uniform in [0, 1). */
  next(): number;
}

export class SeededRandom implements RandomSource {
  private state: number;

  constructor(seed: number) {
    // Force a 32-bit unsigned integer; 0 is a valid seed for mulberry32.
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform in [min, max). */
  uniform(min: number, max: number): number {
    return min + (max - min) * this.next();
  }
}

/** Deterministic 32-bit hash of a string, for deriving a seed from a request id. */
export function hashSeed(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}
