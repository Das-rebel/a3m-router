/**
 * P2-B provider catalogue honesty tests.
 *
 * Asserts that docs/provider-catalogue.md and the code
 * (src/providers/providerConfig.ts) agree, and that every support claim is
 * backed by evidence that exists in this repo:
 *   - every provider entry is structurally usable (baseUrl / auth env / models)
 *     unless it is explicitly marked `declared-only`;
 *   - support levels in code match the rows in the catalogue document;
 *   - nothing is claimed `smoke-tested` and `production-verified` is never
 *     used at all (it cannot be proven from this repo);
 *   - every support level cites a file that exists;
 *   - every price is flagged as an unverified manual estimate.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_PROVIDERS,
  PROVIDER_SUPPORT_LEVELS,
  BUILTIN_PRICING_SOURCE,
} from '../../src/providers/providerConfig';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DOC_PATH = path.join(REPO_ROOT, 'docs', 'provider-catalogue.md');

// ============================================================
// DOC PARSING
// ============================================================

interface DocRow {
  id: string;
  name: string;
  level: string;
}

function parseCatalogueDoc(): DocRow[] {
  const text = fs.readFileSync(DOC_PATH, 'utf-8');
  const rows: DocRow[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('| ')) continue;
    const cells = line.split('|').map((c) => c.trim());
    // Only the main table has 12 columns; the Method table above has 2.
    if (cells.length < 13) continue;
    // cells[0] is empty (leading pipe); cells[1] = id, cells[9] = support level
    if (cells[1] === 'id' || cells[1].startsWith('---')) continue;
    rows.push({ id: cells[1], name: cells[2], level: cells[9].replaceAll('`', '') });
  }
  return rows;
}

function parseLevelCounts(text: string): Record<string, number> {
  const section = text.split('## Support-level counts')[1] || '';
  const counts: Record<string, number> = {};
  for (const m of section.matchAll(/- `([a-z-]+)`: (\d+)/g)) {
    counts[m[1]] = parseInt(m[2], 10);
  }
  return counts;
}

// ============================================================
// STRUCTURE: every entry is usable unless declared-only
// ============================================================

describe('provider entry structure', () => {
  const providers = Object.values(DEFAULT_PROVIDERS);

  it('has a unique id on every entry matching its table key', () => {
    for (const [key, p] of Object.entries(DEFAULT_PROVIDERS)) {
      expect(p.id, `key ${key}`).toBe(key);
      expect(p.name.length).toBeGreaterThan(0);
    }
  });

  it('gives every provider a support level with evidence', () => {
    for (const p of providers) {
      const s = PROVIDER_SUPPORT_LEVELS[p.id];
      expect(s, `missing support level for ${p.id}`).toBeDefined();
      expect(['declared-only', 'configured', 'implemented', 'smoke-tested']).toContain(s!.level);
      expect(p.supportLevel).toBe(s!.level);
      expect(p.supportEvidence).toContain(s!.evidenceFile);
    }
  });

  it('configured/implemented providers have a non-empty baseUrl', () => {
    for (const p of providers) {
      const level = PROVIDER_SUPPORT_LEVELS[p.id].level;
      if (level === 'configured' || level === 'implemented') {
        expect(p.baseUrl, `${p.id} is ${level} but has an empty baseUrl`).not.toBe('');
      }
    }
  });

  it('api providers have a non-empty auth env var', () => {
    for (const p of providers) {
      const level = PROVIDER_SUPPORT_LEVELS[p.id].level;
      if (p.type === 'api' && level !== 'declared-only') {
        expect(p.apiKeyEnv, `${p.id} is a callable api provider without an auth env var`).not.toBe('');
      }
    }
  });

  it('configured/implemented providers expose at least one model id (local providers exempt)', () => {
    for (const p of providers) {
      const level = PROVIDER_SUPPORT_LEVELS[p.id].level;
      if ((level === 'configured' || level === 'implemented') && p.type !== 'local') {
        expect(p.models.length, `${p.id} is ${level} but lists no model ids`).toBeGreaterThan(0);
      }
    }
  });

  it('declared-only entries really lack a usable path', () => {
    for (const p of providers) {
      if (PROVIDER_SUPPORT_LEVELS[p.id].level === 'declared-only') {
        const unusable = p.baseUrl === '' || p.models.length === 0;
        expect(unusable, `${p.id} is declared-only but looks callable`).toBe(true);
      }
    }
  });
});

// ============================================================
// HONESTY: no unprovable claims
// ============================================================

describe('support honesty', () => {
  it('never claims production-verified (not provable from this repo)', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'providers', 'providerConfig.ts'), 'utf-8');
    expect(src).not.toMatch(/production-verified\s*[:=]\s*(true|'|")/);
    expect(Object.values(PROVIDER_SUPPORT_LEVELS).map((s) => s.level)).not.toContain('production-verified');
  });

  it('has no smoke-tested providers (no repo test exercises a real provider shape)', () => {
    // If a future change adds smoke-tested evidence, this test must be
    // updated together with a test that exercises the real request/response
    // shape of that provider.
    expect(Object.values(PROVIDER_SUPPORT_LEVELS).map((s) => s.level)).not.toContain('smoke-tested');
  });

  it('cites an evidence file that exists for every level', () => {
    for (const [id, s] of Object.entries(PROVIDER_SUPPORT_LEVELS)) {
      expect(fs.existsSync(path.join(REPO_ROOT, s.evidenceFile)), `${id}: ${s.evidenceFile}`).toBe(true);
    }
  });

  it('marks every built-in price as an unverified manual estimate', () => {
    for (const p of Object.values(DEFAULT_PROVIDERS)) {
      expect(p.pricingSource, p.id).toBe(BUILTIN_PRICING_SOURCE);
      expect(p.pricingVerified, `${p.id} must not claim a verification date`).toBeUndefined();
      expect(p.costPerMillion, `${p.id} costPerMillion must alias costPerK`).toBe(p.costPerK);
    }
  });
});

// ============================================================
// DOC <-> CODE AGREEMENT
// ============================================================

describe('catalogue document agreement', () => {
  const docRows = parseCatalogueDoc();

  it('document exists and parses', () => {
    expect(docRows.length).toBeGreaterThan(0);
  });

  it('has exactly one row per provider with matching ids', () => {
    const codeIds = Object.keys(DEFAULT_PROVIDERS).sort();
    const docIds = docRows.map((r) => r.id).sort();
    expect(docIds).toEqual(codeIds);
    expect(new Set(docIds).size).toBe(docRows.length);
  });

  it('matches code support levels row by row', () => {
    for (const row of docRows) {
      expect(row.level, `${row.id}: doc level`).toBe(PROVIDER_SUPPORT_LEVELS[row.id].level);
    }
  });

  it('summary counts in the doc match the code', () => {
    const text = fs.readFileSync(DOC_PATH, 'utf-8');
    const docCounts = parseLevelCounts(text);
    const codeCounts: Record<string, number> = {};
    for (const s of Object.values(PROVIDER_SUPPORT_LEVELS)) {
      codeCounts[s.level] = (codeCounts[s.level] || 0) + 1;
    }
    expect(docCounts).toEqual(codeCounts);
    expect(docRows.length).toBe(Object.keys(DEFAULT_PROVIDERS).length);
  });

  it('states the pricing caveat and the smoke-tested gap', () => {
    const text = fs.readFileSync(DOC_PATH, 'utf-8');
    expect(text).toContain('manually configured estimate');
    expect(text).toContain('No provider currently holds this level');
    expect(text).not.toMatch(/production-verified.{0,40}(✅|yes|granted|claimed)/i);
  });
});
