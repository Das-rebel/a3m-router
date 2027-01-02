#!/usr/bin/env node
/**
 * A3M Router CLI.
 *
 * This file is the real source for the package.json "bin" entries and
 * `npm start` (compiled to dist/cli.js by `npm run build`).
 *
 * Commands:
 *   a3m serve [--port N] [--host H]   Start the OpenAI-compatible proxy server
 *   a3m --help                        Show this help
 *   a3m --version                     Show version
 *
 * The serve command honors A3M_PORT / A3M_HOST (with PORT as a legacy port
 * fallback); --port / --host flags take precedence over the environment.
 * All startup logic lives in src/server/bootstrap.ts — this file only parses
 * argv and delegates.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { startServer } from './server/bootstrap';
import {
  createMemoryStore,
  loadMemoryConfig,
} from './learning/durableMemory';
import {
  MODEL_VERSION_SOURCES,
  summarizeVersionProvenance,
  type VersionProvenanceCounts,
} from './identity/modelVersionProvenance';
import {
  CODING_WORKLOAD_CONTRACT,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
} from './evaluation/workloadContract';
import {
  runCodingVerifier,
  verificationFromReceipt,
} from './evaluation/codingVerifier';
import {
  createVerifierPolicyManifest,
  lockVerifierPolicyManifest,
  validateVerifierPolicyManifest,
} from './evaluation/verifierPolicy';
import { classifyExistingModelVersion } from './identity/modelVersionProvenance';
import {
  buildWorkloadReport,
  formatWorkloadReportMarkdown,
} from './benchmark/workloadReport';
import {
  summarizeBenchmarkAttestations,
  type BenchmarkVerifierAttestation,
} from './evaluation/benchmarkAttestation';
import {
  WORKLOAD_EVIDENCE_SCHEMA_VERSION,
  WorkloadEvidenceLedger,
  auditWorkloadLedger,
  validateWorkloadEvidenceRecord,
  type WorkloadEvidenceRecord,
} from './learning/workloadLedger';
import {
  runWorkloadPolicyTournament,
  type WorkloadTournamentOptions,
  type WorkloadTournamentResult,
} from './benchmark/workloadPolicyTournament';

interface ServeFlags {
  port?: number;
  host?: string;
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function printHelp(): void {
  console.log(`
  A3M Router — adaptive multi-model LLM routing gateway (v${readVersion()})

  Usage:
    a3m-router serve [--port N] [--host H]   Start the OpenAI-compatible proxy server
    a3m-router memory inspect [--versions] [--dir PATH] [--json]
                                              Inspect the durable memory store
    a3m-router --help                        Show this help
    a3m-router --version                     Show version

  Serve options:
    --port N      Listen port (default: A3M_PORT, then PORT, then 8787)
    --host H      Bind host (default: A3M_HOST, then 127.0.0.1)

  Memory inspect options:
    --versions     Show how much evidence is backed by exact, configured,
                    mutable-alias or unknown model versions
    --dir PATH     Memory directory (default: A3M_MEMORY_DIR, then ~/.a3m-router/memory)
    --json          Machine-readable output

  Benchmark attestation commands:
    a3m-router benchmark report --file PATH [--json]
                                              Validate and aggregate official benchmark
                                              verifier attestations (one JSON per line).
                                              Signing secret: A3M_BENCHMARK_ATTESTATION_SECRET

  Workload evidence commands:
    a3m-router workload policy lock --file PATH [--json]
                                              Lock a verifier policy manifest (adds
                                              locked=true, lockedAt and its digest)
    a3m-router workload policy validate --file PATH [--json]
                                              Validate a locked verifier policy
    a3m-router workload verify --policy PATH --task-id ID --provider P --model M
                                 --model-version V --repo DIR --base-sha SHA
                                 [--trajectory-id ID] [--attempt-id ID ...]
                                 [--result-sha SHA] [--out-dir DIR] [--json]
                                              Run the trusted coding verifier under the
                                              locked policy for one trajectory and record
                                              a signed receipt + evidence record
    a3m-router workload audit --file PATH [--json]
                                              Validate and replay workload evidence
    a3m-router workload report --file PATH [--preregistration FILE] [--json]
                                              AI coding model audit report (who completed
                                              what, cost per passing task, cost drivers,
                                              cheaper-model trade-off, recommendation)
                                              Preregistration supplies the incumbent and
                                              the primary challenger
    a3m-router workload import --file PATH --dir PATH [--json]
                                              Validate and import workload evidence
                                              into <dir>/workload-evidence.jsonl
    a3m-router workload policy-tournament --file PATH [--json]
                                              Replay workload evidence through the
                                              decision-policy tournament (challenger
                                              policies vs legacy/cheapest/random
                                              controls on a locked holdout)

  The verifier receipt secret is read from A3M_VERIFIER_RECEIPT_SECRET only (it
  is never accepted as a command-line argument). Without it, records with a
  verified outcome are rejected.
  The approved verification commands come from the locked policy, not the CLI.

  Environment:
    A3M_PORT               Listen port (canonical; PORT is honored as a fallback)
    A3M_HOST               Bind host (default 127.0.0.1)
    A3M_API_KEY            Required when binding to a non-loopback host
    A3M_DEV_MODE           Set to 1 to allow unauthenticated non-loopback binds (dev only)
`);
}

/** Parse --port / --host in both "--flag value" and "--flag=value" forms. */
function parseServeFlags(args: string[]): ServeFlags {
  const flags: ServeFlags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let value: string | undefined;
    let name: string | undefined;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        name = arg.slice(2, eq);
        value = arg.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        name = arg.slice(2);
        value = args[++i];
      } else {
        name = arg.slice(2);
      }
    }
    if (name === 'port') {
      const port = parseInt(value || '', 10);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        console.error(`a3m-router: --port must be an integer between 1 and 65535, got "${value}"`);
        process.exit(1);
      }
      flags.port = port;
    } else if (name === 'host') {
      if (!value) {
        console.error('a3m-router: --host requires a value (e.g. --host 127.0.0.1)');
        process.exit(1);
      }
      flags.host = value;
    } else if (name) {
      console.error(`a3m-router: unknown flag --${name} (run with --help)`);
      process.exit(1);
    }
  }
  return flags;
}

