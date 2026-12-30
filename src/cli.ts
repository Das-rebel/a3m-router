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
import { classifyExistingModelVersion } from './identity/modelVersionProvenance';
import {
  buildWorkloadReport,
  formatWorkloadReportMarkdown,
} from './benchmark/workloadReport';
import {
  WORKLOAD_EVIDENCE_SCHEMA_VERSION,
  WorkloadEvidenceLedger,
  auditWorkloadLedger,
  validateWorkloadEvidenceRecord,
  type WorkloadEvidenceRecord,
} from './learning/workloadLedger';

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

  Workload evidence commands:
    a3m-router workload verify --task-id ID --provider P --model M --model-version V
                                 --repo DIR --base-sha SHA
                                 --build CMD --test CMD --acceptance CMD --regression CMD
                                 [--result-sha SHA] [--artifact PATH ...]
                                 [--out-dir DIR] [--receipt-secret S] [--json]
                                              Run the trusted coding verifier for one task
                                              and record a signed receipt + evidence
    a3m-router workload audit --file PATH [--receipt-secret S] [--json]
                                              Validate and replay workload evidence
    a3m-router workload report --file PATH [--receipt-secret S] [--json]
                                              AI coding model audit report (who completed
                                              what, cost per passing task, cost drivers,
                                              cheaper-model trade-off, recommendation)
                                              Optional: --baseline <candidateId>
                                              --min-shared-tasks N --max-cost-ratio X
    a3m-router workload import --file PATH --dir PATH [--receipt-secret S] [--json]
                                              Validate and import workload evidence
                                              into <dir>/workload-evidence.jsonl

  The verifier receipt secret can also be set with A3M_VERIFIER_RECEIPT_SECRET.
  Without it, records with a verified outcome are rejected.
  Commands are argv arrays separated by whitespace, or a JSON array of strings.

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
 * Receipt secret for authenticating verifier receipts. A flag wins over the
 * environment. Without it, any record with a verified outcome is rejected
 * because its receipt cannot be authenticated.
 */
