/**
 * SYNTHETIC policy comparison.
 *
 * This is a controlled simulation with a latent "true quality" per candidate.
 * It is useful for checking invariants and relative behaviour, and is NOT
 * evidence of real-world task quality. Every result carries `synthetic: true`.
 *
 * Policies learn online from simulated verified outcomes. Hard constraints
 * (per-task budget) are applied before selection in every policy, and any
 * violation is counted rather than hidden.
 */

import { SeededRandom } from '../decision/seededRandom';
import { PosteriorStore, posteriorKey } from '../decision/posteriorStore';
import { runMonteCarlo, dominantNiche } from '../decision/monteCarloEngine';
import { selectThompson } from '../decision/thompsonSampler';
import type { Candidate } from '../decision/candidateEligibility';
import type { TaskContext } from '../intelligence/taskContext';
import { EcologicalMemory } from '../ecology/ecologicalMemory';

export type BenchmarkPolicy =
  | 'heuristic'
  | 'ecological'
  | 'thompson'
  | 'mc_ecology'
  | 'harness'
  | 'random'
  | 'cost'
  | 'oracle';

export const BENCHMARK_POLICIES: BenchmarkPolicy[] = [
  'heuristic',
  'ecological',
  'thompson',
  'mc_ecology',
  'harness',
  'random',
  'cost',
  'oracle',
];

export interface WorldCandidate {
  id: string;
  provider: string;
  model: string;
  modelVersion: string;
  trueQuality: number;
  costPer1kInputUsd: number;
  costPer1kOutputUsd: number;
  latencyMs: number;
}

export interface WorldTask {
  niche: string;
  difficulty: number;
  budgetUsd: number;
}

export interface SyntheticWorld {
  candidates: WorldCandidate[];
  tasks: WorldTask[];
}

export interface BenchmarkMetrics {
  synthetic: true;
  policy: BenchmarkPolicy;
  seed: number;
  tasks: number;
  successes: number;
  successRate: number;
  totalCostUsd: number;
  costPerSuccessUsd: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  meanRegret: number;
  constraintViolations: number;
}

/** One call's resource cost: 1000 input + 500 output tokens. */
export function callCostUsd(c: WorldCandidate): number {
  return c.costPer1kInputUsd * 1 + c.costPer1kOutputUsd * 0.5;
}

function percentile(xs: number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))];
}

function toCandidate(c: WorldCandidate): Candidate {
  return {
    id: c.id,
    provider: c.provider,
    model: c.model,
    modelVersion: c.modelVersion,
    costPer1kInputUsd: c.costPer1kInputUsd,
    costPer1kOutputUsd: c.costPer1kOutputUsd,
    available: true,
    supportsTools: true,
    supportsStreaming: true,
  };
}

function contextFor(t: WorldTask): TaskContext {
  return {
    nicheWeights: { [t.niche]: 1 },
    complexity: t.difficulty,
    reasoningDepth: t.difficulty,
    toolRequirements: [],
    riskClass: 'low',
    qualityTarget: 0.7,
    budgetUsd: t.budgetUsd,
    streaming: false,
    constraints: [],
  };
}