/**
 * `a3m-router memory inspect [--versions] [--dir PATH] [--json]`
 *
 * Read-only diagnostic over the durable memory store. Reports raw counts only;
 * version coverage is reported as a fraction of the records actually present.
 */
function runMemoryInspect(args: string[]): void {
  let dir: string | undefined;
  let json = false;
  let versions = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--versions') versions = true;
    else if (a === '--dir') dir = args[++i];
    else if (a.startsWith('--dir=')) dir = a.slice('--dir='.length);
    else {
      console.error(`a3m-router: unknown flag ${a} for memory inspect`);
      process.exit(1);
    }
  }
  const env: NodeJS.ProcessEnv = dir ? { ...process.env, A3M_MEMORY_DIR: dir } : process.env;
  const config = loadMemoryConfig(env);
  const store = createMemoryStore({ dir: config.dir, prefer: config.prefer });
  try {
    const attempts = store.listAttempts();
    const counts: VersionProvenanceCounts = summarizeVersionProvenance(attempts);
    const payload = {
      schemaVersion: 'memory-inspect-v1',
      dir: config.dir,
      backend: store.kind,
      requestCount: store.countRequests(),
      attemptCount: attempts.length,
      versions: versions ? counts : undefined,
    };
    if (json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(`A3M memory inspect`);
    console.log(`  dir:      ${config.dir}`);
    console.log(`  backend:  ${store.kind}`);
    console.log(`  requests: ${payload.requestCount}`);
    console.log(`  attempts: ${payload.attemptCount}`);
    if (versions) {
      const pct = (n: number) =>
        counts.total > 0 ? `${((n / counts.total) * 100).toFixed(1)}%` : 'n/a';
      console.log(`  model version provenance (${counts.total} attempt record(s)):`);
      for (const source of MODEL_VERSION_SOURCES) {
        console.log(`    ${source.padEnd(20)} ${String(counts[source]).padStart(6)}  (${pct(counts[source])})`);
      }
      console.log(
        `    concrete-version fraction: ${(counts.concreteVersionFraction * 100).toFixed(1)}%`
      );
      console.log(
        `    (concrete = exact_version + configured_version; unknown and mutable alias are NOT counted)`
      );
    }
  } finally {
    store.close();
  }
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i >= 0 && args[i + 1]) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

function workloadContracts() {
  return new Map([
    [CODING_WORKLOAD_CONTRACT.contractId, CODING_WORKLOAD_CONTRACT],
    [STRUCTURED_TOOL_WORKLOAD_CONTRACT.contractId, STRUCTURED_TOOL_WORKLOAD_CONTRACT],
  ]);
}

/**
 * Read a JSONL workload evidence file. Invalid lines are reported, never
 * silently skipped.
 */
function readWorkloadEvidenceFile(file: string): {
  records: WorkloadEvidenceRecord[];
  lineErrors: string[];
} {
  if (!fs.existsSync(file)) {
    throw new Error(`evidence file not found: ${file}`);
  }
  const records: WorkloadEvidenceRecord[] = [];
  const lineErrors: string[] = [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      records.push(JSON.parse(line) as WorkloadEvidenceRecord);
    } catch (err: unknown) {
      lineErrors.push(
        `line ${i + 1}: invalid JSON (${err instanceof Error ? err.message : String(err)})`
      );
    }
  });
  return { records, lineErrors };
}

