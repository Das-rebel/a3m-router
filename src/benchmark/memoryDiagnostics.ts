/**
 * V4 Phase 5 diagnostics: explain WHY the memory-driven challenger
 * underperforms the global-model baseline on the synthetic benchmark.
 *
 * It does NOT tune thresholds or the locked holdout. It measures:
 * 1. candidate selections and backoff reasons,
 * 2. per-task-family performance contribution,
 * 3. retrieval relevance and evidence coverage,
 * 4. whether task signatures are overly coarse,
 * 5. whether Beta uncertainty bounds are conservative / calibrated,
 * 6. decomposition of the gap into backoff loss vs mis-selection loss vs
 *    inherent candidate-quality headroom (oracle - global baseline),
 * 7. concrete example tasks.
 *
 * Output is deterministic for a given configuration.
 */

import {
  MEMORY_BENCHMARK_POLICIES,
  createMemoryBenchmarkWorld,
  expectedVerifiedSuccess,
  latentOutcome,
  runMemoryBenchmark,
  splitHoldout,
  taskCostUsd,
  type MemoryBenchmarkPolicy,
  type MemoryWorldCandidate,
  type MemoryWorldTask,
} from './memoryBenchmark';
import { deriveTaskSignature } from '../learning/taskSignature';
import type { Episode } from '../learning/episodeStore';
import {
  aggregateScopedEvidence,
  signatureTerms,
  structuralKey,
} from '../learning/retrieval';
import {
  betaEstimate,
  selectWithMemoryChallenger,
  type ChallengerConstraints,
  type MemoryChallengerCandidate,
} from '../learning/memoryChallenger';

export const MEMORY_DIAGNOSTICS_SCHEMA_VERSION = 'memory-benchmark-diagnostics-v1';

const NOW_MS = Date.parse('2026-12-21T12:00:00.000Z');

export interface MemoryDiagnosticsOptions {
  worldSeed?: number;
  candidateCount?: number;
  taskCount?: number;
  holdoutFraction?: number;
  repeats?: number;
  repeatSeedBase?: number;
  splitSeed?: number;
  explorationRate?: number;
  constraints?: ChallengerConstraints;
}

export interface FamilyDiagnostics {
  family: string;
  tasks: number;
  legacySuccessRate: number;
  globalBaselineSuccessRate: number;
  hybridMemorySuccessRate: number;
  hybridBackoffRate: number;
  legacyExpectedSuccessRate: number;
  globalBaselineExpectedSuccessRate: number;
  hybridExpectedSuccessRate: number;
  oracleExpectedSuccessRate: number;
  /** average (oracle - hybrid) expected success on this family */
  hybridExpectedGapToOracle: number;
  /** realized global-baseline success minus realized hybrid success */
  realizedGapToGlobal: number;
  /** tasks * realizedGapToGlobal: contribution to the overall hybrid-vs-global failure */
  realizedGapContribution: number;
  hybridSelections: Record<string, number>;
}

export interface SignatureStats {
  tasks: number;
  distinctFingerprints: number;
  distinctStructuralKeys: number;
  distinctTermSets: number;
  maxTermSetShare: number;
  meanTermsPerTask: number;
  distinctIntents: string[];
  niches: string[];
}

export interface CalibrationRow {
  candidateId: string;
  repeatsWithEvidence: number;
  meanTrainPoint: number | null;
  meanTrainLowerBound: number | null;
  meanRealizedHoldoutSuccess: number | null;
  coverageRealizedAboveLowerBound: number | null;
  meanAbsErrorPoint: number | null;
}

export interface PolicySummary {
  policy: MemoryBenchmarkPolicy;
  expectedSuccessRate: number;
  realizedSuccessRate: number;
}

export interface GapDecomposition {
  oracleExpectedSuccessRate: number;
  globalBaselineExpectedSuccessRate: number;
  hybridExpectedSuccessRate: number;
  legacyExpectedSuccessRate: number;
  /** oracle - global baseline: how much per-task specialization this world offers */
  candidateQualityHeadroom: number;
  hybridExpectedGapToOracle: number;
  /** total expected-loss across all holdout tasks per repeat (not per task) */
  backoffTasks: number;
  backoffExpectedLoss: number;
  backoffExpectedLossPerTask: number;
  nonBackoffTasks: number;
  misselectionTasks: number;
  misselectionExpectedLoss: number;
  misselectionExpectedLossPerTask: number;
}

