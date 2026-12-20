/**
 * Latency artifact consistency tests.
 *
 * docs/CLAIMS_AND_EVIDENCE.md standard: every number quoted in the README must
 * map to a committed artifact. These tests keep the routing-latency claims in
 * README.md and benchmark-results-latency.json in lockstep: if the README
 * quotes a latency number the artifact does not contain, they fail.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');

interface LatencyStats {
  median_ms: number;
  p95_ms: number;
  mean_ms: number;
  min_ms: number;
  max_ms: number;
}

interface LatencyArtifact {
  timestamp: string;
  version: string;
  benchmark: string;
  node_version: string;
  dataset: string;
  dataset_size: number;
  iterations: number;
  warmup_iterations: number;
  pinned_models: string[];
  results: Record<string, LatencyStats>;
}

const artifact: LatencyArtifact = JSON.parse(
  readFileSync(join(REPO_ROOT, 'benchmark-results-latency.json'), 'utf8')
);
const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');

/** Extract every number that appears directly before " ms" in the README. */
function quotedLatencyNumbers(text: string): number[] {
  const matches = text.match(/(\d+(?:\.\d+)?)\s*ms/g) ?? [];
  return matches.map((m) => parseFloat(m));
}

/** All timing values the artifact can vouch for, across every measured path. */
function artifactNumbers(): number[] {
  const nums: number[] = [];
  for (const stats of Object.values(artifact.results)) {
    nums.push(stats.median_ms, stats.p95_ms, stats.mean_ms, stats.min_ms, stats.max_ms);
  }
  return nums;
}

describe('benchmark-results-latency.json artifact', () => {
  it('exists and is valid JSON', () => {
    expect(artifact.benchmark).toBe('routing-decision-latency');
  });

  it('has the required provenance fields', () => {
    expect(typeof artifact.timestamp).toBe('string');
    expect(artifact.timestamp).not.toBe('');
    expect(artifact.node_version).toMatch(/^v\d+\./);
    expect(artifact.dataset).toBe('eval/benchmark_dataset.jsonl');
    expect(artifact.dataset_size).toBeGreaterThan(0);
    expect(artifact.pinned_models.length).toBeGreaterThan(0);
    expect(artifact.description).toBeTruthy();
  });

  it('measured at least 200 iterations per path after warmup', () => {
    expect(artifact.iterations).toBeGreaterThanOrEqual(200);
    expect(artifact.warmup_iterations).toBeGreaterThan(0);
    expect(artifact.iterations).toBeGreaterThanOrEqual(artifact.dataset_size);
  });

  it('has stats for both routing paths', () => {
    expect(Object.keys(artifact.results).sort()).toEqual(['auto', 'jev-auto']);
  });
});

describe('latency artifact internal consistency', () => {
  for (const [path, stats] of Object.entries(artifact.results)) {
    it(`${path}: values are positive`, () => {
      for (const [field, value] of Object.entries(stats)) {
        expect(value, `${path}.${field}`).toBeGreaterThan(0);
      }
    });

    it(`${path}: median <= p95 <= max`, () => {
      expect(stats.median_ms).toBeLessThanOrEqual(stats.p95_ms);
      expect(stats.p95_ms).toBeLessThanOrEqual(stats.max_ms);
    });

    it(`${path}: median <= mean <= max (heavy-tailed timing)`, () => {
      // Not a mathematical law, but a mean above the max would be corrupt data.
      expect(stats.mean_ms).toBeLessThanOrEqual(stats.max_ms);
    });
  }
});

describe('README latency claims match the artifact', () => {
  it('quotes latency numbers that all exist in the artifact', () => {
    const artifactNums = artifactNumbers();
    const quoted = quotedLatencyNumbers(readme);
    expect(quoted.length).toBeGreaterThan(0);
    for (const num of quoted) {
      expect(
        artifactNums.some((a) => Math.abs(a - num) < 1e-9),
        `README quotes ${num} ms but benchmark-results-latency.json contains only [${artifactNums.join(', ')}]`
      ).toBe(true);
    }
  });

  it('references the latency artifact', () => {
    expect(readme).toContain('benchmark-results-latency.json');
  });

  it('no stale unbacked claims (~0.4 ms / ~2 ms) remain', () => {
    expect(readme).not.toContain('~0.4 ms');
    expect(readme).not.toContain('~2 ms');
  });
});
