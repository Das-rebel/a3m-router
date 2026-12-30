/**
 * AI coding model audit report (V4 coding pilot).
 *
 * Turns an audited workload evidence ledger into a reproducible report that
 * answers the product questions:
 *
 *   1. Which model actually completed each task?
 *   2. Which model passed the independent acceptance and regression checks?
 *   3. What was the total cost per passing task?
 *   4. How much did retries, model switches and prompt-cache misses cost?
 *   5. Did a cheaper model reduce quality or increase completion time?
 *   6. Is there enough evidence to recommend a different model?
 *
 * Everything in the report is derived from authenticated evidence records.
 * Missing cost or cache data is reported as `null` ("unavailable"), never as
 * zero, and the report lists its own limitations rather than hiding them.
 */

import { bootstrapPairedCI } from '../evaluation/bootstrap';
import {
  auditWorkloadLedger,
  validateWorkloadEvidenceRecord,
  type WorkloadEvidenceRecord,
} from '../learning/workloadLedger';
import {
  CODING_WORKLOAD_CONTRACT,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
  type TaskOutcomeContract,
} from '../evaluation/workloadContract';
import type { TaskOutcome } from '../evaluation/outcomeEvaluator';

export const WORKLOAD_REPORT_SCHEMA_VERSION = 'workload-report-v1';

export interface WorkloadReportAttempt {
  recordId: string;
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  modelVersionSource: string | null;
  transport: string;
  responseUsability: string;
  taskOutcome: TaskOutcome;
  costUsd: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheMisses: number | null;
  coldCacheRebuilds: number | null;
  retries: number;
  latencyMs: number;
  timeToSuccessMs: number | null;
  modelChangedInSession: boolean | null;
  fallbackUsed: boolean;
  verifierId: string;
  verifierVersion: string;
  verifiedProperty: string;
  verifierConfidence: number | null;
  receiptId: string | null;
  receiptDigest: string | null;
  criteria: { criterionId: string; passed: boolean | null }[];
}

export interface WorkloadReportTask {
  taskId: string;
  attempts: WorkloadReportAttempt[];
  /** Candidates whose attempt verified the task as solved. */
  completedBy: string[];
  /** True when at least one attempt has a verified (non-`unverified`) outcome. */
  verified: boolean;
}

export interface WorkloadReportCandidate {
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  modelVersionSource: string | null;
  attempts: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  unverified: number;
  verifiedSuccessRate: number | null;
  totalCostUsd: number | null;
  costPerVerifiedSuccessUsd: number | null;
  meanLatencyMs: number | null;
  meanTimeToSuccessMs: number | null;
  retries: number;
  fallbackUsedTrials: number;
  modelChangesInSession: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheMisses: number | null;
  coldCacheRebuilds: number | null;
}

export interface WorkloadReportCostDrivers {
  retries: number;
  modelSwitches: number;
  fallbacks: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheMisses: number | null;
  coldCacheRebuilds: number | null;
  /** Cost of attempts that needed retries, only when their costs are all known. */
  costOfAttemptsWithRetriesUsd: number | null;
  /** Cost of attempts after a model switch in the session, only when known. */
  costOfAttemptsAfterModelSwitchUsd: number | null;
  note: string;
}

export interface WorkloadReportCheaperModelComparison {
  cheapestCandidateId: string;
  highestQualityCandidateId: string;
  cheaperCostPerVerifiedSuccessUsd: number | null;
  highestQualityCostPerVerifiedSuccessUsd: number | null;
  cheaperSuccessRate: number | null;
  highestQualitySuccessRate: number | null;
  cheaperMeanTimeToSuccessMs: number | null;
  highestQualityMeanTimeToSuccessMs: number | null;
  /** Null when either success rate is unavailable. */
  reducedQuality: boolean | null;
  /** Null when either mean time-to-success is unavailable. */
  increasedCompletionTime: boolean | null;
  note: string;
}