export interface ExampleCase {
  kind: 'hybrid_win_over_legacy' | 'hybrid_loss_vs_global' | 'hybrid_backoff';
  repeatSeed: number;
  taskId: string;
  prompt: string;
  family: string;
  intent: string;
  legacyChoice: string | null;
  globalChoice: string | null;
  hybridChoice: string | null;
  oracleChoice: string | null;
  hybridBackoff: boolean;
  realized: {
    legacy: boolean;
    global: boolean;
    hybrid: boolean;
    oracle: boolean;
  };
  expectedSuccess: {
    legacy: number | null;
    global: number | null;
    hybrid: number | null;
    oracle: number | null;
  };
  retrieval: {
    matches: number;
    selected: number;
    duplicates: number;
    stale: number;
    sameFamilyShare: number | null;
  };
  backoffReasons?: Record<string, string[]>;
}

export interface RetrievalSummary {
  meanMatches: number;
  meanSelected: number;
  meanDuplicates: number;
  meanStale: number;
  meanSameFamilyShare: number | null;
  meanCandidatesWithQualityEvidence: number;
  meanCandidatesWithTransportEvidence: number;
}

export interface MemoryBenchmarkDiagnostics {
  schemaVersion: typeof MEMORY_DIAGNOSTICS_SCHEMA_VERSION;
  synthetic: true;
  config: {
    worldSeed: number;
    candidateCount: number;
    taskCount: number;
    holdoutFraction: number;
    repeats: number;
    repeatSeedBase: number;
    splitSeed: number;
    explorationRate: number;
    constraints: ChallengerConstraints;
  };
  holdoutTasks: number;
  holdoutHash: string;
  signature: SignatureStats;
  families: FamilyDiagnostics[];
  backoffReasons: Array<{ reason: string; candidates: number }>;
  calibration: CalibrationRow[];
  policySummary: PolicySummary[];
  retrieval: RetrievalSummary;
  gap: GapDecomposition;
  examples: ExampleCase[];
  conclusions: string[];
}

function familyOf(task: MemoryWorldTask): string {
  const sig = deriveTaskSignature({
    prompt: task.prompt,
    streaming: false,
    toolNames: task.tools,
    hasTools: task.tools.length > 0,
  });
  return `${sig.intent ?? 'unknown'}|${task.niche}`;
}

function toChallengerCandidate(c: MemoryWorldCandidate): MemoryChallengerCandidate {
  return {
    candidateId: c.candidateId,
    provider: c.provider,
    model: c.model,
    modelVersion: c.modelVersion,
    available: true,
    maxContextTokens: 128_000,
    supportsTools: true,
    supportsMultimodal: false,
    supportsStreaming: false,
    costPer1kInputUsd: c.costPer1kInputUsd,
    costPer1kOutputUsd: c.costPer1kOutputUsd,
    latencyMsHint: c.latencyMs,
  };
}

/**
 * Count scored verification verdicts per candidate in training episodes
 * (used only for evidence-coverage diagnostics).
 */
function aggregateTrainingQualityCounts(episodes: Episode[]): Record<string, number> {
  const agg = aggregateScopedEvidence(episodes);
  const out: Record<string, number> = {};
  for (const c of agg.candidates) out[c.candidateId] = c.verification.scoredVerdicts;
  return out;
}

function aggregateTrainingTransportCounts(episodes: Episode[]): Record<string, number> {
  const agg = aggregateScopedEvidence(episodes);
  const out: Record<string, number> = {};
  for (const c of agg.candidates) out[c.candidateId] = c.transport.attempts;
  return out;
}

function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function round(n: number | null, digits = 4): number | null {
  return n == null ? null : Number(n.toFixed(digits));
}

/**
 * Run the diagnostic.
 */
