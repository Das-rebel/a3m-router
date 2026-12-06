#!/usr/bin/env node
/**
 * verify:release — dependency-free release consistency checks (node built-ins only).
 *
 * Checks:
 *   1. dist/ exists, contains the bin + main entries, and is not older than src/.
 *   2. The npm version matches what the CLI reports at runtime (it reads
 *      package.json, so this is a canary for dist/cli.js packaging).
 *   3. Version declarations across npm / Python packages must all equal the
 *      npm package.json version (hard failure on drift), and the two
 *      version-consuming sources (metrics.ts, comprehensive.ts) must resolve
 *      the version at runtime from src/version.ts with no hardcoded semver.
 *   4. README's documented default port matches src/server/bootstrap.ts
 *      DEFAULT_PORT, and every localhost:PORT/<path> the README advertises is
 *      in the server's real route table (src/server/proxyServer.ts).
 *   5. The git index does not track generated artifacts (dist/, *.pyc).
 *
 * Exit code 0 = release-consistent, 1 = a hard check failed.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let hardFailures = 0;
let warnings = 0;

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  hardFailures += 1;
}
function warn(msg) {
  console.warn(`WARN: ${msg}`);
  warnings += 1;
}
function ok(msg) {
  console.log(`ok:   ${msg}`);
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
}

// ---- 1. dist/ freshness ----------------------------------------------------
const pkg = readJson('package.json');
const distEntries = [pkg.main, ...Object.values(pkg.bin || {})];
let newestSrcMtime = 0;
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else newestSrcMtime = Math.max(newestSrcMtime, fs.statSync(full).mtimeMs);
  }
})(path.join(root, 'src'));

let newestDistMtime = 0;
for (const entry of distEntries) {
  const full = path.join(root, entry);
  if (!fs.existsSync(full)) {
    fail(`${entry} missing — run \`npm run build\` before releasing`);
    continue;
  }
  newestDistMtime = Math.max(newestDistMtime, fs.statSync(full).mtimeMs);
}
if (newestDistMtime && newestDistMtime < newestSrcMtime) {
  fail('dist/ is older than src/ — run `npm run build` before releasing');
} else if (newestDistMtime) {
  ok('dist/ bin/main entries exist and are at least as new as src/');
}

// ---- 2. npm version vs runtime ---------------------------------------------
const cliDist = path.join(root, 'dist', 'cli.js');
if (fs.existsSync(cliDist)) {
  const src = fs.readFileSync(cliDist, 'utf8');
  if (!src.includes("path.join(__dirname, '..', 'package.json')")) {
    warn('dist/cli.js no longer reads package.json for its version — check 3 manually');
  } else {
    ok('CLI reads its version from package.json (single npm source of truth)');
  }
}
// The declared npm version is the authority; anything else that disagrees is
// a hard failure: src/ resolves its version at runtime from package.json via
// src/version.ts, so no runtime constant may drift from it.

// ---- 3. version declarations ------------------------------------------------
const declaredVersions = { npm: pkg.version };
const pyproject = fs.readFileSync(path.join(root, 'python', 'pyproject.toml'), 'utf8');
const pyVer = pyproject.match(/^version\s*=\s*"([^"]+)"/m);
if (pyVer) declaredVersions['python/pyproject.toml'] = pyVer[1];
const mcpPyproject = fs.readFileSync(path.join(root, 'python', 'mcp-server', 'pyproject.toml'), 'utf8');
const mcpPyVer = mcpPyproject.match(/^version\s*=\s*"([^"]+)"/m);
if (mcpPyVer) declaredVersions['python/mcp-server/pyproject.toml'] = mcpPyVer[1];
for (const [file, re] of [
  ['python/a3m/__init__.py', /^__version__\s*=\s*"([^"]+)"/m],
  ['python/mcp-server/a3m_mcp/__init__.py', /^__version__\s*=\s*"([^"]+)"/m],
  ['python/mcp-server/a3m_mcp/server.py', /^SERVER_VERSION\s*=\s*"([^"]+)"/m],
]) {
  const m = fs.readFileSync(path.join(root, file), 'utf8').match(re);
  if (m) declaredVersions[file] = m[1];
}
console.log('Version declarations:', JSON.stringify(declaredVersions, null, 2));
const disagreeing = Object.entries(declaredVersions).filter(([, v]) => v !== pkg.version);
if (disagreeing.length > 0) {
  fail(
    `version declarations disagree with package.json (${pkg.version}): ` +
      disagreeing.map(([k, v]) => `${k}=${v}`).join(', ')
  );
} else {
  ok('every declared version matches package.json');
}

// ---- 3b. no hardcoded semver literals in version-consuming sources ----------
// These files must resolve the version at runtime (src/version.ts); a
// hardcoded semver literal here drifts silently on the next release.
const semverLiteral = /\d+\.\d+\.\d+/;
for (const file of ['src/observability/metrics.ts', 'src/benchmark/comprehensive.ts']) {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  if (!src.includes("from '../version'")) {
    fail(`${file} does not import VERSION from src/version.ts`);
    continue;
  }
  const m = src.match(semverLiteral);
  if (m) {
    fail(`${file} still contains a hardcoded semver literal (${m[0]}) — use VERSION from src/version.ts`);
  } else {
    ok(`${file} resolves its version from src/version.ts (no hardcoded semver)`);
  }
}

// ---- 4. README claims vs server reality -------------------------------------
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const bootstrap = fs.readFileSync(path.join(root, 'src', 'server', 'bootstrap.ts'), 'utf8');
const defaultPort = bootstrap.match(/DEFAULT_PORT\s*=\s*(\d+)/)?.[1];
if (!defaultPort) {
  warn('could not parse DEFAULT_PORT from src/server/bootstrap.ts');
} else if (!readme.includes(String(defaultPort))) {
  fail(`README does not document the default port ${defaultPort}`);
} else {
  ok(`README documents the default port ${defaultPort}`);
}
if (!/npx a3m-router serve/.test(readme)) {
  fail('README does not document the real start command (npx a3m-router serve)');
} else {
  ok('README documents the real start command');
}

// Extract the real route table from proxyServer.ts registerRoute() calls.
const proxyServer = fs.readFileSync(path.join(root, 'src', 'server', 'proxyServer.ts'), 'utf8');
const routeRe = /registerRoute\('([A-Z]+)',\s*\/\^([^$]+)\$\//g;
const realRoutes = new Set();
for (const [, method, pathPattern] of proxyServer.matchAll(routeRe)) {
  realRoutes.add(`${method} ${pathPattern.replace(/\\/g, '')}`);
}
// Extra routes served outside registerRoute (dashboard HTML + its JSON API).
realRoutes.add('GET /');
for (const p of ['/api/stats', '/api/providers', '/api/requests', '/api/clear']) {
  if (proxyServer.includes(`'${p}'`) || fs.readFileSync(path.join(root, 'src', 'server', 'dashboard.ts'), 'utf8').includes(`'${p}'`)) {
    realRoutes.add(`GET ${p}`.replace('GET /api/clear', 'POST /api/clear'));
  }
}
const advertised = [...readme.matchAll(/localhost:\d+(\/[a-z0-9/_-]*)/g)]
  .map((m) => m[1])
  // "/v1" alone is the OpenAI-compatible base_url (clients append the route),
  // not an endpoint in its own right.
  .filter((p) => p !== '/v1' && p !== '/v1/');
const advertisedOk = new Set([...realRoutes].map((r) => r.split(' ')[1]));
for (const p of new Set(advertised)) {
  if (!advertisedOk.has(p)) {
    fail(`README advertises "${p}" but it is not in the server route table: ${[...realRoutes].sort().join(', ')}`);
  }
}
if (hardFailures === 0) ok('every README endpoint exists in the server route table');

// ---- 5. git index hygiene ----------------------------------------------------
function tracked(pattern) {
  try {
    const out = execFileSync('git', ['ls-files', pattern], { cwd: root, encoding: 'utf8' });
    return out.trim().length > 0;
  } catch {
    return true; // if git is unavailable, don't silently pass
  }
}
if (tracked('dist')) fail('git index still tracks dist/ — run `git rm --cached -r dist`');
else ok('git index does not track dist/');
if (tracked('*.pyc') || tracked('*.pyo')) fail('git index still tracks generated Python bytecode');
else ok('git index does not track generated Python bytecode');

console.log(`\n${hardFailures} hard failure(s), ${warnings} warning(s)`);
process.exit(hardFailures > 0 ? 1 : 0);
