/**
 * Official benchmark verifier attestation -> A3M evidence (coding pilot).
 *
 * End-to-end coding benchmarks (Terminal-Bench, SWE-bench Pro V2) have their
 * own official verifier and their own controller/agent/verifier containers.
 * A3M must never claim that a locally rerun test is the official verifier, and
 * must never trust a candidate's self-reported success or a plain JSON boolean
 * from the agent.
 *
 * This module defines the signed attestation that the benchmark controller (in
 * the trusted verifier environment, OUTSIDE the agent/candidate container)
 * emits for one candidate-task trajectory, and the validation / aggregation
 * A3M applies before using it.
 *
 * It binds:
 *   - benchmark name and release
 *   - official task id
 *   - candidate identity (provider/model/version)
 *   - trajectory id and the exact request attempt ids
 *   - the result patch / commit digest
 *   - the official verifier identity, version and verified property
 *   - the official verifier result
 *   - agent start/completion times and verifier start/completion times
 *   - request-level token and actual billed cost records
 *   - retries, fallback and model-switch information
 *
 * It deliberately does not reuse the coding `VerifierReceipt`: that receipt's
 * four criteria are the A3M coding contract's build/test/acceptance/regression
 * checks, while an official benchmark verifier tests a different property.
 * Mapping one onto the other would fabricate evidence.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './verifierReceipt';
import { RAW_CONTENT_FIELDS } from '../learning/workloadLedger';

export const BENCHMARK_ATTESTATION_SCHEMA_VERSION = 'benchmark-attestation-v1';

export const BENCHMARK_ATTESTATION_NAMES = ['terminal_bench', 'swe_bench_pro_v2'] as const;
export type BenchmarkAttestationName = (typeof BENCHMARK_ATTESTATION_NAMES)[number];

export const BENCHMARK_ATTESTATION_OUTCOMES = [
  'success',
  'failure',
  'partial',
  'unverified',
] as const;
export type BenchmarkAttestationOutcome = (typeof BENCHMARK_ATTESTATION_OUTCOMES)[number];

export interface BenchmarkRequestCostRecord {
  /** Exact attempt id, matching one entry in `attemptIds`. */
  attemptId: string;
  provider: string;
  model: string;
  modelVersion: string;
  promptTokens: number | null;
  completionTokens: number | null;
  actualCostUsd: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  retries?: number;
  fallbackUsed?: boolean;
  modelChangedInSession?: boolean;
  timestamp: string;
}

export interface BenchmarkVerifierAttestation {
  schemaVersion: typeof BENCHMARK_ATTESTATION_SCHEMA_VERSION;
  attestationId: string;
  benchmark: {
    name: BenchmarkAttestationName;
    /** Official release / dataset version (e.g. `terminal-bench-core==0.1.1`). */
    release: string;
    sourceCommit?: string | null;
  };
  officialTaskId: string;
  candidate: {
    provider: string;
    model: string;
    modelVersion: string;
    candidateId: string;
  };
  trajectoryId: string;
  /** Exact request attempt ids in this trajectory (sorted, unique). */
  attemptIds: string[];
  result: {
    /** Commit SHA / patch that the official verifier scored. */
    commitSha?: string | null;
    /** SHA-256 of the model-produced patch/diff, when commitSha is absent. */
    patchSha256?: string | null;
  };
  officialVerifier: {
    id: string;
    version: string;
    /** The exact property the official verifier tests. */
    verifiedProperty: string;
  };
  officialResult: {
    outcome: BenchmarkAttestationOutcome;
    score?: number | null;
  };
  timing: {
    agentStartedAt: string | null;
    agentCompletedAt: string | null;
    verifierStartedAt: string | null;
    verifierCompletedAt: string | null;
  };
  cost: {
    requestRecords: BenchmarkRequestCostRecord[];
    totalCostUsd: number | null;
    promptTokens: number | null;
    completionTokens: number | null;
  };
  retries: number;
  fallbackUsed: boolean;
  modelChangedInSession: boolean;
  /** Identity of the trusted benchmark controller that signed this attestation. */
  signedBy: string;
  executedAt: string;
  signature: string;
}