export function runSyntheticBenchmark(world: SyntheticWorld, policy: BenchmarkPolicy, seed: number): BenchmarkMetrics {
  const rng = new SeededRandom(seed);
  const store = new PosteriorStore();
  const ecology = new EcologicalMemory();
  const candidates = world.candidates.map(toCandidate);
  const byId = new Map(world.candidates.map((c) => [c.id, c]));

  let successes = 0;
  let totalCostUsd = 0;
  let regretSum = 0;
  let constraintViolations = 0;
  const latencies: number[] = [];

  for (let ti = 0; ti < world.tasks.length; ti++) {
    const task = world.tasks[ti];
    const ctx = contextFor(task);
    const niche = dominantNiche(ctx.nicheWeights);
    const eligible = candidates.filter((c) => callCostUsd(byId.get(c.id)!) <= task.budgetUsd);
    if (eligible.length === 0) {
      constraintViolations++;
      regretSum += 1;
      continue;
    }

    const bestTrue = Math.max(...eligible.map((c) => byId.get(c.id)!.trueQuality));
    let chosen: Candidate;
    let calls = 1;

    switch (policy) {
      case 'random':
        chosen = eligible[Math.floor(rng.next() * eligible.length)];
        break;
      case 'cost':
        chosen = [...eligible].sort((a, b) => callCostUsd(byId.get(a.id)!) - callCostUsd(byId.get(b.id)!))[0];
        break;
      case 'heuristic':
        chosen = [...eligible].sort((a, b) => a.id.localeCompare(b.id))[0];
        break;
      case 'oracle':
        chosen = [...eligible].sort((a, b) => byId.get(b.id)!.trueQuality - byId.get(a.id)!.trueQuality)[0];
        break;
      case 'thompson':
        chosen = selectThompson(eligible, ctx, store, Math.floor(rng.next() * 2 ** 31)).candidate ?? eligible[0];
        break;
      case 'mc_ecology':
      case 'harness': {
        const mc = runMonteCarlo(eligible, ctx, store, { seed: Math.floor(rng.next() * 2 ** 31), samples: 32 });
        chosen = eligible.find((c) => c.id === mc.bestCandidateId) ?? eligible[0];
        break;
      }
      case 'ecological': {
        const ranked = [...eligible].sort((a, b) => {
          const sa = ecology.score({ niche, provider: a.provider, model: a.model, modelVersion: a.modelVersion }, task.difficulty, ti);
          const sb = ecology.score({ niche, provider: b.provider, model: b.model, modelVersion: b.modelVersion }, task.difficulty, ti);
          return sb.score - sa.score || a.id.localeCompare(b.id);
        });
        chosen = ranked[0];
        break;
      }
    }

    // Simulated verified outcome from the latent quality.
    const success = rng.next() < byId.get(chosen.id)!.trueQuality;
    if (success) successes++;
    regretSum += bestTrue - byId.get(chosen.id)!.trueQuality;

    const cost = callCostUsd(byId.get(chosen.id)!);
    totalCostUsd += cost;
    latencies.push(byId.get(chosen.id)!.latencyMs);

    const key = posteriorKey(chosen.id, niche);
    store.updateTransport(key, true);
    store.updateQualityScore(key, success ? 1 : 0, { nowMs: ti });
    store.updateLatency(key, byId.get(chosen.id)!.latencyMs, ti);
    store.updateCost(key, cost, ti);
    ecology.recordVerified({ niche, provider: chosen.provider, model: chosen.model, modelVersion: chosen.modelVersion }, task.difficulty, success ? 1 : 0, ti);

    // Harness: one bounded escalation after a failure, within budget.
    if (policy === 'harness' && !success && task.budgetUsd >= cost * 2) {
      const retry = selectThompson(eligible, ctx, store, Math.floor(rng.next() * 2 ** 31)).candidate;
      if (retry && retry.id !== chosen.id) {
        calls++;
        const s2 = rng.next() < byId.get(retry.id)!.trueQuality;
        if (s2) successes++;
        const c2 = callCostUsd(byId.get(retry.id)!);
        totalCostUsd += c2;
        latencies.push(byId.get(retry.id)!.latencyMs);
        regretSum += Math.min(0, bestTrue - byId.get(retry.id)!.trueQuality); // second chance can only help regret
        const key2 = posteriorKey(retry.id, niche);
        store.updateTransport(key2, true);
        store.updateQualityScore(key2, s2 ? 1 : 0, { nowMs: ti });
        store.updateLatency(key2, byId.get(retry.id)!.latencyMs, ti);
        store.updateCost(key2, c2, ti);
      }
    }
    void calls;
  }

  const n = world.tasks.length || 1;
  return {
    synthetic: true,
    policy,
    seed,
    tasks: world.tasks.length,
    successes,
    successRate: successes / n,
    totalCostUsd,
    costPerSuccessUsd: successes === 0 ? Infinity : totalCostUsd / successes,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    meanRegret: regretSum / n,
    constraintViolations,
  };
}

/** Deterministic synthetic world for tests and demos. */
export function makeSyntheticWorld(seed = 7, candidateCount = 6, taskCount = 200): SyntheticWorld {
  const rng = new SeededRandom(seed);
  const candidates: WorldCandidate[] = Array.from({ length: candidateCount }, (_, i) => ({
    id: `c${i}`,
    provider: `p${i % 2}`,
    model: `m${i}`,
    modelVersion: '1',
    trueQuality: 0.35 + rng.next() * 0.6,
    costPer1kInputUsd: 0.001 + rng.next() * 0.05,
    costPer1kOutputUsd: 0.002 + rng.next() * 0.08,
    latencyMs: 200 + Math.floor(rng.next() * 3000),
  }));
  const niches = ['coding', 'reasoning', 'retrieval', 'creative'];
  const tasks: WorldTask[] = Array.from({ length: taskCount }, () => ({
    niche: niches[Math.floor(rng.next() * niches.length)],
    difficulty: rng.next(),
    budgetUsd: 0.05 + rng.next() * 0.2,
  }));
  return { candidates, tasks };
}
