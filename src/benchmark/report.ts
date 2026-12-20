/**
 * Reproducible SYNTHETIC benchmark report.
 *
 * Runs every policy on the same world across several seeds and reports
 * bootstrap confidence intervals instead of bare point estimates. The seed is
 * the unit of uncertainty, so intervals are wide with few seeds; that is
 * honest rather than a claim of precision.
 *
 * All output is labelled synthetic: this is a controlled simulation, not
 * evidence about real-world task quality.
 */

import {
  BENCHMARK_POLICIES,
  runSyntheticBenchmark,
  type BenchmarkPolicy,
  type SyntheticWorld,
} from './decisionBenchmark';
import { bootstrapCI } from '../evaluation/bootstrap';

export interface MetricCI {
  mean: number;
  lo: number;
  hi: number;
}

export interface PolicyReportRow {
  policy: BenchmarkPolicy;
  runs: number;
  successRate: MetricCI;
  /** Null when no run produced a successful task (cost per success undefined). */
  costPerSuccessUsd: MetricCI | null;
  meanRegret: MetricCI;
  constraintViolations: number;
}

export interface BenchmarkReport {
  synthetic: true;
  seeds: number[];
  candidateCount: number;
  taskCount: number;
  rows: PolicyReportRow[];
  markdown: string;
}

function ci(values: number[], seed: number): MetricCI {
  const r = bootstrapCI(values, undefined, { samples: 500, seed });
  return { mean: r.estimate, lo: r.lo, hi: r.hi };
}

export function runBenchmarkReport(
  world: SyntheticWorld,
  seeds: number[] = [1, 2, 3, 4, 5],
  policies: BenchmarkPolicy[] = BENCHMARK_POLICIES
): BenchmarkReport {
  const rows: PolicyReportRow[] = policies.map((policy, pi) => {
    const runs = seeds.map((s) => runSyntheticBenchmark(world, policy, s));
    const success = ci(runs.map((r) => r.successRate), 1000 + pi);
    const regret = ci(runs.map((r) => r.meanRegret), 2000 + pi);
    const finiteCosts = runs.map((r) => r.costPerSuccessUsd).filter((x) => Number.isFinite(x));
    const cost = finiteCosts.length === runs.length ? ci(finiteCosts, 3000 + pi) : null;
    return {
      policy,
      runs: seeds.length,
      successRate: success,
      costPerSuccessUsd: cost,
      meanRegret: regret,
      constraintViolations: runs.reduce((a, r) => a + r.constraintViolations, 0),
    };
  });

  const fmt = (x: number): string => (Number.isFinite(x) ? x.toFixed(4) : 'n/a');
  const lines = [
    '### SYNTHETIC benchmark report',
    '',
    `Simulated world: ${world.candidates.length} candidates, ${world.tasks.length} tasks, seeds ${seeds.join(', ')}.`,
    'These results are synthetic and are **not** evidence of real-world task quality.',
    '',
    '| Policy | Runs | Success rate (95% CI) | Cost / success USD (95% CI) | Mean regret (95% CI) | Constraint violations |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map(
      (r) =>
        `| ${r.policy} | ${r.runs} | ${fmt(r.successRate.mean)} [${fmt(r.successRate.lo)}, ${fmt(r.successRate.hi)}] | ` +
        `${r.costPerSuccessUsd ? `${fmt(r.costPerSuccessUsd.mean)} [${fmt(r.costPerSuccessUsd.lo)}, ${fmt(r.costPerSuccessUsd.hi)}]` : 'n/a'} | ` +
        `${fmt(r.meanRegret.mean)} [${fmt(r.meanRegret.lo)}, ${fmt(r.meanRegret.hi)}] | ${r.constraintViolations} |`
    ),
  ];

  return {
    synthetic: true,
    seeds: [...seeds],
    candidateCount: world.candidates.length,
    taskCount: world.tasks.length,
    rows,
    markdown: lines.join('\n'),
  };
}