/**
 * Receipt secret for authenticating verifier receipts.
 *
 * Read from the environment ONLY. A secret must never be passed as a command
 * line argument (it would be visible in the process list and could leak to
 * child processes).
 */
function receiptSecretFrom(): string | undefined {
  const fromEnv = process.env.A3M_VERIFIER_RECEIPT_SECRET;
  return fromEnv && fromEnv.trim() ? fromEnv : undefined;
}

function runWorkloadAudit(args: string[]): number {
  const file = flagValue(args, '--file');
  if (!file) {
    console.error('a3m-router: workload audit requires --file PATH');
    return 1;
  }
  const json = args.includes('--json');
  const receiptSecret = receiptSecretFrom();
  const contracts = workloadContracts();
  const { records, lineErrors } = readWorkloadEvidenceFile(file);

  const recordErrors: string[] = [];
  for (const record of records) {
    const contract = contracts.get(String(record?.contractId));
    const errors = validateWorkloadEvidenceRecord(record, { contract, receiptSecret });
    for (const e of errors) recordErrors.push(`${record?.recordId ?? '<unknown>'}: ${e}`);
  }

  const audit = auditWorkloadLedger(records, contracts, { receiptSecret });
  const provenance: VersionProvenanceCounts = summarizeVersionProvenance(
    records.map((r) => ({
      model: r.model,
      modelVersion: r.modelVersion,
      modelVersionSource: r.modelVersionSource,
    }))
  );
  const outcomes: Record<string, number> = { success: 0, partial: 0, failure: 0, unverified: 0 };
  for (const r of records) outcomes[r.taskOutcome] = (outcomes[r.taskOutcome] ?? 0) + 1;

  const issues = [...lineErrors, ...recordErrors, ...audit.issues];
  const ok = issues.length === 0;

  if (json) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: 'workload-audit-v1',
          file,
          ok,
          records: records.length,
          outcomes,
          versionProvenance: provenance,
          issues,
        },
        null,
        2
      )
    );
  } else {
    console.log('A3M workload evidence audit');
    console.log(`  file:    ${file}`);
    console.log(`  records: ${records.length}`);
    console.log(
      `  outcomes: success=${outcomes.success} partial=${outcomes.partial} failure=${outcomes.failure} unverified=${outcomes.unverified}`
    );
    console.log(
      `  model version provenance: exact=${provenance.exact_version} configured=${provenance.configured_version} mutable_alias=${provenance.mutable_alias} unknown=${provenance.unknown_version} (concrete ${(provenance.concreteVersionFraction * 100).toFixed(1)}%)`
    );
    console.log(`  verdict: ${ok ? 'ok' : 'FAILED'}`);
    for (const issue of issues) console.log(`    - ${issue}`);
  }
  return ok ? 0 : 1;
}

function runWorkloadImport(args: string[]): number {
  const file = flagValue(args, '--file');
  const dir = flagValue(args, '--dir');
  if (!file || !dir) {
    console.error('a3m-router: workload import requires --file PATH and --dir PATH');
    return 1;
  }
  const json = args.includes('--json');
  const receiptSecret = receiptSecretFrom();
  const contracts = workloadContracts();
  const { records, lineErrors } = readWorkloadEvidenceFile(file);
  const target = path.join(dir, 'workload-evidence.jsonl');
  const ledger = new WorkloadEvidenceLedger({ filePath: target, receiptSecret });

  let imported = 0;
  const rejected: string[] = [...lineErrors];
  for (const record of records) {
    const contract = contracts.get(String(record?.contractId));
    if (ledger.append(record, contract)) imported++;
    else rejected.push(`${record?.recordId ?? '<unknown>'}: rejected by validation`);
  }

  if (json) {
    console.log(
      JSON.stringify({ schemaVersion: 'workload-import-v1', file, target, imported, rejected }, null, 2)
    );
  } else {
    console.log('A3M workload evidence import');
    console.log(`  file:   ${file}`);
    console.log(`  target: ${target}`);
    console.log(`  imported: ${imported}`);
    console.log(`  rejected: ${rejected.length}`);
    for (const r of rejected) console.log(`    - ${r}`);
  }
  return rejected.length === 0 ? 0 : 1;
}

/**
 * `a3m-router workload policy lock|validate`
 *
 * Locks a verifier policy manifest before evaluation: the digest is computed
 * over the locked payload and the manifest is written back. A receipt can only
 * be verified against the exact locked policy.
 */
