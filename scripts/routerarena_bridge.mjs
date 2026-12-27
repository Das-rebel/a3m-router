#!/usr/bin/env node
/**
 * JSONL bridge for the official RouterArena BaseRouter plugin.
 *
 * This process generates model-selection decisions only. It does not call any
 * provider API, persist prompts, or run RouterArena inference/evaluation.
 *
 * Usage:
 *   npm run build
 *   node scripts/routerarena_bridge.mjs \
 *     --manifest /path/to/routerarena-a3m-manifest.json \
 *     --price-file /path/to/RouterArena/model_cost/model_profiles.yaml
 *
 * stdin:  {"prompt":"...","requestId":"optional"}
 * stdout: {"requestId":"optional","selected_model":"...","policy":"legacy-stateless",...}
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import readline from 'node:readline';

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(
    'Usage: node scripts/routerarena_bridge.mjs --manifest <json> --price-file <RouterArena/model_profiles.yaml>\n'
  );
  process.exit(0);
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const manifestPath = argValue('--manifest') || process.env.A3M_ROUTERARENA_MANIFEST;
const priceFilePath = argValue('--price-file') || process.env.A3M_ROUTERARENA_PRICE_FILE;

if (!manifestPath || !priceFilePath) {
  console.error('Both --manifest and --price-file are required.');
  process.exit(2);
}

// This is a selection-only baseline. Do not record benchmark prompts as memory
// observations and do not let a configured shadow challenger affect decisions.
process.env.A3M_DECISION_ENGINE = 'legacy';
process.env.A3M_MEMORY_ENABLED = '0';

const require = createRequire(import.meta.url);
let manifest;
let validateRouterArenaManifest;
let selectRouterArenaModel;
let profiles;
let globalEcosystemRouter;

try {
  const manifestRaw = await readFile(resolve(manifestPath), 'utf8');
  manifest = JSON.parse(manifestRaw);

  const priceBytes = await readFile(resolve(priceFilePath));
  const actualPriceSha = createHash('sha256').update(priceBytes).digest('hex');
  if (actualPriceSha !== String(manifest.priceManifest?.sha256 || '').toLowerCase()) {
    throw new Error(
      'RouterArena price file SHA-256 does not match manifest.priceManifest.sha256. ' +
      'Regenerate the manifest from the exact pinned RouterArena price file.'
    );
  }

  const publicApi = require(join(repoRoot, 'dist', 'index.js'));
  const advancedRouter = require(join(repoRoot, 'dist', 'routing', 'advancedRouter.js'));
  const ecosystem = require(join(repoRoot, 'dist', 'routing', 'ecosystemRouter.js'));

  validateRouterArenaManifest = publicApi.validateRouterArenaManifest;
  selectRouterArenaModel = publicApi.selectRouterArenaModel;
  profiles = publicApi.MODEL_PROFILES;
  globalEcosystemRouter = ecosystem.globalEcosystemRouter;

  if (typeof validateRouterArenaManifest !== 'function' ||
      typeof selectRouterArenaModel !== 'function') {
    throw new Error('A3M benchmark adapter is missing from dist. Run npm run build.');
  }
  if (typeof advancedRouter.resetDiversityState !== 'function') {
    throw new Error('A3M build does not expose resetDiversityState.');
  }

  globalEcosystemRouter?.resetAll?.();
  globalEcosystemRouter?.disable?.();

  const validated = validateRouterArenaManifest(manifest, profiles);
  // The first stdout frame is a startup handshake. The Python plugin refuses
  // to send benchmark prompts until the manifest, prices and candidate IDs validate.
  process.stdout.write(JSON.stringify({
    ready: true,
    policy: 'legacy-stateless',
    candidateCount: validated.candidates.length,
    candidatePoolSha256: validated.candidatePoolSha256,
    routerArenaModels: validated.candidates.map((candidate) => candidate.routerArenaModel),
  }) + '\n');
  console.error(
    'A3M RouterArena decision bridge ready: candidates=' +
    validated.candidates.length +
    ' candidatePoolSha256=' + validated.candidatePoolSha256 +
    ' policy=legacy-stateless'
  );

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let requestId = null;
    try {
      const request = JSON.parse(line);
      requestId = request?.requestId ?? null;
      const prompt = request?.prompt;
      const selected = selectRouterArenaModel(prompt, validated);
      process.stdout.write(JSON.stringify({
        requestId,
        selected_model: selected.routerArenaModel,
        selected_a3m_model: selected.a3mModelKey,
        candidate_id: selected.candidateId,
        candidate_pool_sha256: selected.candidatePoolSha256,
        policy: 'legacy-stateless',
        confidence: selected.decision.confidence,
        estimated_cost_usd: selected.decision.estimated_cost,
        estimated_latency_ms: selected.decision.estimated_latency_ms,
      }) + '\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({
        requestId,
        error: error instanceof Error ? error.message : String(error),
      }) + '\n');
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
}
