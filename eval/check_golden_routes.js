#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readJsonl(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// --- Pin the routing environment BEFORE dist/index.js is required -----------
// (identical to update_golden_routes.js; keep the two in sync).
// routeQuery() adapts tier detection (cost percentiles), budget cap and
// quality-gap scoring to the provider fleet visible on the machine, so the
// golden snapshot only reproduces if that fleet is pinned. See
// eval/golden_models.json for the pinned candidate list and rationale.
// 1. Detach HOME: loadConfig() merges ~/.config/a3m-router/providers.json
//    into the fleet, which differs per machine. A throwaway empty HOME means
//    only the built-in catalogue is visible.
// 2. Zero every built-in provider's credential env var, then set a fixed
//    dummy key for exactly the pinned providers. Credentials only gate fleet
//    membership (getAvailableProviders) — routing makes no network calls, so
//    the dummy value never leaves the process.
const pinned = readJson(path.join(__dirname, 'golden_models.json'));

const pinnedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'a3m-golden-home-'));
process.env.HOME = pinnedHome;
if ('USERPROFILE' in process.env) process.env.USERPROFILE = pinnedHome;
delete process.env.A3M_ECOSYSTEM_ROUTING;

const { DEFAULT_PROVIDERS } = require('../dist/providers/providerConfig.js');
for (const provider of Object.values(DEFAULT_PROVIDERS)) {
  if (provider.apiKeyEnv) process.env[provider.apiKeyEnv] = '';
}
for (const entry of pinned.models) {
  if (entry.apiKeyEnv) process.env[entry.apiKeyEnv] = 'a3m-golden-eval-dummy';
}

const { routeQuery } = require('../dist/index.js');
// ---------------------------------------------------------------------------

const pinnedModelIds = pinned.models.map((m) => m.model);

function main() {
  const evalDir = __dirname;
  const dataset = readJsonl(path.join(evalDir, 'benchmark_dataset.jsonl'));
  const golden = readJson(path.join(evalDir, 'golden_routes.json'));
  const goldenMap = new Map(golden.map((g) => [g.id, g]));

  const failures = [];

  for (const row of dataset) {
    const decision = routeQuery(row.prompt, pinnedModelIds);
    const expected = goldenMap.get(row.id);
    if (!expected) {
      failures.push(`${row.id}: missing expected golden row`);
      continue;
    }

    const checks = [
      ['primary_model', decision.primary_model, expected.primary_model],
      ['provider_type', decision.provider_type, expected.provider_type],
      ['detected_domain', decision.features?.detected_domain || '', expected.detected_domain || '']
    ];

    for (const [name, actual, exp] of checks) {
      if (actual !== exp) {
        failures.push(`${row.id}: ${name} mismatch (actual=${actual}, expected=${exp})`);
      }
    }

    const actualComplexity = decision.features?.complexity ?? 0;
    if (Math.abs(actualComplexity - expected.complexity) > 1e-9) {
      failures.push(
        `${row.id}: complexity mismatch (actual=${actualComplexity}, expected=${expected.complexity})`
      );
    }
  }

  if (failures.length) {
    console.error('\nGolden route check FAILED:');
    failures.forEach((f) => console.error(`- ${f}`));
    process.exit(1);
  }

  console.log(`Golden route check PASSED (${dataset.length} cases)`);
}

main();