function runWorkloadPolicy(args: string[]): number {
  const sub = args[0];
  const rest = args.slice(1);
  const file = flagValue(rest, '--file');
  const json = rest.includes('--json');

  if (!file) {
    console.error(`a3m-router: workload policy ${sub ?? ''} requires --file PATH`.trim());
    return 1;
  }
  if (!fs.existsSync(file)) {
    console.error(`a3m-router: policy file not found: ${file}`);
    return 1;
  }

  if (sub === 'validate') {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const errors = validateVerifierPolicyManifest(parsed);
    const ok = errors.length === 0;
    if (json) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: 'workload-policy-v1',
            file,
            ok,
            locked: parsed?.locked === true,
            digest: parsed?.digest ?? null,
            errors,
          },
          null,
          2
        )
      );
    } else {
      console.log('A3M verifier policy');
      console.log(`  file:   ${file}`);
      console.log(`  locked: ${parsed?.locked === true}`);
      console.log(`  digest: ${parsed?.digest ?? 'none'}`);
      console.log(`  verdict: ${ok ? 'ok' : 'FAILED'}`);
      for (const e of errors) console.log(`    - ${e}`);
    }
    return ok ? 0 : 1;
  }

  if (sub === 'lock') {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const lockedAt = flagValue(rest, '--locked-at') ?? new Date().toISOString();

    // The trust profile is REQUIRED and must be explicit (ADR-014). There is
    // no default: running customer or third-party code with the operator's
    // own authority has to be a deliberate choice, not an omission.
    const trustFlag = flagValue(rest, '--trust-profile');
    if (trustFlag && trustFlag !== 'trusted_local' && trustFlag !== 'sandboxed') {
      console.error(
        `a3m-router: --trust-profile must be 'trusted_local' or 'sandboxed', got '${trustFlag}'`
      );
      return 1;
    }
    const declaredProfile = parsed.isolation?.profile;
    if (trustFlag && declaredProfile && trustFlag !== declaredProfile) {
      console.error(
        `a3m-router: --trust-profile '${trustFlag}' contradicts the manifest's isolation.profile '${declaredProfile}'`
      );
      return 1;
    }
    const profile = trustFlag ?? declaredProfile;
    if (!profile) {
      console.error(
        'a3m-router: refusing to lock a verifier policy without an explicit trust profile. ' +
          "Pass --trust-profile trusted_local (the operator's own repository) or --trust-profile sandboxed (untrusted code)."
      );
      return 1;
    }

    const input = {
      ...parsed,
      schemaVersion: parsed.schemaVersion ?? 'verifier-policy-v1',
      locked: false,
      lockedAt: null,
      digest: parsed.digest ?? '',
      isolation: { ...(parsed.isolation ?? {}), profile },
    };
    const created = createVerifierPolicyManifest(input);
    const locked = lockVerifierPolicyManifest(created, lockedAt);
    const errors = validateVerifierPolicyManifest(locked);
    if (errors.length > 0) {
      console.error(`a3m-router: cannot lock policy: ${errors.join('; ')}`);
      return 1;
    }
    fs.writeFileSync(file, JSON.stringify(locked, null, 2), 'utf8');
    if (json) {
      console.log(JSON.stringify({ schemaVersion: 'workload-policy-v1', file, locked: true, digest: locked.digest }, null, 2));
    } else {
      console.log('A3M verifier policy locked');
      console.log(`  file:   ${file}`);
      console.log(`  digest: ${locked.digest}`);
      console.log(`  locked at: ${locked.lockedAt}`);
    }
    return 0;
  }

  console.error('a3m-router: workload policy expects lock or validate');
  return 1;
}

/**
 * `a3m-router workload verify` — run the trusted coding verifier for one
 * task/candidate trajectory under a locked verifier policy, and record a signed
 * receipt plus a workload evidence record.
 *
 * The approved commands come from the locked policy, never from the command
 * line. The commands run in an isolated temporary worktree of the result commit
 * with a restricted environment that excludes the HMAC secret and provider API
 * keys.
 */
