/**
 * CI Contract Tests
 *
 * Enforce the CI guarantee by test suite: the workflows under
 * .github/workflows/ must build/type-check for real, must not mask
 * failures, and the final gate must depend on every required job.
 *
 * NOTE: no YAML parser is a dependency of this repo (no js-yaml / yaml in
 * node_modules), so these assertions use structural text matching against
 * the workflow files instead. Job blocks are extracted by indentation
 * (top-level jobs are exactly two spaces deep), which is robust for the
 * consistent formatting used in these files.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const ci = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const adaptersCi = readFileSync(path.join(ROOT, '.github/workflows/adapters-ci.yml'), 'utf8');

/** Extract a top-level job block (from `  <job>:` until the next job at the same indent). */
function jobBlock(yaml: string, job: string): string {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => l === `  ${job}:`);
  if (start === -1) return '';
  let end = start + 1;
  while (end < lines.length && !/^  [A-Za-z][\w-]*:$/.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}

const REQUIRED_JOBS = [
  'build',
  'core-tests',
  'vitest-tests',
  'structure-tests',
  'edge-case-tests',
  'performance-tests',
  'integration-tests',
  'agent-council-eval',
  'python-tests',
] as const;

describe('ci.yml contract', () => {
  it('build job runs a real build/type-check and is a hard gate', () => {
    const block = jobBlock(ci, 'build');
    expect(block, 'build job must exist').not.toBe('');
    expect(block).toMatch(/npm run build/);
    expect(block).not.toMatch(/\|\| true/);
    expect(block).not.toMatch(/\|\| echo/);
    expect(block).not.toMatch(/continue-on-error/);
  });

  it('build job runs the full src type check and the linter', () => {
    const block = jobBlock(ci, 'build');
    expect(block).toMatch(/npm run typecheck/);
    expect(block).toMatch(/npm run lint/);
  });

  it('no success-masking constructs anywhere in ci.yml', () => {
    expect(ci).not.toMatch(/\|\| true/);
    expect(ci).not.toMatch(/\|\| echo/);
    expect(ci).not.toMatch(/continue-on-error:\s*true/);
    expect(ci).not.toMatch(/skipping/i);
  });

  it('core-tests job builds before running (no stale-dist testing)', () => {
    const block = jobBlock(ci, 'core-tests');
    expect(block, 'core-tests job must exist').not.toBe('');
    // test.js requires ./dist/index.js; the job must compile src/ first,
    // otherwise it silently tests the stale tracked dist/ from the checkout.
    const buildIdx = block.indexOf('npm run build');
    const testIdx = block.indexOf('node test.js');
    expect(buildIdx, 'core-tests must run npm run build').toBeGreaterThan(-1);
    expect(buildIdx).toBeLessThan(testIdx);
  });

  it('python job installs the package and does not mask failures', () => {
    const block = jobBlock(ci, 'python-tests');
    expect(block, 'python-tests job must exist').not.toBe('');
    expect(block).toMatch(/pip install -e ['"]\.\/python['"]/);
    expect(block).toMatch(/pip install pytest/);
    expect(block).not.toMatch(/\|\| (true|echo)/);
  });

  it('python job targets supported versions via matrix', () => {
    const block = jobBlock(ci, 'python-tests');
    expect(block).toMatch(/python-version: \['3\.11', '3\.12'\]/);
  });

  it('no hardcoded fake coverage / test-count echo', () => {
    expect(ci).not.toContain('Total Test Count');
    expect(ci).not.toContain('~551');
    // If a coverage job exists, it must run real coverage, not echoes.
    const block = jobBlock(ci, 'coverage');
    if (block !== '') {
      expect(block).toMatch(/--coverage/);
    }
  });

  it('vitest job runs the real tests/ tree (security, cost, ci included)', () => {
    const block = jobBlock(ci, 'vitest-tests');
    expect(block).toMatch(/npx vitest run tests\//);
  });

  it('vitest job also runs the separate V3 test/ tree', () => {
    const block = jobBlock(ci, 'vitest-tests');
    expect(block).toMatch(/npx vitest run test\//);
  });

  it('gate job needs every required job and has no skip masking', () => {
    const block = jobBlock(ci, 'all-tests-pass');
    expect(block, 'all-tests-pass job must exist').not.toBe('');

    const needsMatch = block.match(/needs:\s*\[([^\]]*)\]/);
    expect(needsMatch, 'gate job must declare a needs list').toBeTruthy();
    const needs = needsMatch![1].split(',').map((s) => s.trim());
    for (const job of REQUIRED_JOBS) {
      expect(needs, `gate must depend on ${job}`).toContain(job);
    }

    // No if: (e.g. if: always()) — the gate must be skipped, not green-lit,
    // when a required job fails or is skipped.
    expect(block).not.toMatch(/if:/);
    expect(ci).not.toContain('always()');
  });

  it('referenced test entry points actually exist on disk', () => {
    expect(existsSync(path.join(ROOT, 'test.js'))).toBe(true);
    expect(existsSync(path.join(ROOT, 'test', 'provider-test.js'))).toBe(true);
    expect(existsSync(path.join(ROOT, 'tests'))).toBe(true);
  });
});

describe('adapters-ci.yml contract', () => {
  it('no success-masking constructs', () => {
    expect(adaptersCi).not.toMatch(/\|\| true/);
    expect(adaptersCi).not.toMatch(/\|\| echo/);
    expect(adaptersCi).not.toMatch(/continue-on-error:\s*true/);
    expect(adaptersCi).not.toMatch(/skipping/i);
  });

  it('docker health-check container starts with an API key (startup guard)', () => {
    // The image binds 0.0.0.0 and refuses to start without A3M_API_KEY,
    // so a keyless `docker run` here would fail every push.
    const dockerRun = adaptersCi.match(/docker run [^\n]*/);
    expect(dockerRun, 'docker run step must exist').toBeTruthy();
    expect(dockerRun![0]).toMatch(/A3M_API_KEY/);
  });

  it('referenced paths exist on disk', () => {
    expect(existsSync(path.join(ROOT, 'adapters', 'setup.py'))).toBe(true);
    expect(existsSync(path.join(ROOT, 'adapters', 'a3m_adapter', 'tests'))).toBe(true);
  });
});
