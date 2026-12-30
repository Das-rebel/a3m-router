#!/usr/bin/env node
/**
 * A3M coding pilot — dogfood run.
 *
 * Runs the trusted coding verifier against this repository and records the
 * result as signed evidence:
 *
 *   1. `a3m-router workload verify` executes the declared build, test,
 *      acceptance and regression commands, signs a verifier receipt, derives
 *      the verification from the exit codes, and appends a workload evidence
 *      record.
 *   2. `a3m-router workload audit` replays the ledger and authenticates every
 *      receipt.
 *
 * No model inference is run and no external API is called; the "candidate" is
 * this repository at HEAD and the "base" is its parent commit.
 *
 * Usage:
 *   node examples/coding-pilot/run_dogfood.mjs [--repo DIR] [--out-dir DIR]
 *
 * Environment:
 *   A3M_VERIFIER_RECEIPT_SECRET   receipt signing secret
 *                                   (a demo default is used when unset)
 *   A3M_PILOT_OUT_DIR              where receipts + evidence are written
 *                                   (default ~/.a3m-router/pilot)
 *   A3M_PILOT_BASE_SHA            base commit (default HEAD~1)
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function flag(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const repo = resolve(flag('--repo', process.cwd()));
const outDir = resolve(
  flag('--out-dir', process.env.A3M_PILOT_OUT_DIR || join(homedir(), '.a3m-router', 'pilot'))
);
const secret = process.env.A3M_VERIFIER_RECEIPT_SECRET || 'a3m-dogfood-verifier-secret';
const cli = join(repo, 'dist', 'cli.js');

if (!existsSync(cli)) {
  console.error(`A3M coding pilot: ${cli} not found — run \`npm run build\` first.`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });

function git(...args) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (res.status !== 0) {
    console.error(`A3M coding pilot: git ${args.join(' ')} failed: ${res.stderr.trim()}`);
    process.exit(1);
  }
  return res.stdout.trim();
}

const resultSha = git('rev-parse', 'HEAD');
let baseSha = process.env.A3M_PILOT_BASE_SHA || '';
if (!baseSha) {
  const parent = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo, encoding: 'utf8' });
  baseSha = parent.status === 0 ? parent.stdout.trim() : resultSha;
}
const taskId = `dogfood-${resultSha.slice(0, 12)}`;

// The commands that define "solved" for this dogfood task.
const commands = {
  build: ['npm', 'run', 'build'],
  test: ['npx', 'vitest', 'run', 'tests/'],
  acceptance: ['node', 'eval/check_golden_routes.js'],
  regression: ['npx', 'vitest', 'run', 'test/'],
};

console.log('A3M coding pilot — dogfood verification');
console.log(`  repository: ${repo}`);
console.log(`  base:       ${baseSha}`);
console.log(`  result:     ${resultSha}`);
console.log(`  task:       ${taskId}`);
console.log('  commands:');
for (const [kind, argv] of Object.entries(commands)) {
  console.log(`    ${kind.padEnd(10)} ${argv.join(' ')}`);
}
console.log('');

const verify = spawnSync(
  process.execPath,
  [
    cli,
    'workload',
    'verify',
    '--task-id',
    taskId,
    '--provider',
    'a3m-dogfood',
    '--model',
    'a3m-router',
    '--model-version',
    resultSha,
    '--repo',
    repo,
    '--base-sha',
    baseSha,
    '--result-sha',
    resultSha,
    '--build',
    JSON.stringify(commands.build),
    '--test',
    JSON.stringify(commands.test),
    '--acceptance',
    JSON.stringify(commands.acceptance),
    '--regression',
    JSON.stringify(commands.regression),
    '--out-dir',
    outDir,
    '--receipt-secret',
    secret,
    '--json',
  ],
  { cwd: repo, encoding: 'utf8' }
);

if (verify.status !== 0) {
  console.error(verify.stderr || verify.stdout);
  process.exit(verify.status ?? 1);
}

const summary = JSON.parse(verify.stdout);

const audit = spawnSync(
  process.execPath,
  [
    cli,
    'workload',
    'audit',
    '--file',
    join(outDir, 'workload-evidence.jsonl'),
    '--receipt-secret',
    secret,
    '--json',
  ],
  { cwd: repo, encoding: 'utf8' }
);
const auditResult = audit.stdout ? JSON.parse(audit.stdout) : { ok: false, issues: [audit.stderr] };

console.log('Scorecard');
console.log(`  task:       ${summary.taskId}`);
console.log(`  candidate:  ${summary.candidateId}`);
console.log(`  repository: ${summary.repository.baseSha} -> ${summary.repository.resultSha}`);
console.log(`  verifier:   ${summary.verifier.id}@${summary.verifier.version}`);
for (const c of summary.commands) {
  console.log(`    ${c.kind.padEnd(10)} exit=${c.exitCode}  ${c.command}`);
}
console.log(`  outcome:    ${summary.taskOutcome}`);
console.log(`  cost:       unavailable (no provider cost was measured)`);
console.log(`  receipt:    ${summary.receiptPath}`);
console.log(`  evidence:   ${summary.evidencePath}`);
console.log(`  audit:      ${auditResult.ok ? 'ok' : 'FAILED'}`);
for (const issue of auditResult.issues || []) console.log(`    - ${issue}`);

process.exit(auditResult.ok ? 0 : 1);
