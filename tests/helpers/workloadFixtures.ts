/**
 * Shared fixtures for the verified coding-workload pilot tests.
 *
 * Every verified outcome in the tests goes through a real signed verifier
 * receipt, exactly as production does.
 */

import {
  CODING_WORKLOAD_CONTRACT,
  evaluateWorkloadContract,
  type TaskOutcomeContract,
  type WorkloadVerification,
} from '../../src/evaluation/workloadContract';
import {
  VERIFIER_RECEIPT_SCHEMA_VERSION,
  signVerifierReceipt,
  verifierReceiptDigest,
  type UnsignedVerifierReceipt,
  type VerifierCommandKind,
  type VerifierReceipt,
} from '../../src/evaluation/verifierReceipt';
import { verificationFromReceipt } from '../../src/evaluation/codingVerifier';
import {
  WORKLOAD_EVIDENCE_SCHEMA_VERSION,
  type WorkloadEvidenceRecord,
} from '../../src/learning/workloadLedger';
import type { TaskSignature } from '../../src/learning/taskSignature';

export const TEST_SECRET = 'test-verifier-receipt-secret';
export const TEST_TS = '2026-12-29T12:00:00.000Z';
export const TEST_BASE_SHA = 'a'.repeat(40);
export const TEST_RESULT_SHA = 'b'.repeat(40);

export const ALL_PASS: Record<VerifierCommandKind, number> = {
  build: 0,
  test: 0,
  acceptance: 0,
  regression: 0,
};

export interface ReceiptOptions {
  taskId: string;
  provider?: string;
  model?: string;
  modelVersion?: string;
  exitCodes?: Partial<Record<VerifierCommandKind, number>>;
  artifacts?: { path: string; sha256: string }[];
  secret?: string;
  receiptId?: string;
  executedAt?: string;
  baseSha?: string;
  resultSha?: string;
  verifierId?: string;
  verifierVersion?: string;
}

export function makeReceipt(opts: ReceiptOptions): VerifierReceipt {
  const provider = opts.provider ?? 'acme';
  const model = opts.model ?? 'coder';
  const modelVersion = opts.modelVersion ?? '1';
  const codes = { ...ALL_PASS, ...(opts.exitCodes ?? {}) };
  const kinds: VerifierCommandKind[] = ['build', 'test', 'acceptance', 'regression'];
  const unsigned: UnsignedVerifierReceipt = {
    schemaVersion: VERIFIER_RECEIPT_SCHEMA_VERSION,
    receiptId: opts.receiptId ?? `receipt-${opts.taskId}`,
    taskId: opts.taskId,
    candidateId: `${provider}/${model}@${modelVersion}`,
    provider,
    model,
    modelVersion,
    repository: {
      baseSha: opts.baseSha ?? TEST_BASE_SHA,
      resultSha: opts.resultSha ?? TEST_RESULT_SHA,
    },
    verifier: {
      id: opts.verifierId ?? CODING_WORKLOAD_CONTRACT.verifier.id,
      version: opts.verifierVersion ?? CODING_WORKLOAD_CONTRACT.verifier.version,
    },
    commands: kinds.map((kind) => ({
      kind,
      argv: ['node', '-e', `process.exit(${codes[kind]})`],
      command: `node -e "process.exit(${codes[kind]})"`,
      exitCode: codes[kind],
      durationMs: 10,
    })),
    environment: { node: 'v22.0.0', platform: 'darwin', arch: 'arm64' },
    artifacts: opts.artifacts ?? [],
    executedAt: opts.executedAt ?? TEST_TS,
  };
  return signVerifierReceipt(unsigned, opts.secret ?? TEST_SECRET);
}

export function makeVerification(
  receipt: VerifierReceipt,
  contract: TaskOutcomeContract = CODING_WORKLOAD_CONTRACT,
  secret: string = TEST_SECRET
): WorkloadVerification {
  return verificationFromReceipt(contract, receipt, {
    receiptSecret: secret,
    taskId: receipt.taskId,
    candidateId: receipt.candidateId,
  });
}

export interface EvidenceOptions {
  recordId: string;
  taskId: string;
  provider?: string;
  model?: string;
  modelVersion?: string;
  exitCodes?: Partial<Record<VerifierCommandKind, number>>;
  costUsd?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  cacheMisses?: number | null;
  coldCacheRebuilds?: number | null;
  retries?: number;
  latencyMs?: number;
  timeToSuccessMs?: number | null;
  modelChangedInSession?: boolean;
  fallbackUsed?: boolean;
  sessionId?: string;
  timestamp?: string;
  contract?: TaskOutcomeContract;
  secret?: string;
  receiptId?: string;
}

