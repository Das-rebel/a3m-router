#!/usr/bin/env node
/**
 * List the exact A3M model-profile keys and canonical identities available
 * under the current HOME/provider configuration. Metadata only; no API calls.
 *
 * Usage:
 *   npm run bench:routerarena:profiles
 *   node scripts/routerarena_list_profiles.mjs --filter openrouter --pretty
 *   node scripts/routerarena_list_profiles.mjs --out /tmp/a3m-profiles.json
 */

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { MODEL_PROFILES } = require(resolve('dist/routing/advancedRouter.js'));
const {
  candidateIdentity,
  normalizeModelVersion,
} = require(resolve('dist/identity/candidateIdentity.js'));

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    'Usage: node scripts/routerarena_list_profiles.mjs [--filter <text>] [--out <file.json>] [--pretty]\n'
  );
  process.exit(0);
}

const filter = (argValue('--filter') || '').toLowerCase();
const rows = Object.entries(MODEL_PROFILES)
  .filter(([key, p]) => !filter || key.toLowerCase().includes(filter) || String(p.provider).toLowerCase().includes(filter))
  .map(([key, profile]) => {
    const provider = String(profile.provider);
    const model = profile.name.startsWith(provider + '/')
      ? profile.name.slice(provider.length + 1)
      : profile.name;
    const modelVersion = normalizeModelVersion(profile.modelVersion);
    return {
      a3mModelKey: key,
      candidateId: candidateIdentity(provider, model, modelVersion),
      provider,
      model,
      modelVersion,
      costPerMillionUsd: {
        input: profile.cost_per_1k_input,
        output: profile.cost_per_1k_output,
      },
      tier: profile.tier,
      providerType: profile.type,
    };
  })
  .sort((a, b) => a.a3mModelKey.localeCompare(b.a3mModelKey));

const output = {
  schemaVersion: 'a3m-routerarena-profiles-v1',
  generatedAt: new Date().toISOString(),
  pricingNote: 'Legacy A3M fields cost_per_1k_* are stored in USD per 1M tokens; values are not per 1K.',
  count: rows.length,
  profiles: rows,
};
const json = JSON.stringify(output, null, args.includes('--pretty') ? 2 : 0);
const outPath = argValue('--out');
if (outPath) {
  await writeFile(resolve(outPath), json + '\n', 'utf8');
  process.stdout.write('Wrote ' + rows.length + ' profile records to ' + resolve(outPath) + '\n');
} else {
  process.stdout.write(json + '\n');
}
