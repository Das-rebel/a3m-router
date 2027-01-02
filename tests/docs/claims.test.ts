/**
 * Docs truthfulness gate.
 *
 * Scans docs/** and README.md for banned marketing-claim patterns and for
 * endpoint paths that do not exist in the server's registered route table
 * (src/server/router.ts + src/server/proxyServer.ts — the same table the
 * Python SDK tests use).
 *
 * Two escape hatches keep the regexes from flagging honest writing:
 *  - ARTIFACT_LINE: a line that names its evidence artifact (e.g.
 *    `benchmark-results.json`, `[artifact]`, `[external]`) may carry numbers —
 *    claims backed by a committed artifact are allowed.
 *  - DISCLAIMER_LINE: a line whose job is to say a claim is NOT supported
 *    ("have been removed", "not backed", "no route-decision endpoint") is
 *    allowed to quote the banned string in order to disavow it.
 *
 * The pattern list below is the enforced policy. If you add a legitimate
 * sentence that trips one, tighten the regex — do not add file exemptions.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { describe, it, expect } from 'vitest';

const REPO_ROOT = join(__dirname, '..', '..');

// ------------------------------------------------------------
// Banned-claim patterns (curated; each entry documents what it bans)
// ------------------------------------------------------------

const BANNED_PATTERNS: Array<{ name: string; re: RegExp }> = [
  // Unbacked savings percentages ("70-95%", "99.7% cheaper", "92% cost savings")
  { name: 'range-savings-70-95', re: /\b70\s*[-–—]\s*95\s*%/ },
  { name: '99.7-claim', re: /\b99\.7\b/ },
  {
    name: 'percent-savings',
    re: /\b\d{1,3}(?:\.\d+)?\s*%\s*(?:cost\s+)?savings|(?:savings|cheaper)\s+(?:of\s+|up\s+to\s+)?\d{1,3}(?:\.\d+)?\s*%/i,
  },
  {
    name: 'big-multiplier-claim',
    re: /\b\d{2,}(?:\.\d+)?\s*[x×]\s*(?:cheaper|faster|better|more\s+cost)/i,
  },
  {
    name: 'unbacked-accuracy',
    re: /\b9\d(?:\.\d+)?\s*%\s*(?:accuracy|cheaper|faster|success)/i,
  },
  // Ranking claims
  { name: 'no-1-claim', re: /\bno\.?\s?1\b/i },
  { name: 'number-one-claim', re: /\bnumber\s+one\b/i },
  { name: 'rank-1-claim', re: /\brank(?:ed)?\s*#?\s*1\b/i },
  { name: 'hash-1-on-in', re: /#\s?1\s+(?:on|in)\b/i },
  // Adoption / popularity counts
  {
    name: 'adoption-count',
    re: /\b\d+(?:[.,]\d+)?\s*[kKmM]\+?\s+(?:npm\s+)?(?:downloads|stars|users|installs|customers)\b/,
  },
  // Competitor comparisons without an artifact
  {
    name: 'competitor-comparison',
    re: /\b(?:cheaper|faster|better|less\s+expensive|more\s+accurate)\s+than\s+(?:openrouter|litellm|routellm|gpt-?\d?|claude|gemini|bedrock)\b/i,
  },
  // Provider/model-count marketing figures
  { name: 'fabricated-provider-count', re: /\b47\+\s*(?:AI\s+)?providers\b/i },
  { name: 'fabricated-model-count', re: /\b1[,\s]?000\+\s*(?:available\s+)?models\b/i },
  // Per-query dollar figures (no committed artifact backs any of these)
  { name: 'per-query-dollar', re: /\$\d+\.\d+\s*(?:\/|per\s+)1[kK]\b/i },
  // Unreferenced marketing superlatives
  {
    name: 'marketing-superlative',
    re: /\bproduction[- ]verified|battle[- ]tested|world[- ]class|industry[- ]leading|blazing(?:ly)? fast\b/i,
  },
  // RouterArena rank framing (the score itself is allowed only on
  // artifact/disclaimer-labeled lines)
  {
    name: 'routerarena-rank',
    // The trailing negative lookahead keeps "#144" (a PR number) from reading
    // as a rank-#1 claim.
    re: /routerarena[^.\n]{0,40}(?:no\.?\s?1|rank\s*#?\s?1|#\s?1(?!\d))|#\s?1(?!\d)[^.\n]{0,40}routerarena/i,
  },
];

/** Lines that name their evidence artifact may carry numbers. */
const ARTIFACT_LINE =
  /benchmark-results\.json|\[artifact\]|\[external\]|\beval\/|providerConfig\.ts|provenance|benchmark_dataset/i;