export function diagnoseMemoryBenchmark(
  opts: MemoryDiagnosticsOptions = {}
): MemoryBenchmarkDiagnostics {
  const worldSeed = opts.worldSeed ?? 7;
  const candidateCount = opts.candidateCount ?? 4;
  const taskCount = opts.taskCount ?? 400;
  const holdoutFraction = opts.holdoutFraction ?? 0.4;
  const repeats = Math.max(1, opts.repeats ?? 10);
  const repeatSeedBase = opts.repeatSeedBase ?? 1000;
  const splitSeed = opts.splitSeed ?? 13;
  const explorationRate = opts.explorationRate ?? 0.5;
  const constraints = opts.constraints ?? {};

  const world = createMemoryBenchmarkWorld({ seed: worldSeed, candidateCount, taskCount });
  const split = splitHoldout(world, holdoutFraction, splitSeed);
  const candById = new Map(world.candidates.map((c) => [c.candidateId, c]));

  // Map training episode requestIds (train-${taskId}-${i}) back to families.
  const familyByTrainRequestId = new Map<string, string>();
  split.training.forEach((task, i) => {
    familyByTrainRequestId.set(`train-${task.taskId}-${i}`, familyOf(task));
  });

  // ---- signature coarseness (independent of repeats) ----
  const termSetCounts = new Map<string, number>();
  const structuralKeys = new Set<string>();
  const fingerprints = new Set<string>();
  const intents = new Set<string>();
  let totalTerms = 0;
  for (const task of world.tasks) {
    const sig = deriveTaskSignature({
      prompt: task.prompt,
      streaming: false,
      toolNames: task.tools,
      hasTools: task.tools.length > 0,
    });
    const terms = signatureTerms(sig);
    const termKey = terms.join('|');
    termSetCounts.set(termKey, (termSetCounts.get(termKey) ?? 0) + 1);
    structuralKeys.add(structuralKey(sig));
    fingerprints.add(sig.taskFingerprint);
    intents.add(sig.intent ?? 'unknown');
    totalTerms += terms.length;
  }
  const signature: SignatureStats = {
    tasks: world.tasks.length,
    distinctFingerprints: fingerprints.size,
    distinctStructuralKeys: structuralKeys.size,
    distinctTermSets: termSetCounts.size,
    maxTermSetShare: Math.max(...termSetCounts.values()) / world.tasks.length,
    meanTermsPerTask: totalTerms / world.tasks.length,
    distinctIntents: [...intents].sort(),
    niches: [...new Set(world.tasks.map((t) => t.niche))].sort(),
  };

  // ---- per-family / per-repeat accumulation ----
  interface FamilyAcc {
    tasks: number;
    legacy: number[];
    global: number[];
    hybrid: number[];
    backoff: number[];
    legacyExp: number[];
    globalExp: number[];
    hybridExp: number[];
    oracleExp: number[];
    selections: Record<string, number>;
  }
  const familyAcc = new Map<string, FamilyAcc>();
  const familyOfHoldout = new Map<string, string>();
  for (const t of split.holdout) familyOfHoldout.set(t.taskId, familyOf(t));

  const backoffReasonCounts = new Map<string, number>();
  const calAcc = new Map<
    string,
    { points: number[]; lowers: number[]; realized: number[]; coverage: number[]; absErr: number[] }
  >();
  for (const c of world.candidates) {
    calAcc.set(c.candidateId, { points: [], lowers: [], realized: [], coverage: [], absErr: [] });
  }

  const expectedByPolicy: Record<string, number[]> = {};
  const realizedByPolicy: Record<string, number[]> = {};
  for (const p of MEMORY_BENCHMARK_POLICIES) {
    expectedByPolicy[p] = [];
    realizedByPolicy[p] = [];
  }

  let backoffTasks = 0;
  let backoffExpectedLossSum = 0;
  let nonBackoffTasks = 0;
  let misselectionTasks = 0;
  let misselectionExpectedLossSum = 0;

  let sumMatches = 0;
  let sumSelected = 0;
  let sumDuplicates = 0;
  let sumStale = 0;
  let sumSameFamilyShare = 0;
  let sameFamilyShareN = 0;
  let sumCandidatesWithQuality = 0;
  let sumCandidatesWithTransport = 0;
  let decisionCount = 0;

  const examples: ExampleCase[] = [];
  const firstRepeatExamples = new Map<string, ExampleCase>();
  const holdoutTasks: MemoryWorldTask[] = split.holdout;

  for (let r = 0; r < repeats; r++) {
    const repeatSeed = repeatSeedBase + r;
    const run = runMemoryBenchmark(world, {
      repeatSeed,
      constraints,
      explorationRate,
      holdoutFraction,
      splitSeed,
      includeEpisodes: true,
    });
    // Use the EXACT episodes the hybrid policy was trained on in this run
    // (built inside the benchmark's provider-registration context).
    const hybridEpisodes = run.hybridEpisodes ?? [];

    // Calibration: Beta posterior from ALL training evidence vs realized
    // all-candidate expected success on the holdout (offline all-candidate
    // labels are available only because the world is synthetic).
    const trainEvidence = aggregateScopedEvidence(hybridEpisodes);
    for (const c of world.candidates) {
      const ev = trainEvidence.byCandidate[c.candidateId];
      const acc = calAcc.get(c.candidateId)!;
      if (!ev || ev.verification.scoredVerdicts === 0) continue;
      const est = betaEstimate(
        ev.verification.weightedScoreSum,
        Math.max(0, ev.verification.weightSum - ev.verification.weightedScoreSum),
        ev.verification.scoredVerdicts
      );
      let successes = 0;
      for (const task of holdoutTasks) {
        const o = latentOutcome(task, c, repeatSeed, 'holdout');
        if (o.verification?.outcome === 'success') successes++;
      }
      const realized = successes / holdoutTasks.length;
      if (est.point != null && est.lowerBound != null) {
        acc.points.push(est.point);
        acc.lowers.push(est.lowerBound);
        acc.realized.push(realized);
        acc.coverage.push(realized >= est.lowerBound ? 1 : 0);
        acc.absErr.push(Math.abs(est.point - realized));
      }
    }

    for (let i = 0; i < holdoutTasks.length; i++) {
      const task = holdoutTasks[i];
      const family = familyOf(task);
      const sig = deriveTaskSignature({
        prompt: task.prompt,
        streaming: false,
        toolNames: task.tools,
        hasTools: task.tools.length > 0,
      });
      const eligible = world.candidates.filter((c) => taskCostUsd(c, task) <= task.budgetUsd);
      const eligibleCandidates = eligible.map(toChallengerCandidate);

      const decision = selectWithMemoryChallenger({
        taskSignature: sig,
        candidates: eligibleCandidates,
        episodes: hybridEpisodes,
        constraints,
        nowMs: NOW_MS,
      });

      decisionCount++;
      sumMatches += decision.retrieval.matches.length;
      sumSelected += decision.retrieval.selected.length;
      sumDuplicates += decision.retrieval.duplicates.length;
      sumStale += decision.retrieval.stale.length;
      if (decision.retrieval.selected.length > 0) {
        const same = decision.retrieval.selected.filter(
          (m) => familyByTrainRequestId.get(m.request.requestId) === family
        ).length;
        sumSameFamilyShare += same / decision.retrieval.selected.length;
        sameFamilyShareN++;
      }
      sumCandidatesWithQuality += Object.values(
        aggregateTrainingQualityCounts(hybridEpisodes)
      ).filter((n) => n > 0).length;
      sumCandidatesWithTransport += Object.keys(
        aggregateTrainingTransportCounts(hybridEpisodes)
      ).length;

      if (!familyAcc.has(family)) {
        familyAcc.set(family, {
          tasks: 0,
          legacy: [],
          global: [],
          hybrid: [],
          backoff: [],
          legacyExp: [],
          globalExp: [],
          hybridExp: [],
          oracleExp: [],
          selections: {},
        });
      }
      const fa = familyAcc.get(family)!;
      fa.tasks++;

      // Oracle choice by latent expected success among eligible candidates.
      let oracleCandidate: MemoryWorldCandidate | null = null;
      let oracleExp = -1;
      for (const c of eligible) {
        const p = expectedVerifiedSuccess(c, task);
        if (p > oracleExp || (p === oracleExp && oracleCandidate && c.candidateId < oracleCandidate.candidateId)) {
          oracleExp = p;
          oracleCandidate = c;
        }
      }

      const legacyChoice = run.evaluations.legacy.choices[i].candidateId;
      const globalChoice = run.evaluations.global_baseline.choices[i].candidateId;
      const hybridChoice = run.evaluations.hybrid_memory.choices[i].candidateId;
      const hybridBackoff = run.evaluations.hybrid_memory.choices[i].backoff;
      const oracleChoice = run.evaluations.oracle.choices[i].candidateId;

      const legacySuccess = run.evaluations.legacy.choices[i].verifiedSuccess;
      const globalSuccess = run.evaluations.global_baseline.choices[i].verifiedSuccess;
      const hybridSuccess = run.evaluations.hybrid_memory.choices[i].verifiedSuccess;
      const oracleSuccess = run.evaluations.oracle.choices[i].verifiedSuccess;

      const legacyExp = legacyChoice ? expectedVerifiedSuccess(candById.get(legacyChoice)!, task) : 0;
      const globalExp = globalChoice ? expectedVerifiedSuccess(candById.get(globalChoice)!, task) : 0;
      const hybridExp = hybridChoice ? expectedVerifiedSuccess(candById.get(hybridChoice)!, task) : 0;

      fa.legacy.push(legacySuccess ? 1 : 0);
      fa.global.push(globalSuccess ? 1 : 0);
      fa.hybrid.push(hybridSuccess ? 1 : 0);
      fa.backoff.push(hybridBackoff ? 1 : 0);
      fa.legacyExp.push(legacyExp);
      fa.globalExp.push(globalExp);
      fa.hybridExp.push(hybridExp);
      fa.oracleExp.push(oracleExp);
      if (hybridChoice) fa.selections[hybridChoice] = (fa.selections[hybridChoice] ?? 0) + 1;

      for (const p of MEMORY_BENCHMARK_POLICIES) {
        const ch = run.evaluations[p].choices[i];
        const cand = ch.candidateId ? candById.get(ch.candidateId) : undefined;
        expectedByPolicy[p].push(ch.candidateId && cand ? expectedVerifiedSuccess(cand, task) : 0);
        realizedByPolicy[p].push(ch.verifiedSuccess ? 1 : 0);
      }

      if (hybridBackoff) {
        backoffTasks++;
        backoffExpectedLossSum += Math.max(0, oracleExp - hybridExp);
        if (decision.selectedCandidate == null) {
          for (const a of decision.assessments) {
            for (const reason of a.exclusionReasons) {
              backoffReasonCounts.set(reason, (backoffReasonCounts.get(reason) ?? 0) + 1);
            }
          }
        }
      } else {
        nonBackoffTasks++;
        if (hybridChoice !== oracleChoice) {
          misselectionTasks++;
          misselectionExpectedLossSum += Math.max(0, oracleExp - hybridExp);
        }
      }

      // Examples from the first repeat (deterministic).
      if (r === 0) {
        const sameFamily = decision.retrieval.selected.filter(
          (m) => familyByTrainRequestId.get(m.request.requestId) === family
        ).length;
        const example: ExampleCase = {
          kind: hybridBackoff
            ? 'hybrid_backoff'
            : hybridSuccess && !legacySuccess
              ? 'hybrid_win_over_legacy'
              : 'hybrid_loss_vs_global',
          repeatSeed,
          taskId: task.taskId,
          prompt: task.prompt.length > 180 ? `${task.prompt.slice(0, 180)}…` : task.prompt,
          family,
          intent: sig.intent ?? 'unknown',
          legacyChoice,
          globalChoice,
          hybridChoice,
          oracleChoice,
          hybridBackoff,
          realized: {
            legacy: legacySuccess,
            global: globalSuccess,
            hybrid: hybridSuccess,
            oracle: oracleSuccess,
          },
          expectedSuccess: {
            legacy: round(legacyExp),
            global: round(globalExp),
            hybrid: round(hybridExp),
            oracle: round(oracleExp),
          },
          retrieval: {
            matches: decision.retrieval.matches.length,
            selected: decision.retrieval.selected.length,
            duplicates: decision.retrieval.duplicates.length,
            stale: decision.retrieval.stale.length,
            sameFamilyShare:
              decision.retrieval.selected.length > 0
                ? round(sameFamily / decision.retrieval.selected.length)
                : null,
          },
          backoffReasons: hybridBackoff
            ? Object.fromEntries(decision.assessments.map((a) => [a.candidateId, a.exclusionReasons]))
            : undefined,
        };
        if (!firstRepeatExamples.has(example.kind) && example.kind !== 'hybrid_loss_vs_global') {
          firstRepeatExamples.set(example.kind, example);
        }
        if (!firstRepeatExamples.has('hybrid_loss_vs_global') && !hybridSuccess && globalSuccess) {
          firstRepeatExamples.set('hybrid_loss_vs_global', example);
        }
        if (!firstRepeatExamples.has('hybrid_win_over_legacy') && hybridSuccess && !legacySuccess) {
          firstRepeatExamples.set('hybrid_win_over_legacy', example);
        }
      }
    }
  }

  // ---- finalize families ----
  const families: FamilyDiagnostics[] = [];
  for (const [family, fa] of [...familyAcc.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    families.push({
      family,
      tasks: fa.tasks,
      legacySuccessRate: round(mean(fa.legacy)!)!,
      globalBaselineSuccessRate: round(mean(fa.global)!)!,
      hybridMemorySuccessRate: round(mean(fa.hybrid)!)!,
      hybridBackoffRate: round(mean(fa.backoff)!)!,
      legacyExpectedSuccessRate: round(mean(fa.legacyExp)!)!,
      globalBaselineExpectedSuccessRate: round(mean(fa.globalExp)!)!,
      hybridExpectedSuccessRate: round(mean(fa.hybridExp)!)!,
      oracleExpectedSuccessRate: round(mean(fa.oracleExp)!)!,
      hybridExpectedGapToOracle: round((mean(fa.oracleExp) ?? 0) - (mean(fa.hybridExp) ?? 0))!,
      realizedGapToGlobal: round((mean(fa.global) ?? 0) - (mean(fa.hybrid) ?? 0))!,
      realizedGapContribution: round(
        fa.tasks * ((mean(fa.global) ?? 0) - (mean(fa.hybrid) ?? 0))
      )!,
      hybridSelections: fa.selections,
    });
  }

  // ---- calibration ----
  const calibration: CalibrationRow[] = world.candidates.map((c) => {
    const acc = calAcc.get(c.candidateId)!;
    return {
      candidateId: c.candidateId,
      repeatsWithEvidence: acc.points.length,
      meanTrainPoint: round(mean(acc.points)),
      meanTrainLowerBound: round(mean(acc.lowers)),
      meanRealizedHoldoutSuccess: round(mean(acc.realized)),
      coverageRealizedAboveLowerBound: round(mean(acc.coverage)),
      meanAbsErrorPoint: round(mean(acc.absErr)),
    };
  });

  // ---- policy summary ----
  const policySummary: PolicySummary[] = MEMORY_BENCHMARK_POLICIES.map((policy) => ({
    policy,
    expectedSuccessRate: round(mean(expectedByPolicy[policy])!)!,
    realizedSuccessRate: round(mean(realizedByPolicy[policy])!)!,
  }));
  const byPolicy = new Map(policySummary.map((p) => [p.policy, p]));

  const gap: GapDecomposition = {
    oracleExpectedSuccessRate: byPolicy.get('oracle')!.expectedSuccessRate,
    globalBaselineExpectedSuccessRate: byPolicy.get('global_baseline')!.expectedSuccessRate,
    hybridExpectedSuccessRate: byPolicy.get('hybrid_memory')!.expectedSuccessRate,
    legacyExpectedSuccessRate: byPolicy.get('legacy')!.expectedSuccessRate,
    candidateQualityHeadroom: round(
      byPolicy.get('oracle')!.expectedSuccessRate - byPolicy.get('global_baseline')!.expectedSuccessRate
    )!,
    hybridExpectedGapToOracle: round(
      byPolicy.get('oracle')!.expectedSuccessRate - byPolicy.get('hybrid_memory')!.expectedSuccessRate
    )!,
    backoffTasks,
    backoffExpectedLoss: round(backoffExpectedLossSum / repeats)!,
    backoffExpectedLossPerTask: round(backoffExpectedLossSum / repeats / holdoutTasks.length)!,
    nonBackoffTasks,
    misselectionTasks,
    misselectionExpectedLoss: round(misselectionExpectedLossSum / repeats)!,
    misselectionExpectedLossPerTask: round(
      misselectionExpectedLossSum / repeats / holdoutTasks.length
    )!,
  };

  const backoffReasons = [...backoffReasonCounts.entries()]
    .map(([reason, candidates]) => ({ reason, candidates }))
    .sort((a, b) => b.candidates - a.candidates || a.reason.localeCompare(b.reason));

  examples.push(
    firstRepeatExamples.get('hybrid_win_over_legacy') ??
      firstRepeatExamples.get('hybrid_loss_vs_global') ??
      firstRepeatExamples.get('hybrid_backoff')!,
    firstRepeatExamples.get('hybrid_loss_vs_global') ??
      firstRepeatExamples.get('hybrid_backoff')!,
    firstRepeatExamples.get('hybrid_backoff')!
  );
  const uniqueExamples = examples.filter((e, idx, arr) => arr.findIndex((x) => x.taskId === e.taskId) === idx);

  const topReasons = backoffReasons.slice(0, 4).map((r) => `${r.reason} (${r.candidates})`).join(', ');
  const conclusions: string[] = [
    `Candidate-quality headroom in this synthetic world is ${gap.candidateQualityHeadroom.toFixed(4)} ` +
      `(oracle ${gap.oracleExpectedSuccessRate.toFixed(4)} vs global baseline ${gap.globalBaselineExpectedSuccessRate.toFixed(4)}): ` +
      `one candidate dominates across niches, so per-task routing cannot beat the best single model by much.`,
    `Hybrid memory expected success ${gap.hybridExpectedSuccessRate.toFixed(4)} vs legacy ${gap.legacyExpectedSuccessRate.toFixed(4)} ` +
      `vs global baseline ${gap.globalBaselineExpectedSuccessRate.toFixed(4)}.`,
    `Hybrid memory backed off on ${backoffTasks}/${repeats * holdoutTasks.length} holdout decisions ` +
      `(${(100 * backoffTasks / (repeats * holdoutTasks.length)).toFixed(1)}%); top exclusion reasons across candidates: ${topReasons || 'none'}.`,
    `Signature coarseness: ${signature.distinctTermSets} distinct term sets for ${signature.tasks} tasks ` +
      `(${signature.distinctStructuralKeys} structural keys, ${signature.distinctFingerprints} fingerprints; ` +
      `max term-set share ${(signature.maxTermSetShare * 100).toFixed(1)}%, mean ${signature.meanTermsPerTask.toFixed(1)} terms/task).`,
    `Expected gap to oracle ${gap.hybridExpectedGapToOracle.toFixed(4)} decomposes into ` +
      `backoff loss ${gap.backoffExpectedLoss.toFixed(4)} (${gap.backoffTasks} tasks) + ` +
      `mis-selection loss ${gap.misselectionExpectedLoss.toFixed(4)} across ${gap.misselectionTasks} fixed tasks.`,
    `Calibration: ` +
      (calibration
        .filter((c) => c.repeatsWithEvidence > 0)
        .map(
          (c) =>
            `${c.candidateId}: point ${c.meanTrainPoint} vs realized ${c.meanRealizedHoldoutSuccess} ` +
            `(LB ${c.meanTrainLowerBound}, realized>=LB ${c.coverageRealizedAboveLowerBound})`
        )
        .join('; ') || 'no candidate had verification evidence in training'),
  ];

  const retrieval: RetrievalSummary = {
    meanMatches: round(sumMatches / Math.max(1, decisionCount))!,
    meanSelected: round(sumSelected / Math.max(1, decisionCount))!,
    meanDuplicates: round(sumDuplicates / Math.max(1, decisionCount))!,
    meanStale: round(sumStale / Math.max(1, decisionCount))!,
    meanSameFamilyShare:
      sameFamilyShareN > 0 ? round(sumSameFamilyShare / sameFamilyShareN) : null,
    meanCandidatesWithQualityEvidence: round(
      sumCandidatesWithQuality / Math.max(1, decisionCount)
    )!,
    meanCandidatesWithTransportEvidence: round(
      sumCandidatesWithTransport / Math.max(1, decisionCount)
    )!,
  };

  return {
    schemaVersion: MEMORY_DIAGNOSTICS_SCHEMA_VERSION,
    synthetic: true,
    config: {
      worldSeed,
      candidateCount,
      taskCount,
      holdoutFraction,
      repeats,
      repeatSeedBase,
      splitSeed,
      explorationRate,
      constraints,
    },
    holdoutTasks: split.holdoutIds.length,
    holdoutHash: split.holdoutHash,
    signature,
    families,
    backoffReasons,
    calibration,
    policySummary,
    retrieval,
    gap,
    examples: uniqueExamples,
    conclusions,
  };
}

/** Markdown report for the CLI / documentation. */
export function formatMemoryDiagnosticsReport(d: MemoryBenchmarkDiagnostics): string {
  const lines: string[] = [];
  lines.push(`# A3M V4 Memory Evaluation Diagnostics`);
  lines.push('');
  lines.push(`Schema: \`${d.schemaVersion}\` — SYNTHETIC WORLD (not evidence about real models)`);
  lines.push(`Config: \`${JSON.stringify(d.config)}\``);
  lines.push(`Holdout: ${d.holdoutTasks} tasks, hash \`${d.holdoutHash}\``);
  lines.push('');
  lines.push('## Conclusions');
  for (const c of d.conclusions) lines.push(`- ${c}`);
  lines.push('');
  lines.push('## Policy summary (expected vs realized)');
  lines.push('');
  lines.push('| Policy | Expected success | Realized success |');
  lines.push('|---|---:|---:|');
  for (const p of d.policySummary) {
    lines.push(`| ${p.policy} | ${p.expectedSuccessRate.toFixed(4)} | ${p.realizedSuccessRate.toFixed(4)} |`);
  }
  lines.push('');
  lines.push('## Retrieval and evidence coverage');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(d.retrieval, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('## Gap decomposition');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(d.gap, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('## Backoff exclusion reasons (candidate counts across holdout decisions)');
  lines.push('');
  lines.push('| Reason | Candidate exclusions |');
  lines.push('|---|---:|');
  for (const r of d.backoffReasons) lines.push(`| ${r.reason} | ${r.candidates} |`);
  lines.push('');
  lines.push('## Per-task-family diagnostics');
  lines.push('');
  lines.push('| Family | Tasks | Legacy | Global | Hybrid | Hybrid backoff | Legacy exp | Global exp | Hybrid exp | Oracle exp | Hybrid gap to oracle | Realized gap to global | Gap contribution |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const f of d.families) {
    lines.push(
      `| ${f.family} | ${f.tasks} | ${f.legacySuccessRate.toFixed(3)} | ${f.globalBaselineSuccessRate.toFixed(3)} | ${f.hybridMemorySuccessRate.toFixed(3)} | ${f.hybridBackoffRate.toFixed(3)} | ${f.legacyExpectedSuccessRate.toFixed(3)} | ${f.globalBaselineExpectedSuccessRate.toFixed(3)} | ${f.hybridExpectedSuccessRate.toFixed(3)} | ${f.oracleExpectedSuccessRate.toFixed(3)} | ${f.hybridExpectedGapToOracle.toFixed(3)} | ${f.realizedGapToGlobal.toFixed(3)} | ${f.realizedGapContribution.toFixed(2)} |`
    );
  }
  lines.push('');
  lines.push('## Signature coarseness');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(d.signature, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('## Uncertainty calibration (Beta(1,1) posterior, 90% lower bound)');
  lines.push('');
  lines.push('| Candidate | Repeats w/ evidence | Train point | Train LB | Realized holdout | Realized >= LB | Mean abs error |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const c of d.calibration) {
    lines.push(
      `| ${c.candidateId} | ${c.repeatsWithEvidence} | ${c.meanTrainPoint ?? 'n/a'} | ${c.meanTrainLowerBound ?? 'n/a'} | ${c.meanRealizedHoldoutSuccess ?? 'n/a'} | ${c.coverageRealizedAboveLowerBound ?? 'n/a'} | ${c.meanAbsErrorPoint ?? 'n/a'} |`
    );
  }
  lines.push('');
  lines.push('## Example holdout cases (repeat seed 1000)');
  for (const e of d.examples) {
    lines.push('');
    lines.push(`### ${e.kind} — ${e.taskId} (${e.family})`);
    lines.push(`Prompt: ${e.prompt}`);
    lines.push(`intent=${e.intent}; legacy=${e.legacyChoice}; global=${e.globalChoice}; hybrid=${e.hybridChoice} (backoff=${e.hybridBackoff}); oracle=${e.oracleChoice}`);
    lines.push(`realized: legacy=${e.realized.legacy}, global=${e.realized.global}, hybrid=${e.realized.hybrid}, oracle=${e.realized.oracle}`);
    lines.push(`expected: legacy=${e.expectedSuccess.legacy}, global=${e.expectedSuccess.global}, hybrid=${e.expectedSuccess.hybrid}, oracle=${e.expectedSuccess.oracle}`);
    lines.push(`retrieval: matches=${e.retrieval.matches}, selected=${e.retrieval.selected}, duplicates=${e.retrieval.duplicates}, stale=${e.retrieval.stale}, sameFamilyShare=${e.retrieval.sameFamilyShare}`);
    if (e.backoffReasons) lines.push(`backoffReasons: ${JSON.stringify(e.backoffReasons)}`);
  }
  return lines.join('\n');
}
