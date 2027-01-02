/**
 * Workload evidence ledger (V4 PR 3).
 *
 * Stores one record per recorded candidate attempt in a customer-workload
 * evaluation. Records are auditable and replayable: each carries the contract
 * id, the verifier identity/version, the per-criterion results and the actual
 * cost/latency, so the outcome can be re-derived without any raw prompt or
 * completion.
 *
 * Privacy: raw prompts and completions are NOT stored. A record that carries a
 * raw-content field is rejected unless the caller explicitly opts in.
 *
 * Customer control: the ledger supports export (all / JSON) and deletion (by
 * task id / all).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  TaskOutcomeContract,
  WorkloadVerification,
} from '../evaluation/workloadContract';
import {
  evaluateWorkloadContract,
  validateWorkloadVerification,
} from '../evaluation/workloadContract';
import type { VerifierReceipt } from '../evaluation/verifierReceipt';
import {
  validateVerifierReceipt,
  verifierReceiptDigest,
} from '../evaluation/verifierReceipt';
import { validateVerificationAgainstReceipt } from '../evaluation/codingVerifier';
import type { ResponseUsability, TransportOutcome } from './eventLedger';
import type { ModelVersionSource } from '../identity/modelVersionProvenance';

export const WORKLOAD_EVIDENCE_SCHEMA_VERSION = 'workload-evidence-v1';

/**
 * Fields that would carry raw prompt / completion content. Any of these on a
 * record is rejected unless raw content was explicitly consented to.
 */
export const RAW_CONTENT_FIELDS = [
  'prompt',
  'promptText',
  'messages',
  'completion',
  'completionText',
  'response',
  'responseText',
  'rawResponse',
  'input',
  'output',
  'content',
  'text',
] as const;

export interface WorkloadEvidenceCost {
  actualCostUsd?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  /** Prompt-cache read tokens reported by the provider, when available. */
  cacheReadTokens?: number | null;
  /** Prompt-cache write tokens reported by the provider, when available. */
  cacheWriteTokens?: number | null;
  /** Cache misses counted for this attempt, when available. */
  cacheMisses?: number | null;
  /** Cold-cache rebuilds (full prompt re-sent after a model switch or eviction). */
  coldCacheRebuilds?: number | null;
}

export interface WorkloadEvidenceRecord {
  schemaVersion: typeof WORKLOAD_EVIDENCE_SCHEMA_VERSION;
  recordId: string;
  taskId: string;
  /**
   * One candidate's attempt to complete one logical task. A trajectory may
   * contain several provider requests, retries and tool attempts. Required for
   * any verified outcome.
   */
  trajectoryId?: string;
  /** Logical session / trajectory this attempt belongs to, when known. */
  sessionId?: string;
  profile: string;
  contractId: string;
  provider: string;
  model: string;
  modelVersion: string;
  modelVersionSource?: ModelVersionSource;
  transport: TransportOutcome;
  responseUsability: ResponseUsability;
  taskOutcome: 'success' | 'partial' | 'failure' | 'unverified';
  verification: WorkloadVerification;
  cost?: WorkloadEvidenceCost;
  retries: number;
  latencyMs: number;
  /** Agent start / completion timestamps (ISO), when known. */
  agentStartedAt?: string | null;
  agentCompletedAt?: string | null;
  /** Verifier start / completion timestamps (ISO), when known. */
  verifierStartedAt?: string | null;
  verifierCompletedAt?: string | null;
  /** Per-request time until completion, when known. Never the sum of test-command durations. */
  timeToSuccessMs?: number | null;
  /** True when the model changed inside the same session before this attempt. */
  modelChangedInSession?: boolean | null;
  /** True when this attempt was a fallback to a different model. */
  fallbackUsed?: boolean;
  /**
   * Signed verifier receipt this record's verification was derived from.
   * Required for any verified (non-`unverified`) outcome.
   */
  receipt?: VerifierReceipt;
  timestamp: string;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isIsoTimestamp(v: unknown): boolean {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v));
}