export interface WorkloadReportRecommendation {
  action: 'insufficient_evidence' | 'no_change' | 'consider_alternative';
  /** The incumbent model the recommendation is made against. */
  baselineCandidateId: string | null;
  recommendedCandidateId: string | null;
  reason: string;
  sharedVerifiedTasks?: number;
  lift?: number | null;
  ciLo?: number | null;
  ciHi?: number | null;
}

export interface WorkloadReport {
  schemaVersion: typeof WORKLOAD_REPORT_SCHEMA_VERSION;
  generatedAt: string;
  file: string | null;
  audit: { ok: boolean; checked: number; issues: string[] };
  excludedRecords: { recordId: string; reasons: string[] }[];
  tasks: WorkloadReportTask[];
  byCandidate: WorkloadReportCandidate[];
  costDrivers: WorkloadReportCostDrivers;
  cheaperModelComparison: WorkloadReportCheaperModelComparison | null;
  recommendation: WorkloadReportRecommendation;
  limitations: string[];
}

const CONTRACTS: Map<string, TaskOutcomeContract> = new Map([
  [CODING_WORKLOAD_CONTRACT.contractId, CODING_WORKLOAD_CONTRACT],
  [STRUCTURED_TOOL_WORKLOAD_CONTRACT.contractId, STRUCTURED_TOOL_WORKLOAD_CONTRACT],
]);