function runWorkloadVerify(args: string[]): number {
  const policyFile = flagValue(args, '--policy');
  const taskId = flagValue(args, '--task-id');
  const trajectoryId = flagValue(args, '--trajectory-id');
  const provider = flagValue(args, '--provider');
  const model = flagValue(args, '--model');
  const modelVersion = flagValue(args, '--model-version');
  const repo = flagValue(args, '--repo');
  const baseSha = flagValue(args, '--base-sha');
  const resultSha = flagValue(args, '--result-sha');
  const receiptSecret = receiptSecretFrom();
  const json = args.includes('--json');

  const missing: string[] = [];
  if (!policyFile) missing.push('--policy');
  if (!taskId) missing.push('--task-id');
  if (!provider) missing.push('--provider');
  if (!model) missing.push('--model');
  if (!modelVersion) missing.push('--model-version');
  if (!repo) missing.push('--repo');
  if (!baseSha) missing.push('--base-sha');
  if (!receiptSecret) missing.push('A3M_VERIFIER_RECEIPT_SECRET (environment)');
  if (missing.length > 0) {
    console.error(`a3m-router: workload verify missing required option(s): ${missing.join(', ')}`);
    return 1;
  }
  if (!fs.existsSync(repo!)) {
    console.error(`a3m-router: repository directory not found: ${repo}`);
    return 1;
  }
  if (!fs.existsSync(policyFile!)) {
    console.error(`a3m-router: policy file not found: ${policyFile}`);
    return 1;
  }

  const policy = JSON.parse(fs.readFileSync(policyFile!, 'utf8'));
  const policyErrors = validateVerifierPolicyManifest(policy);
  if (policyErrors.length > 0) {
    console.error(`a3m-router: invalid verifier policy: ${policyErrors.join('; ')}`);
    return 1;
  }

  const outDir =
    flagValue(args, '--out-dir') ?? path.join(homeDir(), '.a3m-router', 'pilot');
  const receiptId = flagValue(args, '--receipt-id') ?? `receipt-${randomUUID()}`;

  // Attempt ids: repeated --attempt-id, else one derived from the receipt id.
  const attemptIds: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--attempt-id' && args[i + 1]) attemptIds.push(args[i + 1]);
  }
  if (attemptIds.length === 0) attemptIds.push(`verify:${receiptId}`);
  const uniqueAttemptIds = [...new Set(attemptIds)].sort();

  const effectiveTrajectoryId =
    trajectoryId ?? `trajectory:${taskId}:${provider}/${model}@${modelVersion}`;

  const verifierStartedAt = new Date().toISOString();
  const receipt = runCodingVerifier({
    taskId: taskId!,
    trajectoryId: effectiveTrajectoryId,
    attemptIds: uniqueAttemptIds,
    provider: provider!,
    model: model!,
    modelVersion: modelVersion!,
    repositoryDir: repo!,
    baseSha: baseSha!,
    ...(resultSha ? { resultSha } : {}),
    receiptId,
    receiptSecret: receiptSecret!,
    policy,
    ...(flagValue(args, '--command-timeout-ms')
      ? { commandTimeoutMs: Number(flagValue(args, '--command-timeout-ms')) }
      : {}),
  });
  const verifierCompletedAt = new Date().toISOString();

  const candidateId = `${receipt.provider}/${receipt.model}@${receipt.modelVersion}`;
  const verification = verificationFromReceipt(CODING_WORKLOAD_CONTRACT, receipt, {
    receiptSecret: receiptSecret!,
    taskId: receipt.taskId,
    candidateId,
    trajectoryId: receipt.trajectoryId,
    attemptIds: uniqueAttemptIds,
  });

  const commandDurationMs = receipt.commands.reduce((sum, c) => sum + (c.durationMs ?? 0), 0);
  const agentStartedAt = flagValue(args, '--agent-started-at');
  const agentCompletedAt = flagValue(args, '--agent-completed-at');

  const receiptsDir = path.join(outDir, 'receipts');
  fs.mkdirSync(receiptsDir, { recursive: true });
  const safeReceiptId = receipt.receiptId.replace(/[^A-Za-z0-9_.-]/g, '_');
  const receiptPath = path.join(receiptsDir, `${safeReceiptId}.json`);
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');

  const evidencePath = path.join(outDir, 'workload-evidence.jsonl');
  const ledger = new WorkloadEvidenceLedger({ filePath: evidencePath, receiptSecret: receiptSecret });

  // One request-level evidence record per attempt id. Cost is unknown for a
  // CLI verification: the field stays absent rather than being filled with zero.
  for (const attemptId of uniqueAttemptIds) {
    const record: WorkloadEvidenceRecord = {
      schemaVersion: WORKLOAD_EVIDENCE_SCHEMA_VERSION,
      recordId: attemptId,
      taskId: receipt.taskId,
      trajectoryId: receipt.trajectoryId,
      profile: 'coding',
      contractId: CODING_WORKLOAD_CONTRACT.contractId,
      provider: receipt.provider,
      model: receipt.model,
      modelVersion: receipt.modelVersion,
      modelVersionSource: classifyExistingModelVersion(receipt.model, receipt.modelVersion),
      transport: 'success',
      responseUsability: 'usable',
      taskOutcome: verification.outcome,
      verification,
      cost: {},
      retries: 0,
      latencyMs: commandDurationMs,
      ...(agentStartedAt ? { agentStartedAt } : {}),
      ...(agentCompletedAt ? { agentCompletedAt } : {}),
      verifierStartedAt,
      verifierCompletedAt,
      // Request-level time is not agent completion time, and the verifier does
      // not claim one: it stays null unless agent timestamps are supplied.
      timeToSuccessMs: null,
      receipt,
      timestamp: receipt.executedAt,
    };

    const errors = validateWorkloadEvidenceRecord(record, {
      contract: CODING_WORKLOAD_CONTRACT,
      receiptSecret: receiptSecret!,
    });
    if (errors.length > 0) {
      console.error(`a3m-router: invalid workload evidence: ${errors.join('; ')}`);
      return 1;
    }
    if (!ledger.append(record, CODING_WORKLOAD_CONTRACT)) {
      console.error('a3m-router: failed to append the evidence record to the pilot ledger');
      return 1;
    }
  }

  const summary = {
    schemaVersion: 'workload-verify-v1',
    taskId: receipt.taskId,
    trajectoryId: receipt.trajectoryId,
    attemptIds: uniqueAttemptIds,
    candidateId,
    repository: receipt.repository,
    verifier: receipt.verifier,
    policyDigest: receipt.policyDigest,
    commands: receipt.commands.map((c) => ({
      kind: c.kind,
      command: c.command,
      exitCode: c.exitCode,
      durationMs: c.durationMs ?? null,
    })),
    artifacts: receipt.artifacts,
    taskOutcome: verification.outcome,
    costUsd: null,
    agentStartedAt: agentStartedAt ?? null,
    agentCompletedAt: agentCompletedAt ?? null,
    verifierStartedAt,
    verifierCompletedAt,
    receiptId: receipt.receiptId,
    receiptPath,
    evidencePath,
    executedAt: receipt.executedAt,
  };

  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log('A3M workload verification');
    console.log(`  task:        ${summary.taskId}`);
    console.log(`  trajectory:  ${summary.trajectoryId}`);
    console.log(`  attempts:    ${summary.attemptIds.join(', ')}`);
    console.log(`  candidate:   ${summary.candidateId}`);
    console.log(`  repository:  ${receipt.repository.baseSha} -> ${receipt.repository.resultSha}`);
    console.log(`  verifier:    ${receipt.verifier.id}@${receipt.verifier.version}`);
    console.log(`  policy:      ${receipt.policyDigest}`);
    console.log(`  artifacts:   ${receipt.artifacts.length}`);
    for (const c of summary.commands) {
      console.log(`    ${c.kind.padEnd(10)} exit=${c.exitCode}  ${c.command}`);
    }
    console.log(`  outcome:     ${summary.taskOutcome}`);
    console.log(`  cost:        unavailable (not measured by the verifier)`);
    console.log(`  receipt:     ${receiptPath}`);
    console.log(`  evidence:    ${evidencePath}`);
  }
  return 0;
}

