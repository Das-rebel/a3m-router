#!/usr/bin/env node
// Regenerates eval/golden_routes.json from eval/benchmark_dataset.jsonl using
// the pinned candidate fleet in eval/golden_models.json.
//
// Run this ONLY for a deliberate re-baseline (routing behaviour changed on
// purpose); review the diff and explain it in the commit. Requires dist/ to
// be current: `npm run build` first.
const fs = require('fs');
const path = require('path');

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
// (identical to check_golden_routes.js; keep the two in sync).
// 1. Detach HOME: loadConfig() merges ~/.config/a3m-router/providers.json
//    into the fleet, which differs per machine. A throwaway empty HOME means
//    only the built-in catalogue is visible.
// 2. Zero every built-in provider's credential env var, then set a fixed
//    dummy key for exactly the pinned providers. Credentials only gate fleet
//    membership (getAvailableProviders) — routing makes no network calls, so
//    the dummy value never leaves the process.
const os = require('os');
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

  const rows = dataset.map((row) => {
    const decision = routeQuery(row.prompt, pinnedModelIds);
    return {
      id: row.id,
      primary_model: decision.primary_model,
      provider_type: decision.provider_type,
      detected_domain: decision.features?.detected_domain || '',
      complexity: decision.features?.complexity ?? 0,
    };
  });

  const outFile = path.join(evalDir, 'golden_routes.json');
  fs.writeFileSync(outFile, JSON.stringify(rows, null, 2) + '\n');
  console.log(`Regenerated ${outFile} (${rows.length} cases, pinned fleet: ${pinnedModelIds.length} models)`);
}

main();
