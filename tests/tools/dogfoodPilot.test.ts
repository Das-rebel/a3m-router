/**
 * Tests for the coding-pilot dogfood runner's secret handling.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'examples', 'coding-pilot', 'run_dogfood.mjs');
const DIST = join(process.cwd(), 'dist', 'cli.js');

describe('coding pilot dogfood runner', () => {
  it('has no hard-coded fallback verifier secret', () => {
    const text = readFileSync(SCRIPT, 'utf8');
    expect(text).not.toContain('a3m-dogfood-verifier-secret');
    expect(text).not.toContain('demo-verifier-secret');
    // no `A3M_VERIFIER_RECEIPT_SECRET || 'default'` style fallback
    expect(text).not.toMatch(/A3M_VERIFIER_RECEIPT_SECRET\s*\|\|\s*['"`]/);
    // it reads the secret from the environment, not from a CLI flag
    expect(text).toContain('process.env.A3M_VERIFIER_RECEIPT_SECRET');
    expect(text).not.toContain('--receipt-secret');
  });

  it.skipIf(!existsSync(DIST))(
    'refuses to run (exit 1) when A3M_VERIFIER_RECEIPT_SECRET is not set',
    () => {
      const env = { ...process.env };
      delete env.A3M_VERIFIER_RECEIPT_SECRET;
      const res = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('A3M_VERIFIER_RECEIPT_SECRET');
      expect(res.stderr).toContain('never accepted as a command-line argument');
    }
  );
});