function collectRawContentFields(value: unknown, path = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => collectRawContentFields(item, `${path}[${i}]`));
  }
  const out: string[] = [];
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${key}` : key;
    if ((RAW_CONTENT_FIELDS as readonly string[]).includes(key)) {
      out.push(here);
    } else if (val && typeof val === 'object') {
      out.push(...collectRawContentFields(val, here));
    }
  }
  return out;
}

/**
 * Validate a workload evidence record.
 *
 * `allowRawContent` defaults to false: raw prompt/completion fields are
 * rejected so they can never be persisted by accident.
 */
export function validateWorkloadEvidenceRecord(
  record: unknown,
  opts: {
    allowRawContent?: boolean;
    contract?: TaskOutcomeContract;
    /** Secret used to verify verifier receipt signatures. */
    receiptSecret?: string;
  } = {}
): string[] {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return ['<not an object>'];
  const r = record as Record<string, unknown>;
  const errors: string[] = [];

  if (r.schemaVersion !== WORKLOAD_EVIDENCE_SCHEMA_VERSION) errors.push('schemaVersion');
  if (!isNonEmptyString(r.recordId)) errors.push('recordId');
  if (!isNonEmptyString(r.taskId)) errors.push('taskId');
  if (!isNonEmptyString(r.profile)) errors.push('profile');
  if (!isNonEmptyString(r.contractId)) errors.push('contractId');
  if (!isNonEmptyString(r.provider)) errors.push('provider');
  if (!isNonEmptyString(r.model)) errors.push('model');
  if (!isNonEmptyString(r.modelVersion)) errors.push('modelVersion');
  if (!isIsoTimestamp(r.timestamp)) errors.push('timestamp');

  if (typeof r.transport !== 'string') errors.push('transport');
  if (typeof r.responseUsability !== 'string') errors.push('responseUsability');
  if (typeof r.taskOutcome !== 'string') errors.push('taskOutcome');

  if (typeof r.retries !== 'number' || !Number.isInteger(r.retries) || r.retries < 0) {
    errors.push('retries');
  }
  if (typeof r.latencyMs !== 'number' || !Number.isFinite(r.latencyMs) || r.latencyMs < 0) {
    errors.push('latencyMs');
  }
  if (r.timeToSuccessMs != null) {
    if (
      typeof r.timeToSuccessMs !== 'number' ||
      !Number.isFinite(r.timeToSuccessMs) ||
      r.timeToSuccessMs < 0
    ) {
      errors.push('timeToSuccessMs');
    }
  }
  if (r.trajectoryId !== undefined && !isNonEmptyString(r.trajectoryId)) {
    errors.push('trajectoryId');
  }
  for (const field of [
    'agentStartedAt',
    'agentCompletedAt',
    'verifierStartedAt',
    'verifierCompletedAt',
  ] as const) {
    const v = r[field];
    if (v !== undefined && v !== null && !isIsoTimestamp(v)) errors.push(field);
  }
  if (
    isIsoTimestamp(r.agentStartedAt) &&
    isIsoTimestamp(r.agentCompletedAt) &&
    Date.parse(r.agentCompletedAt as string) < Date.parse(r.agentStartedAt as string)
  ) {
    errors.push('agentCompletedAt (must not precede agentStartedAt)');
  }
  if (
    isIsoTimestamp(r.verifierStartedAt) &&
    isIsoTimestamp(r.verifierCompletedAt) &&
    Date.parse(r.verifierCompletedAt as string) < Date.parse(r.verifierStartedAt as string)
  ) {
    errors.push('verifierCompletedAt (must not precede verifierStartedAt)');
  }

  const cost = r.cost as WorkloadEvidenceCost | undefined;
  if (cost != null) {
    const nonNegative = (name: string, v: unknown) => {
      if (v != null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
        errors.push(`cost.${name}`);
      }
    };
    nonNegative('actualCostUsd', cost.actualCostUsd);
    nonNegative('promptTokens', cost.promptTokens);
    nonNegative('completionTokens', cost.completionTokens);
    nonNegative('cacheReadTokens', cost.cacheReadTokens);
    nonNegative('cacheWriteTokens', cost.cacheWriteTokens);
    nonNegative('cacheMisses', cost.cacheMisses);
    nonNegative('coldCacheRebuilds', cost.coldCacheRebuilds);
  }
  if (r.sessionId !== undefined && !isNonEmptyString(r.sessionId)) {
    errors.push('sessionId');
  }
  if (
    r.modelChangedInSession !== undefined &&
    r.modelChangedInSession !== null &&
    typeof r.modelChangedInSession !== 'boolean'
  ) {
    errors.push('modelChangedInSession');
  }
  if (r.fallbackUsed !== undefined && typeof r.fallbackUsed !== 'boolean') {
    errors.push('fallbackUsed');
  }

  if (!opts.allowRawContent) {
    const raw = collectRawContentFields(record);
    if (raw.length > 0) {
      errors.push(`raw content fields are not stored by default: ${raw.join(', ')}`);
    }
  }

  const verification = r.verification as WorkloadVerification | undefined;
  if (!verification || typeof verification !== 'object') {
    errors.push('verification');
  } else {
    if (opts.contract) {
      const vErrors = validateWorkloadVerification(opts.contract, verification);
      for (const e of vErrors) errors.push(`verification.${e}`);
    } else {
      if (verification.contractId !== r.contractId) errors.push('verification.contractId (mismatch)');
      if (!isNonEmptyString(verification.verifierId)) errors.push('verification.verifierId');
      if (!isNonEmptyString(verification.verifierVersion)) errors.push('verification.verifierVersion');
      if (!isNonEmptyString(verification.verifiedProperty)) {
        errors.push('verification.verifiedProperty');
      }
      if (!isIsoTimestamp(verification.timestamp)) errors.push('verification.timestamp');
    }
    if (verification.outcome !== r.taskOutcome) {
      errors.push('taskOutcome (does not match verification outcome)');
    }

    // A verified (non-`unverified`) outcome must be backed by a signed receipt
    // from the trusted verifier runner. A caller-supplied boolean is not proof
    // that a verifier ran.
    const receipt = r.receipt as VerifierReceipt | undefined;
    const isVerifiedOutcome = r.taskOutcome !== 'unverified';
    if (!receipt) {
      if (isVerifiedOutcome) {
        errors.push('receipt (required for a verified outcome)');
      }
    } else if (!opts.receiptSecret) {
      errors.push('receipt (cannot be authenticated without a receipt secret)');
    } else {
      const expectedCandidateId = `${String(r.provider)}/${String(r.model)}@${String(r.modelVersion)}`;
      if (isVerifiedOutcome && !isNonEmptyString(r.trajectoryId)) {
        errors.push('trajectoryId (required for a verified outcome)');
      }
      const receiptErrors = validateVerifierReceipt(receipt, {
        secret: opts.receiptSecret,
        expectedTaskId: String(r.taskId),
        expectedCandidateId,
        ...(isNonEmptyString(r.trajectoryId)
          ? { expectedTrajectoryId: String(r.trajectoryId) }
          : {}),
        expectedAttemptId: String(r.recordId),
        ...(opts.contract
          ? {
              expectedVerifierId: opts.contract.verifier.id,
              expectedVerifierVersion: opts.contract.verifier.version,
            }
          : {}),
      });
      for (const e of receiptErrors) errors.push(`receipt.${e}`);
      if (receiptErrors.length === 0) {
        if (opts.contract) {
          const against = validateVerificationAgainstReceipt(
            opts.contract,
            verification,
            receipt,
            {
              receiptSecret: opts.receiptSecret,
              taskId: String(r.taskId),
              candidateId: expectedCandidateId,
              ...(isNonEmptyString(r.trajectoryId)
                ? { trajectoryId: String(r.trajectoryId) }
                : {}),
              attemptId: String(r.recordId),
            }
          );
          for (const e of against) errors.push(e);
        } else {
          if (verification.receiptId !== receipt.receiptId) {
            errors.push('verification.receiptId (does not match the receipt)');
          }
          if (verification.receiptDigest !== verifierReceiptDigest(receipt)) {
            errors.push('verification.receiptDigest (does not match the receipt)');
          }
        }
      }
    }
  }

  return errors;
}

/**
 * Re-derive the task outcome from a record's own criteria, using the contract,
 * and require the verifier receipt to be authentic and bound to the task.
 *
 * A replay establishes BOTH that the result follows from the recorded criteria
 * AND that the receipt that produced it was signed by the trusted verifier and
 * binds this task/candidate.
 *
 * Throws when the record is not valid, the receipt is missing/forged for a
 * verified outcome, the receipt secret is not supplied, or the recorded outcome
 * does not follow from the criteria.
 */
export function replayWorkloadRecord(
  record: WorkloadEvidenceRecord,
  contract: TaskOutcomeContract,
  opts: { receiptSecret?: string } = {}
): WorkloadVerification {
  const errors = validateWorkloadVerification(contract, record.verification);
  if (errors.length > 0) {
    throw new Error(`Cannot replay record ${record.recordId}: ${errors.join('; ')}`);
  }

  const isVerifiedOutcome = record.taskOutcome !== 'unverified';
  if (record.receipt || isVerifiedOutcome) {
    if (!record.receipt) {
      throw new Error(
        `Cannot replay record ${record.recordId}: receipt (required for a verified outcome)`
      );
    }
    if (!opts.receiptSecret) {
      throw new Error(
        `Cannot replay record ${record.recordId}: receipt (cannot be authenticated without a receipt secret)`
      );
    }
    const candidateId = `${record.provider}/${record.model}@${record.modelVersion}`;
    const receiptErrors = validateVerifierReceipt(record.receipt, {
      secret: opts.receiptSecret,
      expectedTaskId: record.taskId,
      expectedCandidateId: candidateId,
      ...(record.trajectoryId ? { expectedTrajectoryId: record.trajectoryId } : {}),
      expectedAttemptId: record.recordId,
      expectedVerifierId: contract.verifier.id,
      expectedVerifierVersion: contract.verifier.version,
    });
    if (receiptErrors.length > 0) {
      throw new Error(
        `Cannot replay record ${record.recordId}: receipt.${receiptErrors.join('; receipt.')}`
      );
    }
    const against = validateVerificationAgainstReceipt(
      contract,
      record.verification,
      record.receipt,
      {
        receiptSecret: opts.receiptSecret,
        taskId: record.taskId,
        candidateId,
        ...(record.trajectoryId ? { trajectoryId: record.trajectoryId } : {}),
        attemptId: record.recordId,
      }
    );
    if (against.length > 0) {
      throw new Error(`Cannot replay record ${record.recordId}: ${against.join('; ')}`);
    }
  }

  const replayed = evaluateWorkloadContract(contract, record.verification.criteria, {
    timestamp: record.verification.timestamp,
    evidence: record.verification.evidence,
    llmJudgeUsed: record.verification.llmJudgeUsed,
  });
  if (replayed.outcome !== record.taskOutcome) {
    throw new Error(
      `Cannot replay record ${record.recordId}: recorded outcome '${record.taskOutcome}' but criteria prove '${replayed.outcome}'`
    );
  }
  return replayed;
}

export interface WorkloadLedgerAudit {
  ok: boolean;
  checked: number;
  issues: string[];
}

/**
 * Replay every record against the contract it names and report any record that
 * fails validation, has a forged/missing/unbound receipt, or whose recorded
 * outcome does not match what its criteria actually prove.
 */
export function auditWorkloadLedger(
  records: WorkloadEvidenceRecord[],
  contracts: Map<string, TaskOutcomeContract>,
  opts: { receiptSecret?: string } = {}
): WorkloadLedgerAudit {
  const issues: string[] = [];
  for (const record of records) {
    const contract = contracts.get(record.contractId);
    if (!contract) {
      issues.push(`${record.recordId}: no contract registered for ${record.contractId}`);
      continue;
    }
    const errors = validateWorkloadEvidenceRecord(record, {
      contract,
      receiptSecret: opts.receiptSecret,
    });
    if (errors.length > 0) {
      for (const e of errors) issues.push(`${record.recordId}: ${e}`);
      continue;
    }
    try {
      replayWorkloadRecord(record, contract, { receiptSecret: opts.receiptSecret });
    } catch (err: unknown) {
      issues.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { ok: issues.length === 0, checked: records.length, issues };
}

export interface WorkloadEvidenceExport {
  schemaVersion: 'workload-evidence-export-v1';
  exportedAt: string;
  count: number;
  records: WorkloadEvidenceRecord[];
}

export interface WorkloadEvidenceLedgerOptions {
  /** Optional JSONL file path. When omitted the ledger is in memory only. */
  filePath?: string;
  /** Explicit consent for raw content fields. Defaults to false. */
  allowRawContent?: boolean;
  /** Secret used to authenticate verifier receipts on append. */
  receiptSecret?: string;
  /** Injectable clock for deterministic tests. */
  now?: () => string;
}

/**
 * Append-only evidence ledger with customer-controlled export and deletion.
 */
export class WorkloadEvidenceLedger {
  private readonly filePath?: string;
  private readonly allowRawContent: boolean;
  private readonly receiptSecret?: string;
  private readonly now: () => string;
  private records: WorkloadEvidenceRecord[] = [];

  constructor(opts: WorkloadEvidenceLedgerOptions = {}) {
    this.filePath = opts.filePath;
    this.allowRawContent = opts.allowRawContent === true;
    this.receiptSecret = opts.receiptSecret;
    this.now = opts.now ?? (() => new Date().toISOString());
    if (this.filePath && existsSync(this.filePath)) {
      this.reload();
    }
  }

  /** Re-read the JSONL file from disk. */
  reload(): void {
    if (!this.filePath || !existsSync(this.filePath)) {
      this.records = [];
      return;
    }
    const raw = readFileSync(this.filePath, 'utf8');
    this.records = raw
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as WorkloadEvidenceRecord);
  }

  /** Append a record after validation. Returns false when rejected. */
  append(
    record: WorkloadEvidenceRecord,
    contract?: TaskOutcomeContract,
    receiptSecret?: string
  ): boolean {
    const errors = validateWorkloadEvidenceRecord(record, {
      allowRawContent: this.allowRawContent,
      contract,
      receiptSecret: receiptSecret ?? this.receiptSecret,
    });
    if (errors.length > 0) return false;
    this.records.push(record);
    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(
        this.filePath,
        this.records.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf8'
      );
    }
    return true;
  }

  list(): WorkloadEvidenceRecord[] {
    return this.records.map((r) => ({ ...r }));
  }

  count(): number {
    return this.records.length;
  }

  /** Customer-controlled export: full JSON payload. */
  exportAll(): WorkloadEvidenceExport {
    return {
      schemaVersion: 'workload-evidence-export-v1',
      exportedAt: this.now(),
      count: this.records.length,
      records: this.list(),
    };
  }

  /** Customer-controlled export to a file. */
  exportTo(filePath: string): void {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(this.exportAll(), null, 2), 'utf8');
  }

  /** Customer-controlled deletion by task id. Returns the number removed. */
  deleteTask(taskId: string): number {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.taskId !== taskId);
    const removed = before - this.records.length;
    this.persist();
    return removed;
  }

  /** Customer-controlled deletion of everything. Returns the number removed. */
  deleteAll(): number {
    const removed = this.records.length;
    this.records = [];
    this.persist();
    return removed;
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(
      this.filePath,
      this.records.map((r) => JSON.stringify(r)).join('\n') + (this.records.length ? '\n' : ''),
      'utf8'
    );
  }
}
