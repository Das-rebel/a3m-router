/**
 * Version sync contract tests
 *
 * package.json is the single source of truth for the product version:
 *   - every declared version (npm, Python SDK, Python MCP server, runtime
 *     constants) must equal it, and
 *   - the version-consuming sources must resolve it at runtime via
 *     src/version.ts — no hardcoded semver literals may remain there.
 *
 * Mirrors scripts/verify-release.mjs checks 3/3b as a test-suite gate.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const root = resolve(__dirname, '..', '..');

function read(...p: string[]): string {
  return readFileSync(resolve(root, ...p), 'utf8');
}

const pkgVersion = JSON.parse(read('package.json')).version as string;

describe('version sync', () => {
  it('package.json declares a semver version', () => {
    expect(pkgVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('python/pyproject.toml matches package.json', () => {
    const v = read('python', 'pyproject.toml').match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    expect(v).toBe(pkgVersion);
  });

  it('python/a3m/__init__.py matches package.json', () => {
    const v = read('python', 'a3m', '__init__.py').match(/^__version__\s*=\s*"([^"]+)"/m)?.[1];
    expect(v).toBe(pkgVersion);
  });

  it('python/mcp-server/pyproject.toml matches package.json', () => {
    const v = read('python', 'mcp-server', 'pyproject.toml').match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    expect(v).toBe(pkgVersion);
  });

  it('python/mcp-server/a3m_mcp/__init__.py matches package.json', () => {
    const v = read('python', 'mcp-server', 'a3m_mcp', '__init__.py').match(
      /^__version__\s*=\s*"([^"]+)"/m
    )?.[1];
    expect(v).toBe(pkgVersion);
  });

  it('python/mcp-server/a3m_mcp/server.py SERVER_VERSION matches package.json', () => {
    const v = read('python', 'mcp-server', 'a3m_mcp', 'server.py').match(
      /^SERVER_VERSION\s*=\s*"([^"]+)"/m
    )?.[1];
    expect(v).toBe(pkgVersion);
  });
});

describe('no hardcoded semver in version-consuming sources', () => {
  for (const file of [
    ['src', 'observability', 'metrics.ts'],
    ['src', 'benchmark', 'comprehensive.ts'],
  ]) {
    it(`${file.join('/')} resolves VERSION from src/version.ts`, () => {
      const src = read(...file);
      expect(src).toContain("from '../version'");
      expect(src).not.toMatch(/\d+\.\d+\.\d+/);
    });
  }
});