const candidateIdOf = (r: { provider: string; model: string; modelVersion: string }) =>
  `${r.provider}/${r.model}@${r.modelVersion}`;

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function attemptFromRecord(r: WorkloadEvidenceRecord): WorkloadReportAttempt {
  const c = r.cost ?? {};
  return {
    recordId: r.recordId,
    candidateId: candidateIdOf(r),
    provider: r.provider,
    model: r.model,
    modelVersion: r.modelVersion,
    modelVersionSource: r.modelVersionSource ?? null,
    transport: r.transport,
    responseUsability: r.responseUsability,
    taskOutcome: r.taskOutcome,
    costUsd: numOrNull(c.actualCostUsd),
    promptTokens: numOrNull(c.promptTokens),
    completionTokens: numOrNull(c.completionTokens),
    cacheReadTokens: numOrNull(c.cacheReadTokens),
    cacheWriteTokens: numOrNull(c.cacheWriteTokens),
    cacheMisses: numOrNull(c.cacheMisses),
    coldCacheRebuilds: numOrNull(c.coldCacheRebuilds),
    retries: r.retries ?? 0,
    latencyMs: r.latencyMs ?? 0,
    timeToSuccessMs: numOrNull(r.timeToSuccessMs),
    modelChangedInSession: r.modelChangedInSession ?? null,
    fallbackUsed: r.fallbackUsed === true,
    verifierId: r.verification?.verifierId ?? '',
    verifierVersion: r.verification?.verifierVersion ?? '',
    verifiedProperty: r.verification?.verifiedProperty ?? '',
    verifierConfidence: numOrNull(r.verification?.verifierConfidence),
    receiptId: r.verification?.receiptId ?? r.receipt?.receiptId ?? null,
    receiptDigest: r.verification?.receiptDigest ?? null,
    criteria: (r.verification?.criteria ?? []).map((c) => ({
      criterionId: c.criterionId,
      passed: c.passed,
    })),
  };
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Sum a numeric field across attempts; null if any attempt lacks it. */
function sumComplete<T>(
  items: T[],
  pick: (item: T) => number | null | undefined
): number | null {
  if (items.length === 0) return null;
  let total = 0;
  for (const item of items) {
    const v = pick(item);
    if (v == null) return null;
    total += v;
  }
  return total;
}

export interface BuildWorkloadReportInput {
  evidence: WorkloadEvidenceRecord[];
  /** Secret used to authenticate verifier receipts. */
  receiptSecret?: string;
  file?: string | null;
  generatedAt?: string;
  /** Minimum shared verified tasks before a recommendation can be made. */
  minSharedTasks?: number;
  /** Maximum cost ratio allowed when recommending an alternative model. */
  maxCostRatio?: number;
  /**
   * The model the customer currently uses (the incumbent). A recommendation
   * is made against it. When omitted, the candidate with the most verified
   * outcomes is treated as the incumbent and the report says so.
   */
  baselineCandidateId?: string | null;
}

/**
 * Build the audit report from workload evidence records.
 *
 * Records that fail validation or receipt authentication are excluded and
 * listed under `excludedRecords`; they are never counted.
 */
export function buildWorkloadReport(input: BuildWorkloadReportInput): WorkloadReport {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const minSharedTasks = input.minSharedTasks ?? 20;
  const maxCostRatio = input.maxCostRatio ?? 1.25;

  const excludedRecords: { recordId: string; reasons: string[] }[] = [];
  const valid: WorkloadEvidenceRecord[] = [];

  for (const record of input.evidence) {
    const contract = CONTRACTS.get(String(record?.contractId));
    const errors = validateWorkloadEvidenceRecord(record, {
      contract,
      receiptSecret: input.receiptSecret,
    });
    if (errors.length > 0) {
      excludedRecords.push({
        recordId: String(record?.recordId ?? '<unknown>'),
        reasons: errors,
      });
    } else {
      valid.push(record);
    }
  }

  const audit = auditWorkloadLedger(valid, CONTRACTS, { receiptSecret: input.receiptSecret });

  // Per-task grouping: "which model actually completed each task?"
  const taskIds = [...new Set(valid.map((r) => r.taskId))].sort();
  const tasks: WorkloadReportTask[] = taskIds.map((taskId) => {
    const attempts = valid
      .filter((r) => r.taskId === taskId)
      .map(attemptFromRecord);
    return {
      taskId,
      attempts,
      completedBy: [
        ...new Set(
          attempts.filter((a) => a.taskOutcome === 'success').map((a) => a.candidateId)
        ),
      ].sort(),
      verified: attempts.some((a) => a.taskOutcome !== 'unverified'),
    };
  });

  // Per-candidate metrics.
  const candidateIds = [...new Set(valid.map(candidateIdOf))].sort();
  const byCandidate: WorkloadReportCandidate[] = candidateIds.map((cid) => {
    const recs = valid.filter((r) => candidateIdOf(r) === cid);
    const attempts = recs.map(attemptFromRecord);
    const successes = attempts.filter((a) => a.taskOutcome === 'success');
    const failures = attempts.filter((a) => a.taskOutcome === 'failure' || a.taskOutcome === 'partial');
    const unverified = attempts.filter((a) => a.taskOutcome === 'unverified');
    const first = recs[0];
    const verifiedDenom = successes.length + failures.length;
    const totalCost = sumComplete(attempts, (a) => a.costUsd);
    const successTimes = successes
      .map((a) => a.timeToSuccessMs)
      .filter((v): v is number => v !== null);
    return {
      candidateId: cid,
      provider: first.provider,
      model: first.model,
      modelVersion: first.modelVersion,
      modelVersionSource: first.modelVersionSource ?? null,
      attempts: attempts.length,
      verifiedSuccesses: successes.length,
      verifiedFailures: failures.length,
      unverified: unverified.length,
      verifiedSuccessRate: verifiedDenom > 0 ? successes.length / verifiedDenom : null,
      totalCostUsd: totalCost,
      costPerVerifiedSuccessUsd:
        successes.length > 0 && totalCost != null ? totalCost / successes.length : null,
      meanLatencyMs: mean(attempts.map((a) => a.latencyMs)),
      meanTimeToSuccessMs: mean(successTimes),
      retries: attempts.reduce((sum, a) => sum + a.retries, 0),
      fallbackUsedTrials: attempts.filter((a) => a.fallbackUsed).length,
      modelChangesInSession: attempts.filter((a) => a.modelChangedInSession === true).length,
      cacheReadTokens: sumComplete(attempts, (a) => a.cacheReadTokens),
      cacheWriteTokens: sumComplete(attempts, (a) => a.cacheWriteTokens),
      cacheMisses: sumComplete(attempts, (a) => a.cacheMisses),
      coldCacheRebuilds: sumComplete(attempts, (a) => a.coldCacheRebuilds),
    };
  });

  const attempts = valid.map(attemptFromRecord);

  // Cost drivers.
  const retried = attempts.filter((a) => a.retries > 0);
  const switched = attempts.filter((a) => a.modelChangedInSession === true);
  const costDrivers: WorkloadReportCostDrivers = {
    retries: attempts.reduce((sum, a) => sum + a.retries, 0),
    modelSwitches: switched.length,
    fallbacks: attempts.filter((a) => a.fallbackUsed).length,
    cacheReadTokens: sumComplete(attempts, (a) => a.cacheReadTokens),
    cacheWriteTokens: sumComplete(attempts, (a) => a.cacheWriteTokens),
    cacheMisses: sumComplete(attempts, (a) => a.cacheMisses),
    coldCacheRebuilds: sumComplete(attempts, (a) => a.coldCacheRebuilds),
    costOfAttemptsWithRetriesUsd: sumComplete(retried, (a) => a.costUsd),
    costOfAttemptsAfterModelSwitchUsd: sumComplete(switched, (a) => a.costUsd),
    note:
      'Costs are summed from the actual provider cost recorded on each attempt. ' +
      'A missing cost is reported as unavailable (null), never as zero. Cache ' +
      'savings are not estimated: the provider reports cache token counts, not a ' +
      'separate cache price.',
  };

  // Cheaper model vs highest quality model.
  let cheaperModelComparison: WorkloadReportCheaperModelComparison | null = null;
  const withCost = byCandidate.filter((c) => c.costPerVerifiedSuccessUsd != null);
  const withRate = byCandidate.filter((c) => c.verifiedSuccessRate != null);
  if (withCost.length >= 2 && withRate.length >= 1) {
    const cheapest = [...withCost].sort(
      (a, b) =>
        (a.costPerVerifiedSuccessUsd ?? Infinity) - (b.costPerVerifiedSuccessUsd ?? Infinity) ||
        a.candidateId.localeCompare(b.candidateId)
    )[0];
    const highest = [...withRate].sort(
      (a, b) =>
        (b.verifiedSuccessRate ?? -1) - (a.verifiedSuccessRate ?? -1) ||
        a.candidateId.localeCompare(b.candidateId)
    )[0];
    if (cheapest.candidateId !== highest.candidateId) {
      const reducedQuality =
        cheapest.verifiedSuccessRate != null && highest.verifiedSuccessRate != null
          ? cheapest.verifiedSuccessRate < highest.verifiedSuccessRate
          : null;
      const increasedCompletionTime =
        cheapest.meanTimeToSuccessMs != null && highest.meanTimeToSuccessMs != null
          ? cheapest.meanTimeToSuccessMs > highest.meanTimeToSuccessMs
          : null;
      cheaperModelComparison = {
        cheapestCandidateId: cheapest.candidateId,
        highestQualityCandidateId: highest.candidateId,
        cheaperCostPerVerifiedSuccessUsd: cheapest.costPerVerifiedSuccessUsd,
        highestQualityCostPerVerifiedSuccessUsd: highest.costPerVerifiedSuccessUsd,
        cheaperSuccessRate: cheapest.verifiedSuccessRate,
        highestQualitySuccessRate: highest.verifiedSuccessRate,
        cheaperMeanTimeToSuccessMs: cheapest.meanTimeToSuccessMs,
        highestQualityMeanTimeToSuccessMs: highest.meanTimeToSuccessMs,
        reducedQuality,
        increasedCompletionTime,
        note:
          'A cheaper model can only be judged when both candidates have verified outcomes ' +
          'on the same tasks; the success-rate comparison here is descriptive.',
      };
    }
  }

  // Recommendation: needs an incumbent baseline, enough shared verified tasks
  // and a paired interval.
  const verifiedCandidates = byCandidate.filter(
    (c) => c.verifiedSuccesses + c.verifiedFailures > 0
  );
  let recommendation: WorkloadReportRecommendation;
  if (verifiedCandidates.length < 2) {
    recommendation = {
      action: 'insufficient_evidence',
      baselineCandidateId: null,
      recommendedCandidateId: null,
      reason: 'fewer than two candidates have verified outcomes',
    };
  } else {
    // The incumbent: the supplied baseline, else the candidate with the most
    // verified outcomes (ties: higher rate, then id).
    const supplied = input.baselineCandidateId ?? null;
    const baseline = supplied
      ? verifiedCandidates.find((c) => c.candidateId === supplied) ?? null
      : [...verifiedCandidates].sort(
          (a, b) =>
            b.verifiedSuccesses + b.verifiedFailures - (a.verifiedSuccesses + a.verifiedFailures) ||
            (b.verifiedSuccessRate ?? -1) - (a.verifiedSuccessRate ?? -1) ||
            a.candidateId.localeCompare(b.candidateId)
        )[0];

    if (!baseline) {
      recommendation = {
        action: 'insufficient_evidence',
        baselineCandidateId: supplied,
        recommendedCandidateId: null,
        reason: `the supplied baseline candidate '${supplied}' has no verified outcomes`,
      };
    } else {
      // tasks where both baseline and a candidate have a verified outcome
      const outcomeByTaskCandidate = new Map<string, 'success' | 'failure'>();
      for (const r of valid) {
        if (r.taskOutcome === 'success')
          outcomeByTaskCandidate.set(`${r.taskId}|${candidateIdOf(r)}`, 'success');
        else if (r.taskOutcome === 'failure' || r.taskOutcome === 'partial')
          outcomeByTaskCandidate.set(`${r.taskId}|${candidateIdOf(r)}`, 'failure');
      }

      let bestAlternative: {
        candidateId: string;
        shared: number;
        lift: number;
        lo: number;
        hi: number;
        costRatio: number | null;
      } | null = null;
      let maxShared = 0;

      for (const cand of verifiedCandidates) {
        if (cand.candidateId === baseline.candidateId) continue;
        const a: number[] = [];
        const b: number[] = [];
        for (const t of taskIds) {
          const p = outcomeByTaskCandidate.get(`${t}|${cand.candidateId}`);
          const q = outcomeByTaskCandidate.get(`${t}|${baseline.candidateId}`);
          if (!p || !q) continue;
          a.push(p === 'success' ? 1 : 0);
          b.push(q === 'success' ? 1 : 0);
        }
        maxShared = Math.max(maxShared, a.length);
        if (a.length < minSharedTasks) continue;
        const ci = bootstrapPairedCI(a, b, { samples: 2000, seed: 1337, confidence: 0.95 });
        const lift = ci.estimate;
        const costRatio =
          cand.costPerVerifiedSuccessUsd != null &&
          baseline.costPerVerifiedSuccessUsd != null &&
          baseline.costPerVerifiedSuccessUsd > 0
            ? cand.costPerVerifiedSuccessUsd / baseline.costPerVerifiedSuccessUsd
            : null;
        if (ci.lo > 0 && costRatio != null && costRatio <= maxCostRatio) {
          if (!bestAlternative || lift > bestAlternative.lift) {
            bestAlternative = {
              candidateId: cand.candidateId,
              shared: a.length,
              lift,
              lo: ci.lo,
              hi: ci.hi,
              costRatio,
            };
          }
        }
      }

      if (maxShared < minSharedTasks) {
        recommendation = {
          action: 'insufficient_evidence',
          baselineCandidateId: baseline.candidateId,
          recommendedCandidateId: null,
          reason: `fewest shared verified tasks (${maxShared}) is below the required ${minSharedTasks}`,
          sharedVerifiedTasks: maxShared,
        };
      } else if (bestAlternative) {
        recommendation = {
          action: 'consider_alternative',
          baselineCandidateId: baseline.candidateId,
          recommendedCandidateId: bestAlternative.candidateId,
          reason:
            `${bestAlternative.candidateId} has a paired verified-success lift of ` +
            `${bestAlternative.lift.toFixed(4)} over ${baseline.candidateId} ` +
            `(95% CI [${bestAlternative.lo.toFixed(4)}, ${bestAlternative.hi.toFixed(4)}]) ` +
            `at a cost ratio of ${bestAlternative.costRatio!.toFixed(2)}x`,
          sharedVerifiedTasks: bestAlternative.shared,
          lift: bestAlternative.lift,
          ciLo: bestAlternative.lo,
          ciHi: bestAlternative.hi,
        };
      } else {
        recommendation = {
          action: 'no_change',
          baselineCandidateId: baseline.candidateId,
          recommendedCandidateId: null,
          reason:
            `no candidate has a paired 95% confidence lower bound above zero with an acceptable ` +
            `cost ratio over the incumbent (${baseline.candidateId})`,
          sharedVerifiedTasks: maxShared,
        };
      }
    }
  }

  // Limitations, stated in the report itself.
  const limitations: string[] = [];
  if (excludedRecords.length > 0) {
    limitations.push(
      `${excludedRecords.length} evidence record(s) were excluded because they failed validation or receipt authentication`
    );
  }
  if (!audit.ok) {
    limitations.push(`ledger audit reported ${audit.issues.length} issue(s)`);
  }
  if (attempts.length === 0) limitations.push('no evidence records were supplied');
  if (byCandidate.some((c) => c.totalCostUsd == null)) {
    limitations.push(
      'some attempts have no recorded cost; total cost and cost per passing task are reported as null for those candidates'
    );
  }
  if (attempts.some((a) => a.cacheReadTokens == null && a.cacheWriteTokens == null)) {
    limitations.push(
      'cache telemetry is missing for some attempts; cache token totals are reported as null, not zero'
    );
  }
  if (tasks.some((t) => !t.verified)) {
    limitations.push(
      `${tasks.filter((t) => !t.verified).length} task(s) have only unverified attempts; they are excluded from success rates`
    );
  }
  if (recommendation.action === 'insufficient_evidence') {
    limitations.push(`recommendation unavailable: ${recommendation.reason}`);
  }
  limitations.push(
    'only independently verified outcomes count as success; a successful HTTP response is never task success'
  );

  return {
    schemaVersion: WORKLOAD_REPORT_SCHEMA_VERSION,
    generatedAt,
    file: input.file ?? null,
    audit: { ok: audit.ok, checked: audit.checked, issues: audit.issues },
    excludedRecords,
    tasks,
    byCandidate,
    costDrivers,
    cheaperModelComparison,
    recommendation,
    limitations,
  };
}

function fmt(n: number | null | undefined, digits = 4): string {
  return n == null ? 'unavailable' : n.toFixed(digits);
}

/** Human-readable markdown version of the report. */
export function formatWorkloadReportMarkdown(report: WorkloadReport): string {
  const lines: string[] = [];
  lines.push('# AI Coding Model Audit');
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  if (report.file) lines.push(`Evidence file: \`${report.file}\``);
  lines.push('');
  lines.push(`Audit: **${report.audit.ok ? 'ok' : 'FAILED'}** (${report.audit.checked} record(s) checked)`);
  for (const issue of report.audit.issues) lines.push(`- ${issue}`);
  if (report.excludedRecords.length > 0) {
    lines.push(`Excluded records: ${report.excludedRecords.length}`);
    for (const e of report.excludedRecords) {
      lines.push(`- \`${e.recordId}\`: ${e.reasons.join('; ')}`);
    }
  }
  lines.push('');

  lines.push('## Which model completed each task?');
  lines.push('');
  lines.push('| Task | Attempts | Completed by | Verified |');
  lines.push('|---|---|---|---|');
  for (const t of report.tasks) {
    lines.push(
      `| ${t.taskId} | ${t.attempts.length} | ${t.completedBy.length > 0 ? t.completedBy.join(', ') : 'none'} | ${t.verified ? 'yes' : 'no (unverified only)'} |`
    );
  }
  lines.push('');

  lines.push('## Per-model results');
  lines.push('');
  lines.push(
    '| Candidate | Attempts | Verified success | Verified failure | Unverified | Verified success rate | Cost per passing task (USD) | Mean time to success (ms) |'
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const c of report.byCandidate) {
    lines.push(
      `| ${c.candidateId} | ${c.attempts} | ${c.verifiedSuccesses} | ${c.verifiedFailures} | ${c.unverified} | ${fmt(c.verifiedSuccessRate)} | ${fmt(c.costPerVerifiedSuccessUsd)} | ${fmt(c.meanTimeToSuccessMs, 0)} |`
    );
  }
  lines.push('');

  lines.push('## Acceptance and regression checks (per verified attempt)');
  lines.push('');
  lines.push('| Task | Candidate | Outcome | build_succeeds | tests_pass | independent_acceptance | no_regression | Verifier | Receipt |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const t of report.tasks) {
    for (const a of t.attempts) {
      const byId = (id: string) => {
        const c = a.criteria.find((x) => x.criterionId === id);
        return c == null ? 'n/a' : c.passed === true ? 'pass' : c.passed === false ? 'fail' : 'not evaluated';
      };
      lines.push(
        `| ${t.taskId} | ${a.candidateId} | ${a.taskOutcome} | ${byId('build_succeeds')} | ${byId('tests_pass')} | ${byId('independent_acceptance')} | ${byId('no_regression')} | ${a.verifierId}@${a.verifierVersion} | ${a.receiptId ?? 'none'} |`
      );
    }
  }
  lines.push('');

  lines.push('## Cost drivers');
  lines.push('');
  const cd = report.costDrivers;
  lines.push(`- Retries: ${cd.retries}`);
  lines.push(`- Model switches within a session: ${cd.modelSwitches}`);
  lines.push(`- Fallbacks: ${cd.fallbacks}`);
  lines.push(`- Cache read tokens: ${fmt(cd.cacheReadTokens, 0)}`);
  lines.push(`- Cache write tokens: ${fmt(cd.cacheWriteTokens, 0)}`);
  lines.push(`- Cache misses: ${fmt(cd.cacheMisses, 0)}`);
  lines.push(`- Cold-cache rebuilds: ${fmt(cd.coldCacheRebuilds, 0)}`);
  lines.push(`- Cost of attempts with retries (USD): ${fmt(cd.costOfAttemptsWithRetriesUsd)}`);
  lines.push(`- Cost of attempts after a model switch (USD): ${fmt(cd.costOfAttemptsAfterModelSwitchUsd)}`);
  lines.push(`- Note: ${cd.note}`);
  lines.push('');

  if (report.cheaperModelComparison) {
    const cc = report.cheaperModelComparison;
    lines.push('## Cheaper model vs highest verified success');
    lines.push('');
    lines.push(`- Cheapest candidate: ${cc.cheapestCandidateId} (success rate ${fmt(cc.cheaperSuccessRate)}, cost/passing task ${fmt(cc.cheaperCostPerVerifiedSuccessUsd)}, mean time to success ${fmt(cc.cheaperMeanTimeToSuccessMs, 0)} ms)`);
    lines.push(`- Highest success candidate: ${cc.highestQualityCandidateId} (success rate ${fmt(cc.highestQualitySuccessRate)}, cost/passing task ${fmt(cc.highestQualityCostPerVerifiedSuccessUsd)}, mean time to success ${fmt(cc.highestQualityMeanTimeToSuccessMs, 0)} ms)`);
    lines.push(`- Reduced quality: ${cc.reducedQuality == null ? 'unavailable' : cc.reducedQuality ? 'yes' : 'no'}`);
    lines.push(`- Increased completion time: ${cc.increasedCompletionTime == null ? 'unavailable' : cc.increasedCompletionTime ? 'yes' : 'no'}`);
    lines.push(`- Note: ${cc.note}`);
    lines.push('');
  }

  lines.push('## Recommendation');
  lines.push('');
  lines.push(`- Action: **${report.recommendation.action}**`);
  lines.push(`- Incumbent baseline: ${report.recommendation.baselineCandidateId ?? 'none'}`);
  lines.push(`- Recommended candidate: ${report.recommendation.recommendedCandidateId ?? 'none'}`);
  lines.push(`- Reason: ${report.recommendation.reason}`);
  lines.push('');

  lines.push('## Limitations');
  lines.push('');
  for (const l of report.limitations) lines.push(`- ${l}`);
  lines.push('');
  return lines.join('\n');
}