export function makeEvidenceRecord(opts: EvidenceOptions): WorkloadEvidenceRecord {
  const contract = opts.contract ?? CODING_WORKLOAD_CONTRACT;
  const provider = opts.provider ?? 'acme';
  const model = opts.model ?? 'coder';
  const modelVersion = opts.modelVersion ?? '1';
  const receipt = makeReceipt({
    taskId: opts.taskId,
    provider,
    model,
    modelVersion,
    exitCodes: opts.exitCodes,
    secret: opts.secret,
    receiptId: opts.receiptId ?? `receipt-${opts.recordId}`,
    verifierId: contract.verifier.id,
    verifierVersion: contract.verifier.version,
  });
  const verification = makeVerification(receipt, contract, opts.secret);
  return {
    schemaVersion: WORKLOAD_EVIDENCE_SCHEMA_VERSION,
    recordId: opts.recordId,
    taskId: opts.taskId,
    profile: contract.profile,
    contractId: contract.contractId,
    provider,
    model,
    modelVersion,
    modelVersionSource: 'exact_version',
    transport: 'success',
    responseUsability: 'usable',
    taskOutcome: verification.outcome,
    verification,
    cost: {
      actualCostUsd: opts.costUsd === undefined ? 0.01 : opts.costUsd,
      promptTokens: 10,
      completionTokens: 5,
      cacheReadTokens: opts.cacheReadTokens ?? null,
      cacheWriteTokens: opts.cacheWriteTokens ?? null,
      cacheMisses: opts.cacheMisses ?? null,
      coldCacheRebuilds: opts.coldCacheRebuilds ?? null,
    },
    retries: opts.retries ?? 0,
    latencyMs: opts.latencyMs ?? 100,
    timeToSuccessMs: opts.timeToSuccessMs === undefined ? 100 : opts.timeToSuccessMs,
    ...(opts.modelChangedInSession !== undefined
      ? { modelChangedInSession: opts.modelChangedInSession }
      : {}),
    ...(opts.fallbackUsed !== undefined ? { fallbackUsed: opts.fallbackUsed } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    receipt,
    timestamp: opts.timestamp ?? TEST_TS,
  };
}

export function makeSignature(family: 0 | 1, i: number): TaskSignature {
  return {
    schemaVersion: 'task-signature-v1',
    featureSchemaVersion: 'task-signature-v1',
    intent: family === 0 ? 'code' : 'tool_use',
    language: 'en',
    taskNiche: { [family === 0 ? 'coding' : 'structured_tool']: 1 },
    complexity: family === 0 ? 0.3 : 0.7,
    reasoningDepth: 0.5,
    riskClass: family === 0 ? 'low' : 'high',
    contextSizeTokens: family === 0 ? 800 : 4000,
    modality: 'text',
    outputContract: family === 0 ? 'code' : 'tool_call_or_text',
    toolsRequired: family === 0 ? ['build', 'test'] : ['db.query'],
    executionMode: family === 0 ? 'non_stream' : 'stream',
    taskFingerprint: String(family).repeat(63) + String(i % 10),
    promptChars: 200,
  };
}

export function makeUnverifiedRecord(
  recordId: string,
  taskId: string,
  provider = 'acme',
  model = 'coder',
  modelVersion = '1'
): WorkloadEvidenceRecord {
  const verification = evaluateWorkloadContract(CODING_WORKLOAD_CONTRACT, [], {
    timestamp: TEST_TS,
  });
  return {
    schemaVersion: WORKLOAD_EVIDENCE_SCHEMA_VERSION,
    recordId,
    taskId,
    profile: 'coding',
    contractId: CODING_WORKLOAD_CONTRACT.contractId,
    provider,
    model,
    modelVersion,
    modelVersionSource: 'exact_version',
    transport: 'success',
    responseUsability: 'usable',
    taskOutcome: 'unverified',
    verification,
    cost: { actualCostUsd: 0.01, promptTokens: 10, completionTokens: 5 },
    retries: 0,
    latencyMs: 100,
    timeToSuccessMs: null,
    timestamp: TEST_TS,
  };
}

/** Digest of a signed receipt, exported for tests that assert binding. */
export { verifierReceiptDigest };