/** Lines whose purpose is to disavow a claim may quote it. */
const DISCLAIMER_LINE =
  /have\s+been\s+removed|not\s+backed|no\s+longer|not\s+reproducible|are\s+not\s+published|claims?\s+that\s+appear|no\s+route[- ]decision|there\s+is\s+no|exposes\s+no|not\s+wired|no\s+longer\s+quoted|cannot\s+be\s+proven|deliberately\s+absent|never\s+claimed|author[- ]reported|not\s+a\s+verified|not\s+validated|not\s+accepted|not\s+an?\s+accepted|not\s+a\s+rank|invalid\s*\/?\s*withdrawn|withdrawn|malformed|superseded|rejected|closed\s+without\s+merge/i;

/**
 * The savings figure the committed benchmark artifact actually backs. A line
 * quoting only this number is allowed wherever the artifact is named nearby
 * (see artifactExempt).
 */
const ARTIFACT_BACKED_SAVINGS = new Set(['62.9']);

/**
 * Routing-rubric score-band rows (`| 90-100 | >70% savings | …`) define
 * scoring thresholds — they are criteria, not claims about A3M.
 */
const RUBRIC_BAND_ROW = /^\s*\|\s*(?:\d+\s*[-–]\s*\d+|<\s*\d+|>\s*\d+)\s*\|/;

/**
 * Upstream/third-party protocol paths documented in the provider catalogue.
 * They are endpoints of EXTERNAL provider APIs, not gateway routes.
 */
const UPSTREAM_PATHS = new Set([
  '/api/chat', // Ollama native protocol
  '/api/generate', // Ollama native protocol
  '/v1/messages', // Anthropic native protocol
  '/v1/text/chatcompletion_v2', // MiniMax native protocol
]);

/**
 * Provenance context: a match is exempt when its line, or the line
 * immediately before/after, names the artifact or disavows the claim
 * (provenance labels introduce multi-line sentences).
 */
function contextExempt(lines: string[], i: number): boolean {
  const window = [lines[i - 1], lines[i], lines[i + 1]].filter(Boolean);
  return window.some((l) => ARTIFACT_LINE.test(l) || DISCLAIMER_LINE.test(l));
}