export type UnsignedBenchmarkVerifierAttestation = Omit<
  BenchmarkVerifierAttestation,
  'signature'
>;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIsoOrNull(v: unknown): boolean {
  return v === null || (typeof v === 'string' && !Number.isNaN(Date.parse(v)));
}

function isSha256(v: unknown): boolean {
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
}

function isSha1(v: unknown): boolean {
  return typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
}

/** The payload that is signed: the attestation without its signature. */
export function benchmarkAttestationSigningPayload(
  attestation: BenchmarkVerifierAttestation | UnsignedBenchmarkVerifierAttestation
): string {
  const { signature: _signature, ...rest } = attestation as BenchmarkVerifierAttestation;
  return canonicalJson(rest);
}

/** Sign an attestation with the benchmark controller secret (HMAC-SHA256). */
export function signBenchmarkAttestation(
  attestation: UnsignedBenchmarkVerifierAttestation,
  secret: string
): BenchmarkVerifierAttestation {
  if (!secret || typeof secret !== 'string') {
    throw new Error('A benchmark attestation secret is required');
  }
  const signature = createHmac('sha256', secret)
    .update(benchmarkAttestationSigningPayload(attestation))
    .digest('hex');
  return { ...attestation, signature };
}

/** Constant-time signature check. */
export function verifyBenchmarkAttestationSignature(
  attestation: BenchmarkVerifierAttestation,
  secret: string
): boolean {
  if (!attestation || typeof attestation !== 'object' || typeof attestation.signature !== 'string') {
    return false;
  }
  if (!secret || typeof secret !== 'string') return false;
  const expected = createHmac('sha256', secret)
    .update(benchmarkAttestationSigningPayload(attestation))
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(attestation.signature, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** SHA-256 digest of the whole signed attestation (canonical JSON). */
export function benchmarkAttestationDigest(
  attestation: BenchmarkVerifierAttestation
): string {
  return createHash('sha256').update(canonicalJson(attestation)).digest('hex');
}

function collectForbiddenContentFields(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => collectForbiddenContentFields(v, `${path}[${i}]`));
  }
  if (!value || typeof value !== 'object') return [];
  const out: string[] = [];
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${key}` : key;
    if ((RAW_CONTENT_FIELDS as readonly string[]).includes(key)) {
      out.push(here);
    } else if (val && typeof val === 'object') {
      out.push(...collectForbiddenContentFields(val, here));
    }
  }
  return out;
}

/**
 * Compute the cost summary for a set of request records.
 *
 * A missing value on any record makes the aggregate `null` (unavailable), never
 * zero.
 */
export function summarizeBenchmarkCost(requestRecords: BenchmarkRequestCostRecord[]): {
  totalCostUsd: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
} {
  const sum = (pick: (r: BenchmarkRequestCostRecord) => number | null | undefined) => {
    if (requestRecords.length === 0) return null;
    let total = 0;
    for (const r of requestRecords) {
      const v = pick(r);
      if (typeof v !== 'number' || !Number.isFinite(v)) return null;
      total += v;
    }
    return total;
  };
  return {
    totalCostUsd: sum((r) => r.actualCostUsd),
    promptTokens: sum((r) => r.promptTokens),
    completionTokens: sum((r) => r.completionTokens),
  };
}

export interface ValidateBenchmarkAttestationOptions {
  secret: string;
  expectedBenchmark?: BenchmarkAttestationName;
  expectedTaskId?: string;
  expectedCandidateId?: string;
  expectedTrajectoryId?: string;
  expectedAttemptIds?: string[];
}

/**
 * Validate an official benchmark attestation.
 *
 * Enforces completeness, internal consistency, the absence of raw prompt /
 * completion content, the HMAC signature, and the requested bindings.
 */
export function validateBenchmarkAttestation(
  attestation: unknown,
  opts: ValidateBenchmarkAttestationOptions
): string[] {
  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation)) {
    return ['<not an object>'];
  }
  const a = attestation as Record<string, unknown>;
  const errors: string[] = [];

  if (a.schemaVersion !== BENCHMARK_ATTESTATION_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(a.attestationId)) errors.push('attestationId');
  if (!isNonEmptyString(a.trajectoryId)) errors.push('trajectoryId');
  if (!isNonEmptyString(a.officialTaskId)) errors.push('officialTaskId');
  if (!isNonEmptyString(a.signedBy)) errors.push('signedBy');
  if (!isIsoOrNull(a.executedAt) || a.executedAt === null) errors.push('executedAt');

  const benchmark = a.benchmark as Record<string, unknown> | undefined;
  if (!benchmark || typeof benchmark !== 'object') {
    errors.push('benchmark');
  } else {
    if (
      typeof benchmark.name !== 'string' ||
      !(BENCHMARK_ATTESTATION_NAMES as readonly string[]).includes(benchmark.name)
    ) {
      errors.push('benchmark.name');
    }
    if (!isNonEmptyString(benchmark.release)) errors.push('benchmark.release');
  }

  const candidate = a.candidate as Record<string, unknown> | undefined;
  if (!candidate || typeof candidate !== 'object') {
    errors.push('candidate');
  } else {
    if (!isNonEmptyString(candidate.provider)) errors.push('candidate.provider');
    if (!isNonEmptyString(candidate.model)) errors.push('candidate.model');
    if (!isNonEmptyString(candidate.modelVersion)) errors.push('candidate.modelVersion');
    if (!isNonEmptyString(candidate.candidateId)) errors.push('candidate.candidateId');
    else if (
      candidate.provider &&
      candidate.model &&
      candidate.modelVersion &&
      candidate.candidateId !== `${candidate.provider}/${candidate.model}@${candidate.modelVersion}`
    ) {
      errors.push('candidate.candidateId (does not match provider/model@modelVersion)');
    }
  }

  const attemptIds = a.attemptIds;
  if (
    !Array.isArray(attemptIds) ||
    attemptIds.length === 0 ||
    !attemptIds.every((x) => isNonEmptyString(x))
  ) {
    errors.push('attemptIds (must be a non-empty array of attempt ids)');
  }

  const result = a.result as Record<string, unknown> | undefined;
  if (!result || typeof result !== 'object') {
    errors.push('result');
  } else {
    const hasCommit = result.commitSha != null;
    const hasPatch = result.patchSha256 != null;
    if (!hasCommit && !hasPatch) {
      errors.push('result (must bind a commitSha or a patchSha256)');
    }
    if (hasCommit && !isSha1(result.commitSha)) {
      errors.push('result.commitSha (must be a 40-char lowercase hex SHA)');
    }
    if (hasPatch && !isSha256(result.patchSha256)) {
      errors.push('result.patchSha256 (must be a 64-char lowercase hex SHA-256)');
    }
  }

  const verifier = a.officialVerifier as Record<string, unknown> | undefined;
  if (!verifier || typeof verifier !== 'object') {
    errors.push('officialVerifier');
  } else {
    if (!isNonEmptyString(verifier.id)) errors.push('officialVerifier.id');
    if (!isNonEmptyString(verifier.version)) errors.push('officialVerifier.version');
    if (!isNonEmptyString(verifier.verifiedProperty)) {
      errors.push('officialVerifier.verifiedProperty');
    }
  }

  const officialResult = a.officialResult as Record<string, unknown> | undefined;
  if (!officialResult || typeof officialResult !== 'object') {
    errors.push('officialResult');
  } else if (
    typeof officialResult.outcome !== 'string' ||
    !(BENCHMARK_ATTESTATION_OUTCOMES as readonly string[]).includes(officialResult.outcome)
  ) {
    errors.push('officialResult.outcome');
  }

  const timing = a.timing as Record<string, unknown> | undefined;
  if (!timing || typeof timing !== 'object') {
    errors.push('timing');
  } else {
    for (const k of [
      'agentStartedAt',
      'agentCompletedAt',
      'verifierStartedAt',
      'verifierCompletedAt',
    ]) {
      if (!isIsoOrNull(timing[k])) errors.push(`timing.${k}`);
    }
    if (
      typeof timing.agentStartedAt === 'string' &&
      typeof timing.agentCompletedAt === 'string' &&
      Date.parse(timing.agentCompletedAt) < Date.parse(timing.agentStartedAt)
    ) {
      errors.push('timing.agentCompletedAt (must not precede agentStartedAt)');
    }
  }

  const cost = a.cost as Record<string, unknown> | undefined;
  if (!cost || typeof cost !== 'object') {
    errors.push('cost');
  } else {
    const recs = cost.requestRecords;
    if (!Array.isArray(recs) || recs.length === 0) {
      errors.push('cost.requestRecords (must be non-empty)');
    } else {
      const recordAttemptIds: string[] = [];
      recs.forEach((raw, i) => {
        const r = raw as Record<string, unknown>;
        if (!r || typeof r !== 'object') {
          errors.push(`cost.requestRecords[${i}]`);
          return;
        }
        if (!isNonEmptyString(r.attemptId)) errors.push(`cost.requestRecords[${i}].attemptId`);
        else recordAttemptIds.push(r.attemptId);
        if (!isNonEmptyString(r.provider)) errors.push(`cost.requestRecords[${i}].provider`);
        if (!isNonEmptyString(r.model)) errors.push(`cost.requestRecords[${i}].model`);
        if (!isNonEmptyString(r.modelVersion)) errors.push(`cost.requestRecords[${i}].modelVersion`);
        for (const k of ['promptTokens', 'completionTokens', 'actualCostUsd']) {
          const v = r[k];
          if (v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
            errors.push(`cost.requestRecords[${i}].${k}`);
          }
        }
        if (!isIsoOrNull(r.timestamp)) errors.push(`cost.requestRecords[${i}].timestamp`);
      });
      // attemptIds must be exactly the request records' attempt ids
      if (Array.isArray(attemptIds)) {
        const sortedReceipt = [...(attemptIds as string[])].sort();
        const sortedRecords = [...new Set(recordAttemptIds)].sort();
        if (JSON.stringify(sortedReceipt) !== JSON.stringify(sortedRecords)) {
          errors.push('attemptIds (must equal the request record attempt ids)');
        }
      }
      // cost aggregate must be consistent with the request records
      const expectedCost = summarizeBenchmarkCost(recs as BenchmarkRequestCostRecord[]);
      if (cost.totalCostUsd !== expectedCost.totalCostUsd) {
        errors.push('cost.totalCostUsd (must equal the sum of the request records, or null)');
      }
      if (cost.promptTokens !== expectedCost.promptTokens) {
        errors.push('cost.promptTokens (must equal the sum of the request records, or null)');
      }
      if (cost.completionTokens !== expectedCost.completionTokens) {
        errors.push('cost.completionTokens (must equal the sum of the request records, or null)');
      }
    }
  }

  if (typeof a.retries !== 'number' || !Number.isInteger(a.retries) || a.retries < 0) {
    errors.push('retries');
  }
  if (typeof a.fallbackUsed !== 'boolean') errors.push('fallbackUsed');
  if (typeof a.modelChangedInSession !== 'boolean') errors.push('modelChangedInSession');

  const forbidden = collectForbiddenContentFields(attestation);
  if (forbidden.length > 0) {
    errors.push(
      `raw content fields are not stored: ${forbidden.join(', ')}`
    );
  }

  // bindings
  if (opts.expectedBenchmark && benchmark?.name !== opts.expectedBenchmark) {
    errors.push('benchmark.name (does not match the expected benchmark)');
  }
  if (opts.expectedTaskId && a.officialTaskId !== opts.expectedTaskId) {
    errors.push('officialTaskId (does not match the task)');
  }
  if (opts.expectedCandidateId && candidate?.candidateId !== opts.expectedCandidateId) {
    errors.push('candidate.candidateId (does not match the candidate)');
  }
  if (opts.expectedTrajectoryId && a.trajectoryId !== opts.expectedTrajectoryId) {
    errors.push('trajectoryId (does not match the trajectory)');
  }
  if (opts.expectedAttemptIds !== undefined) {
    const expected = [...opts.expectedAttemptIds].sort();
    const actual = Array.isArray(attemptIds) ? [...(attemptIds as string[])].sort() : [];
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      errors.push('attemptIds (do not match the expected attempts)');
    }
  }

  if (!verifyBenchmarkAttestationSignature(attestation as BenchmarkVerifierAttestation, opts.secret)) {
    errors.push('signature (does not verify: attestation was forged or modified)');
  }
  return errors;
}

export interface BenchmarkAttestationCandidateSummary {
  candidateId: string;
  trajectories: number;
  uniqueTasks: number;
  verifiedSuccesses: number;
  verifiedFailures: number;
  unverified: number;
  verifiedSuccessRate: number | null;
  totalCostUsd: number | null;
  costPerVerifiedSuccessUsd: number | null;
  retries: number;
  fallbacks: number;
  modelSwitches: number;
  meanAgentTimeMs: number | null;
}

export interface BenchmarkAttestationSummary {
  accepted: number;
  rejected: { attestationId: string; reasons: string[] }[];
  byCandidate: BenchmarkAttestationCandidateSummary[];
}

/** Normal quantile approximation, used only for sample-size planning. */
function normalQuantile(p: number): number {
  const a = [2.50662823884, -18.61500062529, 41.39119773534, -25.44106049637];
  const b = [-8.4735109309, 23.08336743743, -21.06224101826, 3.13082909833];
  const c = [
    0.3374754822726147, 0.9761690190917186, 0.1607979714918209, 0.0276438810333863,
    0.0038405729373609, 0.0003951896511919, 0.0000321767881768, 0.0000002888167364,
    0.0000003960315187,
  ];
  const x = p - 0.5;
  if (Math.abs(x) < 0.42) {
    const r = x * x;
    return (
      (x * (((a[3] * r + a[2]) * r + a[1]) * r + a[0])) /
      ((((b[3] * r + b[2]) * r + b[1]) * r + b[0]) * r + 1)
    );
  }
  let r = p;
  if (x > 0) r = 1 - p;
  r = Math.log(-Math.log(r));
  let val = c[0];
  for (let i = 1; i < c.length; i++) val += c[i] * Math.pow(r, i);
  return x > 0 ? val : -val;
}

/**
 * Approximate number of shared tasks needed for a non-inferiority check.
 *
 * Given an expected baseline success rate and a non-inferiority margin (the
 * largest acceptable drop in success rate), returns the shared-task count for
 * the given two-sided alpha and power using a two-proportion normal
 * approximation. It is a planning aid (not a guarantee for the paired
 * bootstrap), and the report must state that the minimum shared task count is a
 * floor, not a power claim.
 */
export function requiredSharedTasksForNonInferiority(input: {
  baselineRate: number;
  margin: number;
  alpha?: number;
  power?: number;
}): number | null {
  const { baselineRate, margin } = input;
  const alpha = input.alpha ?? 0.05;
  const power = input.power ?? 0.8;
  if (
    !Number.isFinite(baselineRate) ||
    !Number.isFinite(margin) ||
    baselineRate <= 0 ||
    baselineRate >= 1 ||
    margin <= 0 ||
    baselineRate - margin < 0 ||
    alpha <= 0 ||
    alpha >= 1 ||
    power < 0.5 ||
    power >= 1
  ) {
    return null;
  }
  const zAlpha = normalQuantile(1 - alpha / 2);
  const zPower = normalQuantile(power);
  const p1 = baselineRate;
  const p2 = baselineRate - margin;
  const pBar = (p1 + p2) / 2;
  const numerator = Math.pow(
    zAlpha * Math.sqrt(2 * pBar * (1 - pBar)) +
      zPower * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2)),
    2
  );
  return Math.ceil(numerator / Math.pow(margin, 2));
}

/**
 * Validate and aggregate benchmark attestations into one success per
 * candidate-task trajectory (never per request). Trajectories with
 * contradictory outcomes are rejected.
 */
export function summarizeBenchmarkAttestations(
  attestations: BenchmarkVerifierAttestation[],
  opts: ValidateBenchmarkAttestationOptions
): BenchmarkAttestationSummary {
  const rejected: { attestationId: string; reasons: string[] }[] = [];
  const valid: BenchmarkVerifierAttestation[] = [];
  for (const a of attestations) {
    const errors = validateBenchmarkAttestation(a, opts);
    if (errors.length > 0) rejected.push({ attestationId: String(a?.attestationId ?? '<unknown>'), reasons: errors });
    else valid.push(a);
  }

  // Group by trajectory id; a trajectory counts once.
  const byTrajectory = new Map<string, BenchmarkVerifierAttestation[]>();
  for (const a of valid) {
    const arr = byTrajectory.get(a.trajectoryId) ?? [];
    arr.push(a);
    byTrajectory.set(a.trajectoryId, arr);
  }

  const trajectories: { candidateId: string; taskId: string; outcome: BenchmarkAttestationOutcome; costUsd: number | null; retries: number; fallbacks: number; switches: number; agentTimeMs: number | null }[] = [];
  for (const [trajectoryId, group] of byTrajectory) {
    const outcomes = new Set(group.map((g) => g.officialResult.outcome));
    if (outcomes.size > 1) {
      rejected.push({ attestationId: trajectoryId, reasons: ['contradictory official outcomes within one trajectory'] });
      continue;
    }
    const candidateIds = new Set(group.map((g) => g.candidate.candidateId));
    if (candidateIds.size > 1) {
      rejected.push({ attestationId: trajectoryId, reasons: ['trajectory mixes different candidates'] });
      continue;
    }
    const first = group[0];
    // Dedup request records by attemptId; cost is summed once per attempt.
    const records = new Map<string, BenchmarkRequestCostRecord>();
    for (const g of group) {
      for (const r of g.cost.requestRecords) {
        if (!records.has(r.attemptId)) records.set(r.attemptId, r);
      }
    }
    const costSummary = summarizeBenchmarkCost([...records.values()]);
    const agentTimes = group
      .map((g) =>
        g.timing.agentStartedAt && g.timing.agentCompletedAt
          ? Date.parse(g.timing.agentCompletedAt) - Date.parse(g.timing.agentStartedAt)
          : null
      )
      .filter((v): v is number => v !== null && v >= 0);
    trajectories.push({
      candidateId: first.candidate.candidateId,
      taskId: first.officialTaskId,
      outcome: first.officialResult.outcome,
      costUsd: costSummary.totalCostUsd,
      retries: group.reduce((max, g) => Math.max(max, g.retries), 0),
      fallbacks: group.filter((g) => g.fallbackUsed).length,
      switches: group.filter((g) => g.modelChangedInSession).length,
      agentTimeMs: agentTimes.length > 0 ? Math.max(...agentTimes) : null,
    });
  }

  const candidateIds = [...new Set(trajectories.map((t) => t.candidateId))].sort();
  const byCandidate: BenchmarkAttestationCandidateSummary[] = candidateIds.map((cid) => {
    const trajs = trajectories.filter((t) => t.candidateId === cid);
    const successes = trajs.filter((t) => t.outcome === 'success').length;
    const failures = trajs.filter((t) => t.outcome === 'failure' || t.outcome === 'partial').length;
    const unverified = trajs.filter((t) => t.outcome === 'unverified').length;
    const costKnown = trajs.every((t) => t.costUsd !== null);
    const totalCost = costKnown && trajs.length > 0
      ? trajs.reduce((sum, t) => sum + (t.costUsd ?? 0), 0)
      : null;
    const agentTimes = trajs.map((t) => t.agentTimeMs).filter((v): v is number => v !== null);
    const denom = successes + failures;
    return {
      candidateId: cid,
      trajectories: trajs.length,
      uniqueTasks: new Set(trajs.map((t) => t.taskId)).size,
      verifiedSuccesses: successes,
      verifiedFailures: failures,
      unverified,
      verifiedSuccessRate: denom > 0 ? successes / denom : null,
      totalCostUsd: totalCost,
      costPerVerifiedSuccessUsd:
        successes > 0 && totalCost != null ? totalCost / successes : null,
      retries: trajs.reduce((sum, t) => sum + t.retries, 0),
      fallbacks: trajs.reduce((sum, t) => sum + t.fallbacks, 0),
      modelSwitches: trajs.reduce((sum, t) => sum + t.switches, 0),
      meanAgentTimeMs:
        agentTimes.length > 0 ? agentTimes.reduce((a, b) => a + b, 0) / agentTimes.length : null,
    };
  });

  return { accepted: valid.length, rejected, byCandidate };
}
