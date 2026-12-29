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
}

export interface WorkloadEvidenceRecord {
  schemaVersion: typeof WORKLOAD_EVIDENCE_SCHEMA_VERSION;
  recordId: string;
  taskId: string;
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
  /** Time until the first successful completion, when it succeeded. */
  timeToSuccessMs?: number | null;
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
  opts: { allowRawContent?: boolean; contract?: TaskOutcomeContract } = {}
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

  const cost = r.cost as WorkloadEvidenceCost | undefined;
  if (cost != null) {
    if (cost.actualCostUsd != null && (typeof cost.actualCostUsd !== 'number' || cost.actualCostUsd < 0)) {
      errors.push('cost.actualCostUsd');
    }
    if (cost.promptTokens != null && (typeof cost.promptTokens !== 'number' || cost.promptTokens < 0)) {
      errors.push('cost.promptTokens');
    }
    if (
      cost.completionTokens != null &&
      (typeof cost.completionTokens !== 'number' || cost.completionTokens < 0)
    ) {
      errors.push('cost.completionTokens');
    }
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
  }

  return errors;
}

/**
 * Re-derive the task outcome from a record's own criteria, using the contract.
 * Throws when the record is not valid against the contract.
 */
export function replayWorkloadRecord(
  record: WorkloadEvidenceRecord,
  contract: TaskOutcomeContract
): WorkloadVerification {
  const errors = validateWorkloadVerification(contract, record.verification);
  if (errors.length > 0) {
    throw new Error(`Cannot replay record ${record.recordId}: ${errors.join('; ')}`);
  }
  return evaluateWorkloadContract(contract, record.verification.criteria, {
    timestamp: record.verification.timestamp,
    evidence: record.verification.evidence,
    llmJudgeUsed: record.verification.llmJudgeUsed,
  });
}

export interface WorkloadLedgerAudit {
  ok: boolean;
  checked: number;
  issues: string[];
}

/**
 * Replay every record against the contract it names and report any record
 * whose recorded outcome does not match what its criteria actually prove.
 */
export function auditWorkloadLedger(
  records: WorkloadEvidenceRecord[],
  contracts: Map<string, TaskOutcomeContract>
): WorkloadLedgerAudit {
  const issues: string[] = [];
  for (const record of records) {
    const contract = contracts.get(record.contractId);
    if (!contract) {
      issues.push(`${record.recordId}: no contract registered for ${record.contractId}`);
      continue;
    }
    const errors = validateWorkloadVerification(contract, record.verification);
    for (const e of errors) issues.push(`${record.recordId}: ${e}`);
    if (errors.length === 0) {
      const replayed = evaluateWorkloadContract(contract, record.verification.criteria, {
        timestamp: record.verification.timestamp,
        evidence: record.verification.evidence,
        llmJudgeUsed: record.verification.llmJudgeUsed,
      });
      if (replayed.outcome !== record.taskOutcome) {
        issues.push(
          `${record.recordId}: recorded outcome '${record.taskOutcome}' but criteria prove '${replayed.outcome}'`
        );
      }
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
  /** Injectable clock for deterministic tests. */
  now?: () => string;
}

/**
 * Append-only evidence ledger with customer-controlled export and deletion.
 */
export class WorkloadEvidenceLedger {
  private readonly filePath?: string;
  private readonly allowRawContent: boolean;
  private readonly now: () => string;
  private records: WorkloadEvidenceRecord[] = [];

  constructor(opts: WorkloadEvidenceLedgerOptions = {}) {
    this.filePath = opts.filePath;
    this.allowRawContent = opts.allowRawContent === true;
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
  append(record: WorkloadEvidenceRecord, contract?: TaskOutcomeContract): boolean {
    const errors = validateWorkloadEvidenceRecord(record, {
      allowRawContent: this.allowRawContent,
      contract,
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