// ------------------------------------------------------------
// File collection: every docs/** text file plus README.md
// ------------------------------------------------------------

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (['.md', '.txt', '.json', '.yaml', '.yml'].includes(extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

const docFiles = [
  ...collectFiles(join(REPO_ROOT, 'docs')),
  join(REPO_ROOT, 'README.md'),
];

/**
 * Public surfaces: everything a user or an AI index can reach outside the
 * docs tree. The gate must inspect these too — a claim that is withdrawn
 * from README.md but still present in llms.txt, a Hugging Face demo, the
 * post-install message or a marketing SVG is still a live claim.
 */
function collectByExt(dir: string, exts: string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectByExt(full, exts));
    } else if (exts.includes(extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

const PUBLIC_SURFACE_EXTENSIONS = [
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.py',
  '.js',
  '.mjs',
  '.sh',
  '.html',
  '.cast',
];

const PUBLIC_SURFACE_FILES: string[] = [
  ...collectByExt(join(REPO_ROOT, 'examples'), PUBLIC_SURFACE_EXTENSIONS),
  ...collectByExt(join(REPO_ROOT, 'demo'), PUBLIC_SURFACE_EXTENSIONS),
  ...collectByExt(join(REPO_ROOT, 'proxy'), PUBLIC_SURFACE_EXTENSIONS),
  join(REPO_ROOT, 'llms.txt'),
  join(REPO_ROOT, 'llms-full.txt'),
  join(REPO_ROOT, 'docs', 'llms.txt'),
  join(REPO_ROOT, 'docs', 'llms-full.txt'),
  join(REPO_ROOT, 'scripts', 'postinstall-nudge.js'),
  join(REPO_ROOT, 'sitemap.xml'),
].filter((f) => existsSync(f));

/**
 * Marketing SVGs. Assets carrying a withdrawal marker are historical
 * research kept for the record and are exempt; the rest are active surfaces.
 */
const SVG_FILES = existsSync(join(REPO_ROOT, 'assets'))
  ? readdirSync(join(REPO_ROOT, 'assets'))
      .filter((f) => f.endsWith('.svg'))
      .map((f) => join(REPO_ROOT, 'assets', f))
  : [];

function isWithdrawnAsset(file: string): boolean {
  return readFileSync(file, 'utf-8').includes('data-withdrawn="true"');
}

/**
 * Endpoint mentions are asserted for docs/** only (docs/*.md in the runbook,
 * extended to all docs subdirectory text files). README.md is scanned for
 * banned claims above but not here — its route table is owned elsewhere.
 */
const endpointFiles = collectFiles(join(REPO_ROOT, 'docs'));

// ------------------------------------------------------------
// Route table (parse the registration calls, not a hand-copied list)
// ------------------------------------------------------------

function registeredRoutes(): Set<string> {
  const routes = new Set<string>();
  for (const file of ['src/server/router.ts', 'src/server/proxyServer.ts']) {
    const src = readFileSync(join(REPO_ROOT, file), 'utf-8');
    // Only look at code lines — the files also carry registerRoute() usage
    // examples inside comments (e.g. `registerRoute('GET', /^\/path$/, ...)`).
    const codeLines = src
      .split('\n')
      .filter((l) => {
        const t = l.trimStart();
        return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
      })
      .join('\n');
    const re = new RegExp(String.raw`registerRoute\(\s*'(GET|POST)'\s*,\s*/\^(.*?)\$/`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(codeLines)) !== null) {
      // pattern group looks like "\/v1\/chat\/completions" — unescape it
      routes.add(`${m[1]} ${m[2].replace(/\\/g, '')}`);
    }
  }
  return routes;
}

/** Path-shaped tokens that could be endpoint mentions in markdown. */
const ENDPOINT_RE = /(?<![\w./-])\/(?:v1|health|metrics|api)(?:\/[\w.-]+)*\/?(?![\w.-])/g;
// A method followed by the bare root path, e.g. "served at `GET /`".
const ROOT_ROUTE_RE = /\b(GET|POST)\s+`?\/(?![/\w])/g;

describe('docs truthfulness: banned claims', () => {
  it('route table parses to the six real routes', () => {
    const routes = registeredRoutes();
    expect(routes).toEqual(
      new Set([
        'POST /v1/chat/completions',
        'POST /v1/completions',
        'POST /v1/embeddings',
        'GET /v1/models',
        'GET /health',
        'GET /metrics',
      ])
    );
  });

  it('no banned marketing claims in docs/** or README.md', () => {
    const violations: string[] = [];
    for (const file of docFiles) {
      const rel = relative(REPO_ROOT, file);
      const lines = readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, i) => {
        if (contextExempt(lines, i)) return;
        if (RUBRIC_BAND_ROW.test(line)) return;
        for (const { name, re } of BANNED_PATTERNS) {
          if (!re.test(line)) continue;
          // The artifact-backed savings number is allowed when its artifact
          // is named on the same line or adjacent lines.
          if (name === 'percent-savings') {
            const m = line.match(/\d{1,3}(?:\.\d+)?/);
            if (m && ARTIFACT_BACKED_SAVINGS.has(m[0])) continue;
          }
          violations.push(`${rel}:${i + 1} [${name}] ${line.trim().slice(0, 120)}`);
        }
      });
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });
});

describe('docs truthfulness: public surfaces', () => {
  function scanFiles(files: string[]): string[] {
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(REPO_ROOT, file);
      const lines = readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, i) => {
        if (contextExempt(lines, i)) return;
        if (RUBRIC_BAND_ROW.test(line)) return;
        for (const { name, re } of BANNED_PATTERNS) {
          if (!re.test(line)) continue;
          if (name === 'percent-savings') {
            const m = line.match(/\d{1,3}(?:\.\d+)?/);
            if (m && ARTIFACT_BACKED_SAVINGS.has(m[0])) continue;
          }
          violations.push(`${rel}:${i + 1} [${name}] ${line.trim().slice(0, 120)}`);
        }
      });
    }
    return violations;
  }

  it('no banned marketing claims in the public surfaces', () => {
    const violations = scanFiles(PUBLIC_SURFACE_FILES);
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('no banned marketing claims in the active marketing SVGs', () => {
    // Assets marked as withdrawn are historical research kept for the record;
    // they are exempt by design, and the exemption is asserted below.
    const active = SVG_FILES.filter((f) => !isWithdrawnAsset(f));
    const violations = scanFiles(active);
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('no banned marketing claims in the package metadata a user sees', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8'));
    const text = [pkg.description, (pkg.keywords ?? []).join(' ')].join('\n');
    const violations: string[] = [];
    for (const { name, re } of BANNED_PATTERNS) {
      if (re.test(text)) violations.push(`package.json [${name}]`);
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('the published llms copies match the authoritative files', () => {
    // The GitHub Pages site serves docs/, while llms.txt and llms-full.txt are
    // authored at the repository root. If the copies drift, the published
    // documentation says something different from the source of truth.
    expect(readFileSync(join(REPO_ROOT, 'docs', 'llms.txt'), 'utf-8')).toBe(
      readFileSync(join(REPO_ROOT, 'llms.txt'), 'utf-8')
    );
    expect(readFileSync(join(REPO_ROOT, 'docs', 'llms-full.txt'), 'utf-8')).toBe(
      readFileSync(join(REPO_ROOT, 'llms-full.txt'), 'utf-8')
    );
  });

  it('every sitemap URL is backed by a file in the published directory', () => {
    const sitemap = readFileSync(join(REPO_ROOT, 'sitemap.xml'), 'utf-8');
    const locs = [...sitemap.matchAll(/<ns0:loc>([^<]+)<\/ns0:loc>/g)].map((m) => m[1]);
    expect(locs.length).toBeGreaterThan(0);
    const base = 'https://das-rebel.github.io/a3m-router';
    const violations: string[] = [];
    for (const loc of locs) {
      if (!loc.startsWith(base)) continue; // external links are not page routes
      const route = loc.slice(base.length) || '/';
      const candidate = route === '/' ? 'docs/index.html' : join('docs', route);
      if (!existsSync(join(REPO_ROOT, candidate))) {
        violations.push(`${loc} -> ${candidate} does not exist`);
      }
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('the claim scan covers every public surface', () => {
    // Coverage is asserted, not assumed: a new public surface that nobody
    // scans must fail this test rather than silently escape the gate.
    const scanned = new Set(PUBLIC_SURFACE_FILES.map((f) => relative(REPO_ROOT, f)));
    const required = [
      'llms.txt',
      'llms-full.txt',
      'docs/llms.txt',
      'docs/llms-full.txt',
      'scripts/postinstall-nudge.js',
      'sitemap.xml',
      'examples/README.md',
      'examples/huggingface_space/README.md',
      'proxy/README.md',
    ];
    for (const rel of required) {
      expect(scanned.has(rel), `${rel} must be scanned for banned claims`).toBe(true);
    }
    // Every example, demo and proxy file is scanned, not a hand-picked list.
    for (const dir of ['examples', 'demo', 'proxy']) {
      const all = collectFiles(join(REPO_ROOT, dir)).map((f) => relative(REPO_ROOT, f));
      for (const rel of all) {
        expect(scanned.has(rel), `${rel} must be scanned for banned claims`).toBe(true);
      }
    }
    // And the marketing SVGs are covered, with only explicitly withdrawn
    // assets exempt.
    expect(SVG_FILES.length).toBeGreaterThan(0);
  });

  it('keeps withdrawn marketing assets clearly marked', () => {
    // An asset that carries withdrawn figures must say so on its face.
    for (const file of SVG_FILES) {
      const text = readFileSync(file, 'utf-8');
      const carriesWithdrawnClaim = BANNED_PATTERNS.some(({ re }) => re.test(text));
      if (!carriesWithdrawnClaim) continue;
      expect(
        text.includes('data-withdrawn="true"'),
        `${relative(REPO_ROOT, file)} carries a withdrawn claim and must be marked as withdrawn`
      ).toBe(true);
    }
  });
});

describe('docs truthfulness: endpoint mentions match the route table', () => {
  it('every endpoint path in docs/*.md exists in the registered route table', () => {
    const routes = registeredRoutes();
    const violations: string[] = [];
    for (const file of endpointFiles) {
      const rel = relative(REPO_ROOT, file);
      const lines = readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, i) => {
        if (DISCLAIMER_LINE.test(line)) return; // negated mentions are fine
        // Lines citing an external host describe that external service, not
        // the gateway (e.g. provider catalogue base URLs).
        if (/https?:\/\/(?!localhost|127\.0\.0\.1)/.test(line)) return;
        // A bare root path ("served at GET /") is also a route claim: the
        // gateway does not register a root route, so it must not be documented.
        for (const m of line.matchAll(ROOT_ROUTE_RE)) {
          const method = m[1].toUpperCase();
          if (!routes.has(`${method} /`)) {
            violations.push(
              `${rel}:${i + 1} endpoint "${method} /" is not in the route table`
            );
          }
        }
        for (const m of line.matchAll(ENDPOINT_RE)) {
          const path = m[0].replace(/\/$/, '') || '/';
          if (path === '/v1') continue; // base-path mention, not an endpoint
          if (UPSTREAM_PATHS.has(path)) continue; // third-party provider protocol
          const method = /\b(GET|POST)\b\s*(?:`)?$/i.test(line.slice(0, m.index!))
            ? line.slice(0, m.index!).match(/\b(GET|POST)\b\s*(?:`)?$/i)![1].toUpperCase()
            : null;
          const hit =
            (method && routes.has(`${method} ${path}`)) ||
            [...routes].some((r) => r.endsWith(` ${path}`));
          if (!hit) {
            violations.push(`${rel}:${i + 1} endpoint "${path}" is not in the route table`);
          }
        }
      });
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('every model="..." mode mentioned in the docs is handled by the server', () => {
    // A README that advertises a routing mode the gateway does not implement
    // is a false claim, so the modes are checked against the request path.
    const serverSrc = ['src/server/router.ts', 'src/server/proxyServer.ts', 'src/server/modelMapper.ts']
      .map((f) => readFileSync(join(REPO_ROOT, f), 'utf-8'))
      .join('\n');
    const violations: string[] = [];
    for (const file of endpointFiles) {
      const rel = relative(REPO_ROOT, file);
      const text = readFileSync(file, 'utf-8');
      for (const m of text.matchAll(/model="([^"]{1,40})"/g)) {
        const mode = m[1];
        if (!serverSrc.includes(`"${mode}"`) && !serverSrc.includes(`'${mode}'`)) {
          violations.push(`${rel}: model="${mode}" is not handled by the server`);
        }
      }
    }
    expect(violations, violations.join('\n')).toEqual([]);
  });

  it('the gate catches deliberately bad strings (sanity check)', () => {
    const bad = [
      'Saves 70-95% on your LLM bill',
      '92% cost savings with zero quality loss',
      'No. 1 LLM router on RouterArena',
      '550x cheaper than LiteLLM',
      '99.5% accuracy, production-verified',
      '$0.0768/1K queries',
      '10K+ downloads on npm',
    ];
    for (const s of bad) {
      const hit = BANNED_PATTERNS.some(({ re }) => re.test(s));
      expect(hit, `pattern list should catch: ${s}`).toBe(true);
    }
    // The root-route rule must fire on a dashboard-style claim and stay
    // quiet on real routes.
    expect(ROOT_ROUTE_RE.test('Dashboard — live view served at `GET /`')).toBe(true);
    expect(ROOT_ROUTE_RE.test('| GET | `/health` | Health |')).toBe(false);
    expect(ROOT_ROUTE_RE.test('POST /v1/chat/completions')).toBe(false);

    // And honest sentences stay clean:
    const good = [
      'The committed 200-query benchmark measured 62.9% cost savings vs all-premium routing (benchmark-results.json).',
      'Set A3M_PORT to change the listen port.',
      'There is no POST /v1/route; routing decisions are internal.',
      'Route 1 of the pipeline handles retries.',
      '| 90-100 | >70% savings | <$0.001/query |',
      'This claim cannot be proven from this repo, so it is never claimed.',
    ];
    for (const s of good) {
      const flagged = BANNED_PATTERNS.some(({ name, re }) => {
        if (!re.test(s)) return false;
        if (name === 'percent-savings') {
          const m = s.match(/\d{1,3}(?:\.\d+)?/);
          if (m && ARTIFACT_BACKED_SAVINGS.has(m[0])) return false;
        }
        return !(ARTIFACT_LINE.test(s) || DISCLAIMER_LINE.test(s) || RUBRIC_BAND_ROW.test(s));
      });
      expect(flagged, `honest sentence must not be flagged: ${s}`).toBe(false);
    }
  });
});