function receiptSecretFrom(args: string[]): string | undefined {
  const fromFlag = flagValue(args, '--receipt-secret');
  if (fromFlag) return fromFlag;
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
  const receiptSecret = receiptSecretFrom(args);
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
  const receiptSecret = receiptSecretFrom(args);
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
 * Parse a CLI command value into an argv array. Accepts a JSON array
 * (e.g. '["npm","run","build"]') or a whitespace-separated command
 * (e.g. 'npm run build'). The command is always executed as an argv array
 * without a shell.
 */
function parseCommandArgv(value: string, flag: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${flag} must not be empty`);
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.some((x) => typeof x !== 'string' || x.length === 0)
    ) {
      throw new Error(`${flag} must be a JSON array of non-empty strings`);
    }
    return parsed as string[];
  }
  const argv = trimmed.split(/\s+/).filter(Boolean);
  if (argv.length === 0) throw new Error(`${flag} must not be empty`);
  return argv;
}

/**
 * `a3m-router workload verify` — run the trusted coding verifier for one
 * task/candidate and record a signed receipt plus a workload evidence record.
 *
 * This is the sanctioned path from real work to a verified outcome: the
 * declared build/test/acceptance/regression commands are actually executed
 * (argv, no shell), the receipt is signed with the verifier secret, the
 * verification is derived from the receipt's exit codes, and the evidence
 * record is written to the pilot ledger.
 */
function runWorkloadVerify(args: string[]): number {
  const taskId = flagValue(args, '--task-id');
  const provider = flagValue(args, '--provider');
  const model = flagValue(args, '--model');
  const modelVersion = flagValue(args, '--model-version');
  const repo = flagValue(args, '--repo');
  const baseSha = flagValue(args, '--base-sha');
  const resultSha = flagValue(args, '--result-sha');
  const build = flagValue(args, '--build');
  const test = flagValue(args, '--test');
  const acceptance = flagValue(args, '--acceptance');
  const regression = flagValue(args, '--regression');
  const receiptSecret = receiptSecretFrom(args);
  const json = args.includes('--json');

  const missing: string[] = [];
  if (!taskId) missing.push('--task-id');
  if (!provider) missing.push('--provider');
  if (!model) missing.push('--model');
  if (!modelVersion) missing.push('--model-version');
  if (!repo) missing.push('--repo');
  if (!baseSha) missing.push('--base-sha');
  if (!build) missing.push('--build');
  if (!test) missing.push('--test');
  if (!acceptance) missing.push('--acceptance');
  if (!regression) missing.push('--regression');
  if (!receiptSecret) missing.push('--receipt-secret (or A3M_VERIFIER_RECEIPT_SECRET)');
  if (missing.length > 0) {
    console.error(`a3m-router: workload verify missing required option(s): ${missing.join(', ')}`);
    return 1;
  }
  if (!fs.existsSync(repo!)) {
    console.error(`a3m-router: repository directory not found: ${repo}`);
    return 1;
  }

  const outDir =
    flagValue(args, '--out-dir') ?? path.join(os.homedir(), '.a3m-router', 'pilot');
  const receiptId = flagValue(args, '--receipt-id');

  // --artifact can be repeated
  const artifactPaths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--artifact' && args[i + 1]) artifactPaths.push(args[i + 1]);
  }

  const receipt = runCodingVerifier({
    taskId: taskId!,
    provider: provider!,
    model: model!,
    modelVersion: modelVersion!,
    repositoryDir: repo!,
    baseSha: baseSha!,
    ...(resultSha ? { resultSha } : {}),
    ...(receiptId ? { receiptId } : {}),
    receiptSecret: receiptSecret!,
    commands: {
      build: parseCommandArgv(build!, '--build'),
      test: parseCommandArgv(test!, '--test'),
      acceptance: parseCommandArgv(acceptance!, '--acceptance'),
      regression: parseCommandArgv(regression!, '--regression'),
    },
    artifactPaths,
  });

  const candidateId = `${receipt.provider}/${receipt.model}@${receipt.modelVersion}`;
  const verification = verificationFromReceipt(CODING_WORKLOAD_CONTRACT, receipt, {
    receiptSecret: receiptSecret!,
    taskId: receipt.taskId,
    candidateId,
  });

  const latencyMs = receipt.commands.reduce((sum, c) => sum + (c.durationMs ?? 0), 0);
  const record: WorkloadEvidenceRecord = {
    schemaVersion: WORKLOAD_EVIDENCE_SCHEMA_VERSION,
    recordId: `verify:${receipt.receiptId}`,
    taskId: receipt.taskId,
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
    // No provider cost was measured by the verifier: the field stays absent
    // rather than being filled with zero.
    cost: {},
    retries: 0,
    latencyMs,
    timeToSuccessMs: verification.outcome === 'success' ? latencyMs : null,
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

  const receiptsDir = path.join(outDir, 'receipts');
  fs.mkdirSync(receiptsDir, { recursive: true });
  const safeReceiptId = receipt.receiptId.replace(/[^A-Za-z0-9_.-]/g, '_');
  const receiptPath = path.join(receiptsDir, `${safeReceiptId}.json`);
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');

  const evidencePath = path.join(outDir, 'workload-evidence.jsonl');
  const ledger = new WorkloadEvidenceLedger({ filePath: evidencePath, receiptSecret: receiptSecret! });
  if (!ledger.append(record, CODING_WORKLOAD_CONTRACT)) {
    console.error('a3m-router: failed to append the evidence record to the pilot ledger');
    return 1;
  }

  const summary = {
    schemaVersion: 'workload-verify-v1',
    taskId: receipt.taskId,
    candidateId,
    repository: receipt.repository,
    verifier: receipt.verifier,
    commands: receipt.commands.map((c) => ({
      kind: c.kind,
      command: c.command,
      exitCode: c.exitCode,
      durationMs: c.durationMs ?? null,
    })),
    artifacts: receipt.artifacts,
    taskOutcome: verification.outcome,
    costUsd: null,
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
    console.log(`  candidate:   ${summary.candidateId}`);
    console.log(`  repository:  ${receipt.repository.baseSha} -> ${receipt.repository.resultSha}`);
    console.log(`  verifier:    ${receipt.verifier.id}@${receipt.verifier.version}`);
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

/**
 * `a3m-router workload report` — the AI coding model audit report.
 *
 * Reads workload evidence, authenticates it, and emits a reproducible report that
 * answers: which model completed each task, which passed the acceptance and
 * regression checks, cost per passing task, the cost drivers, the cheaper-model
 * trade-off, and whether the evidence supports recommending a different model.
 *
 * Exit code is 1 when the audit fails or any record was excluded, even though the
 * report is still printed so the problems are visible.
 */
function runWorkloadReport(args: string[]): number {
  const file = flagValue(args, '--file');
  if (!file) {
    console.error('a3m-router: workload report requires --file PATH');
    return 1;
  }
  const json = args.includes('--json');
  const receiptSecret = receiptSecretFrom(args);
  const { records, lineErrors } = readWorkloadEvidenceFile(file);

  const minSharedTasks = flagValue(args, '--min-shared-tasks');
  const maxCostRatio = flagValue(args, '--max-cost-ratio');
  const baselineCandidateId = flagValue(args, '--baseline');

  const report = buildWorkloadReport({
    evidence: records,
    receiptSecret,
    file,
    ...(minSharedTasks ? { minSharedTasks: Number(minSharedTasks) } : {}),
    ...(maxCostRatio ? { maxCostRatio: Number(maxCostRatio) } : {}),
    ...(baselineCandidateId ? { baselineCandidateId } : {}),
  });

  // Malformed lines are reported in the audit section too.
  if (lineErrors.length > 0) {
    report.audit.issues = [...lineErrors, ...report.audit.issues];
    report.audit.ok = false;
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatWorkloadReportMarkdown(report));
  }
  return report.audit.ok && report.excludedRecords.length === 0 ? 0 : 1;
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === 'workload') {
    try {
      const sub = args[1];
      let code: number;
      if (sub === 'audit') code = runWorkloadAudit(args.slice(2));
      else if (sub === 'import') code = runWorkloadImport(args.slice(2));
      else if (sub === 'verify') code = runWorkloadVerify(args.slice(2));
      else if (sub === 'report') code = runWorkloadReport(args.slice(2));
      else {
        console.error('a3m-router: unknown workload subcommand (use audit, import, report or verify)');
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
