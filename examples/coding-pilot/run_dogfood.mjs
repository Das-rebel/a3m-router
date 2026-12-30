#!/usr/bin/env node
/**
 * A3M coding pilot — dogfood run.
 *
 * Runs the trusted coding verifier against this repository and records the
 * result as signed evidence:
 *
 *   1. Builds and locks a verifier policy for this run (approved commands,
 *      suite digests, environment).
 *   2. `a3m-router workload verify` executes the policy's commands in an
 *      isolated worktree of the result commit, signs a verifier receipt, derives
 *      the verification from the exit codes, and appends a workload evidence
 *      record.
 *   3. `a3m-router workload audit` replays the ledger and authenticates every
 *      receipt.
 *   4. `a3m-router workload report` renders the audit report.
 *
 * No model inference is run and no external API is called; the "candidate" is
 * this repository at HEAD and the "base" is its parent commit.
 *
 * Usage:
 *   A3M_VERIFIER_RECEIPT_SECRET=<secret> \
 *     node examples/coding-pilot/run_dogfood.mjs [--repo DIR] [--out-dir DIR]
 *
 * Environment:
 *   A3M_VERIFIER_RECEIPT_SECRET   REQUIRED. Secret used to sign and verify the
 *                                   verifier receipt. Never passed on the CLI.
 *   A3M_PILOT_OUT_DIR              where receipts + evidence are written
 *                                   (default ~/.a3m-router/pilot)
 *   A3M_PILOT_BASE_SHA            base commit (default HEAD~1)
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createVerifierPolicyManifest,
  lockVerifierPolicyManifest,
} from '../../dist/evaluation/verifierPolicy.js';
import { CODING_WORKLOAD_CONTRACT } from '../../dist/evaluation/workloadContract.js';

function flag(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const secret = process.env.A3M_VERIFIER_RECEIPT_SECRET;
if (!secret || !secret.trim()) {
  console.error(
    'A3M coding pilot: A3M_VERIFIER_RECEIPT_SECRET must be set in the environment.\n' +
      'The verifier signing secret is never accepted as a command-line argument.'
  );
  process.exit(1);
}

const repo = resolve(flag('--repo', process.cwd()));
const outDir = resolve(
  flag('--out-dir', process.env.A3M_PILOT_OUT_DIR || join(homedir(), '.a3m-router', 'pilot'))
);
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

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const resultSha = git('rev-parse', 'HEAD');
let baseSha = process.env.A3M_PILOT_BASE_SHA || '';
if (!baseSha) {
  const parent = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo, encoding: 'utf8' });
  baseSha = parent.status === 0 ? parent.stdout.trim() : resultSha;
}
const taskId = `dogfood-${resultSha.slice(0, 12)}`;

// The approved verification commands for this dogfood task.
const commands = {
  build: ['npm', 'run', 'build'],
  test: ['npx', 'vitest', 'run', 'tests/'],
  acceptance: ['node', 'eval/check_golden_routes.js'],
  regression: ['npx', 'vitest', 'run', 'test/'],
};

// Build and lock the verifier policy.
const acceptancePath = 'eval/check_golden_routes.js';
const regressionSuitePath = 'tests/docs/claims.test.ts';
const policy = lockVerifierPolicyManifest(
  createVerifierPolicyManifest({
    policyId: `dogfood/${taskId}`,
    createdAt: new Date().toISOString(),
    verifier: {
      id: CODING_WORKLOAD_CONTRACT.verifier.id,
      version: CODING_WORKLOAD_CONTRACT.verifier.version,
    },
    commands,
    acceptanceSuite: existsSync(join(repo, acceptancePath))
      ? { id: 'eval/golden-routes', path: acceptancePath, sha256: sha256File(join(repo, acceptancePath)) }
      : null,
    regressionSuite: existsSync(join(repo, regressionSuitePath))
      ? {
          id: 'docs/claims-gate',
          path: regressionSuitePath,
          sha256: sha256File(join(repo, regressionSuitePath)),
        }
      : null,
    requiredArtifacts: [],
    environment: {},
    dependencyLinks: ['node_modules'],
  }),
  new Date().toISOString()
);
const policyPath = join(outDir, 'verifier-policy.json');
writeFileSync(policyPath, JSON.stringify(policy, null, 2), 'utf8');

console.log('A3M coding pilot — dogfood verification');
console.log(`  repository: ${repo}`);
console.log(`  base:       ${baseSha}`);
console.log(`  result:     ${resultSha}`);
console.log(`  task:       ${taskId}`);
console.log(`  policy:     ${policyPath} (${policy.digest})`);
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
    '--policy',
    policyPath,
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
    '--trajectory-id',
    `trajectory:${taskId}`,
    '--receipt-id',
    `receipt:${taskId}`,
    '--out-dir',
    outDir,
    '--json',
  ],
  { cwd: repo, encoding: 'utf8', env: process.env }
);

if (verify.status !== 0) {
  console.error(verify.stderr || verify.stdout);
  process.exit(verify.status ?? 1);
}

const summary = JSON.parse(verify.stdout);

const audit = spawnSync(
  process.execPath,
  [cli, 'workload', 'audit', '--file', summary.evidencePath, '--json'],
  { cwd: repo, encoding: 'utf8', env: process.env }
);
const auditResult = audit.stdout ? JSON.parse(audit.stdout) : { ok: false, issues: [audit.stderr] };

const report = spawnSync(
  process.execPath,
  [cli, 'workload', 'report', '--file', summary.evidencePath, '--json'],
  { cwd: repo, encoding: 'utf8', env: process.env }
);
const reportResult = report.stdout ? JSON.parse(report.stdout) : { error: report.stderr };

console.log('Scorecard');
console.log(`  task:       ${summary.taskId}`);
console.log(`  trajectory: ${summary.trajectoryId}`);
console.log(`  attempts:   ${summary.attemptIds.join(', ')}`);
console.log(`  candidate:  ${summary.candidateId}`);
console.log(`  repository: ${summary.repository.baseSha} -> ${summary.repository.resultSha}`);
console.log(`  verifier:   ${summary.verifier.id}@${summary.verifier.version}`);
console.log(`  policy:     ${summary.policyDigest}`);
for (const c of summary.commands) {
  console.log(`    ${c.kind.padEnd(10)} exit=${c.exitCode}  ${c.command}`);
}
console.log(`  outcome:    ${summary.taskOutcome}`);
console.log(`  cost:       unavailable (no provider cost was measured)`);
console.log(`  receipt:    ${summary.receiptPath}`);
console.log(`  evidence:   ${summary.evidencePath}`);
console.log(`  audit:      ${auditResult.ok ? 'ok' : 'FAILED'}`);
for (const issue of auditResult.issues || []) console.log(`    - ${issue}`);
if (reportResult && reportResult.byCandidate) {
  console.log('  report:');
  console.log(`    tasks:             ${reportResult.tasks?.length ?? 0}`);
  console.log(`    trajectories:      ${reportResult.trajectories?.length ?? 0}`);
  console.log(
    `    verified success:  ${reportResult.byCandidate?.[0]?.verifiedSuccesses ?? 0}`
  );
  console.log(
    `    cost/passing task: ${reportResult.byCandidate?.[0]?.costPerVerifiedSuccessUsd ?? 'unavailable'}`
  );
  console.log(`    recommendation:    ${reportResult.recommendation?.action ?? 'unavailable'}`);
}

process.exit(auditResult.ok ? 0 : 1);