function homeDir(): string {
  return os.homedir();
}

/**
 * `a3m-router workload policy-tournament` — replay workload evidence
 * through the decision-policy tournament.
 *
 * Reads a workload evidence ledger, validates each record against its
 * verifier contract, then runs the workload policy tournament adapter
 * (ADR-013 step 6, ADR-015): challenger policies are compared against
 * fixed controls on a locked holdout.
 *
 * Options: --file PATH (required), --json, --holdout-fraction N,
 * --split-mode grouped|chronological_grouped, --seed N,
 * --bootstrap-samples N.
 * Exit code is 1 when any record fails validation; unverified or partial
 * trajectories are excluded from the tournament by design.
 */
function runWorkloadPolicyTournamentCommand(args: string[]): number {
  const file = flagValue(args, '--file');
  if (!file) {
    console.error('a3m-router: workload policy-tournament requires --file PATH');
    return 1;
  }
  const json = args.includes('--json');
  const receiptSecret = receiptSecretFrom();
  if (!receiptSecret) {
    console.error(
      'a3m-router: A3M_VERIFIER_RECEIPT_SECRET must be set in the environment to authenticate verifier receipts'
    );
    return 1;
  }
  const { records, lineErrors } = readWorkloadEvidenceFile(file);
  const contracts = workloadContracts();
  const recordErrors: string[] = [];
  const valid: WorkloadEvidenceRecord[] = [];
  for (const record of records) {
    const contract = contracts.get(String(record?.contractId));
    const errors = validateWorkloadEvidenceRecord(record, { contract, receiptSecret });
    if (errors.length > 0) {
      for (const e of errors) recordErrors.push(`${record?.recordId ?? '<unknown>'}: ${e}`);
    } else {
      valid.push(record);
    }
  }

  const options: WorkloadTournamentOptions = { receiptSecret };
  const holdoutFractionRaw = flagValue(args, '--holdout-fraction');
  if (holdoutFractionRaw !== undefined) {
    const value = Number(holdoutFractionRaw);
    if (!Number.isFinite(value) || value <= 0 || value >= 1) {
      console.error('a3m-router: --holdout-fraction must be a number strictly between 0 and 1');
      return 1;
    }
    options.holdoutFraction = value;
  }
  const splitModeRaw = flagValue(args, '--split-mode');
  if (splitModeRaw !== undefined) {
    if (splitModeRaw !== 'grouped' && splitModeRaw !== 'chronological_grouped') {
      console.error('a3m-router: --split-mode must be "grouped" or "chronological_grouped"');
      return 1;
    }
    options.splitMode = splitModeRaw;
  }
  const seedRaw = flagValue(args, '--seed');
  if (seedRaw !== undefined) {
    if (!/^\d+$/.test(seedRaw)) {
      console.error('a3m-router: --seed must be an integer');
      return 1;
    }
    options.splitSeed = parseInt(seedRaw, 10);
  }
  const bootstrapRaw = flagValue(args, '--bootstrap-samples');
  if (bootstrapRaw !== undefined) {
    if (!/^\d+$/.test(bootstrapRaw) || parseInt(bootstrapRaw, 10) < 1) {
      console.error('a3m-router: --bootstrap-samples must be a positive integer');
      return 1;
    }
    options.bootstrapSamples = parseInt(bootstrapRaw, 10);
  }

  let result: WorkloadTournamentResult;
  try {
    result = runWorkloadPolicyTournament(valid, options);
  } catch (err: unknown) {
    console.error(`a3m-router: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const issues = [...lineErrors, ...recordErrors];
  const ok = issues.length === 0;
  if (json) {
    console.log(JSON.stringify({
      schemaVersion: 'workload-policy-tournament-v1',
      file,
      ok,
      issues,
      result,
    }, null, 2));
  } else {
    console.log('A3M workload policy tournament');
    console.log(`  file: ${file}`);
    console.log(`  ok: ${ok}`);
    if (ok) console.log('  result: no issues');
    for (const issue of issues) console.log(`  issue: ${issue}`);
    console.log(`  tasks: ${result.trainingTaskIds.length + result.holdoutTaskIds.length}`);
    console.log(`  trajectories: ${result.trajectoryCount}`);
  }
  return ok ? 0 : 1;
}

/**
 * `a3m-router workload report` — the AI coding model audit report.
 *
 * Reads workload evidence, authenticates it, and emits a reproducible report
 * that answers: which model completed each task, which passed the acceptance
 * and regression checks, cost per passing task, the cost drivers, the
 * cheaper-model trade-off, and whether the evidence supports recommending a
 * different model.
 *
 * The incumbent and primary challenger come from --preregistration FILE. Exit
 * code is 1 when the audit fails or any record/trajectory was excluded.
 */
function runWorkloadReport(args: string[]): number {
  const file = flagValue(args, '--file');
  if (!file) {
    console.error('a3m-router: workload report requires --file PATH');
    return 1;
  }
  const json = args.includes('--json');
  const receiptSecret = receiptSecretFrom();
  const { records, lineErrors } = readWorkloadEvidenceFile(file);

  let preregistration = null;
  const preregFile = flagValue(args, '--preregistration');
  if (preregFile) {
    if (!fs.existsSync(preregFile)) {
      console.error(`a3m-router: preregistration file not found: ${preregFile}`);
      return 1;
    }
    preregistration = JSON.parse(fs.readFileSync(preregFile, 'utf8'));
  }

  const report = buildWorkloadReport({
    evidence: records,
    receiptSecret,
    file,
    preregistration,
  });

  if (lineErrors.length > 0) {
    report.audit.issues = [...lineErrors, ...report.audit.issues];
    report.audit.ok = false;
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatWorkloadReportMarkdown(report));
  }
  return report.audit.ok &&
    report.excludedRecords.length === 0 &&
    report.excludedTrajectories.length === 0
    ? 0
    : 1;
}

/**
 * `a3m-router benchmark report --file PATH [--json]`
 *
 * Validates and aggregates official benchmark verifier attestations (one JSON
 * object per line) into per-candidate results. The signing secret is read from
 * A3M_BENCHMARK_ATTESTATION_SECRET (never a CLI argument). One official
 * outcome is counted per candidate-task trajectory, not per request.
 *
 * Exit code is 1 when any attestation is rejected.
 */
function runBenchmarkReport(args: string[]): number {
  const file = flagValue(args, '--file');
  if (!file) {
    console.error('a3m-router: benchmark report requires --file PATH');
    return 1;
  }
  const json = args.includes('--json');
  const secret = process.env.A3M_BENCHMARK_ATTESTATION_SECRET;
  if (!secret || !secret.trim()) {
    console.error(
      'a3m-router: A3M_BENCHMARK_ATTESTATION_SECRET must be set in the environment to authenticate benchmark attestations'
    );
    return 1;
  }
  if (!fs.existsSync(file)) {
    console.error(`a3m-router: attestation file not found: ${file}`);
    return 1;
  }
  const attestations: BenchmarkVerifierAttestation[] = [];
  const lineErrors: string[] = [];
  fs.readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      if (!line.trim()) return;
      try {
        attestations.push(JSON.parse(line) as BenchmarkVerifierAttestation);
      } catch (err: unknown) {
        lineErrors.push(
          `line ${i + 1}: invalid JSON (${err instanceof Error ? err.message : String(err)})`
        );
      }
    });

  const summary = summarizeBenchmarkAttestations(attestations, { secret });
  const rejected = [
    ...lineErrors,
    ...summary.rejected.map((r) => `${r.attestationId}: ${r.reasons.join('; ')}`),
  ];
  const ok = rejected.length === 0 && summary.accepted === attestations.length;

  if (json) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: 'benchmark-report-v1',
          file,
          ok,
          accepted: summary.accepted,
          rejected,
          byCandidate: summary.byCandidate,
        },
        null,
        2
      )
    );
  } else {
    console.log('A3M benchmark verifier attestation report');
    console.log(`  file:     ${file}`);
    console.log(`  accepted: ${summary.accepted}`);
    console.log(`  rejected: ${rejected.length}`);
    for (const r of rejected) console.log(`    - ${r}`);
    console.log('');
    console.log(
      '| Candidate | Trajectories | Tasks | Success | Failure | Unverified | Success rate | Cost/pass USD | Mean agent ms |'
    );
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
    const f = (n: number | null) => (n == null ? 'unavailable' : n.toFixed(4));
    for (const c of summary.byCandidate) {
      console.log(
        `| ${c.candidateId} | ${c.trajectories} | ${c.uniqueTasks} | ${c.verifiedSuccesses} | ${c.verifiedFailures} | ${c.unverified} | ${f(c.verifiedSuccessRate)} | ${f(c.costPerVerifiedSuccessUsd)} | ${c.meanAgentTimeMs == null ? 'unavailable' : c.meanAgentTimeMs.toFixed(0)} |`
      );
    }
  }
  return ok ? 0 : 1;
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === 'benchmark') {
    try {
      if (args[1] === 'report') {
        const code = runBenchmarkReport(args.slice(2));
        if (code !== 0) process.exit(code);
      } else {
        console.error('a3m-router: unknown benchmark subcommand (use report)');
        process.exit(1);
      }
    } catch (err: unknown) {
      console.error(`a3m-router: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    return;
  }

  if (command === 'workload') {
    try {
      const sub = args[1];
      let code: number;
      if (sub === 'audit') code = runWorkloadAudit(args.slice(2));
      else if (sub === 'import') code = runWorkloadImport(args.slice(2));
      else if (sub === 'verify') code = runWorkloadVerify(args.slice(2));
      else if (sub === 'report') code = runWorkloadReport(args.slice(2));
      else if (sub === 'policy') code = runWorkloadPolicy(args.slice(2));
      else if (sub === 'policy-tournament') code = runWorkloadPolicyTournamentCommand(args.slice(2));
      else {
        console.error('a3m-router: unknown workload subcommand (use audit, import, report, verify policy or policy-tournament)');
        code = 1;
      }
      if (code !== 0) process.exit(code);
    } catch (err: unknown) {
      console.error(`a3m-router: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    return;
  }

  if (command === 'memory') {
    if (args[1] === 'inspect') {
      try {
        runMemoryInspect(args.slice(2));
      } catch (err: unknown) {
        console.error(`a3m-router: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      return;
    }
    console.error('a3m-router: unknown memory subcommand');
    process.exit(1);
  }

  if (command === 'serve') {
    try {
      startServer(parseServeFlags(args.slice(1)));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`a3m-router: ${message}`);
      process.exit(1);
    }
    return;
  }

  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(readVersion());
    return;
  }

  if (command === '--help' || command === '-h' || command === 'help' || command === undefined) {
    printHelp();
    if (command === undefined) process.exit(1);
    return;
  }

  console.error(`a3m-router: unknown command "${command}"`);
  printHelp();
  process.exit(1);
}

main();
