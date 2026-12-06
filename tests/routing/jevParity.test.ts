/**
 * JEV P1-C parity & reproducibility tests.
 *
 * Covers:
 *   1. Tokenizer parity: Python trainer (tools/train_jev.py) vs TS inference
 *      (src/routing/jev/optionAttention.ts) must agree on tokens, hashes and
 *      cap — both read the single source of truth
 *      src/routing/jev/tokenizer.json.
 *   2. Seeded reproducibility: same seed → identical corpus, different seed →
 *      different corpus (tools/distill.mjs).
 *   3. Partition disjointness: train/validation/test splits never share a
 *      paraphrase family or an exact context string.
 *   4. Weights safety: training/calibration scripts never modify the shipped
 *      weights file unless --promote is passed; they write a candidate file.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { fileURLToPath } from "url";
import { tokenize, VOCAB, CTX_CAP, TOKENIZER_SPEC } from "../../src/routing/jev/optionAttention";
import {
  buildCorpus,
  makeRng,
  assignSplit,
  TEMPLATES,
  CORPUS_VERSION,
  corpusFingerprint,
} from "../../tools/distill.mjs";

const REPO = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const SPEC_PATH = path.join(REPO, "src", "routing", "jev", "tokenizer.json");
const SHIPPED_WEIGHTS = path.join(REPO, "src", "routing", "jev", "weights", "jev-router-weights.json");

const hasPython = spawnSync("python3", ["-c", "print(1)"], { encoding: "utf8" }).status === 0;
const hasNumpy = hasPython && spawnSync("python3", ["-c", "import numpy"], { encoding: "utf8" }).status === 0;

// ---------------------------------------------------------------------------
// Pure-Python reference tokenizer (no numpy) — mirrors tools/train_jev.py and
// reads the SAME spec file the TS side imports.
// ---------------------------------------------------------------------------
const PY_REFERENCE = `
import json, struct, sys
spec = json.load(open(sys.argv[1]))
V = spec["vocab"]; CAP = spec["ctx_cap"]
def th(b0, b1, b2):
    h = spec["fnv_offset_basis"] & 0xFFFFFFFF
    for c in (b0 & 0xFF, b1 & 0xFF, b2 & 0xFF):
        h = ((h ^ c) * spec["fnv_prime"]) & 0xFFFFFFFF
    return h % V
def tokenize(text):
    raw = (spec["pad_prefix"] + text + spec["pad_suffix"]).encode("utf-16-le")
    units = struct.unpack("<%dH" % (len(raw) // 2), raw)
    out = []
    for i in range(len(units) - 2):
        out.append(th(units[i], units[i + 1], units[i + 2]))
        if len(out) >= CAP:
            break
    fb = spec["empty_fallback_bytes"]
    return out or [th(fb[0], fb[1], fb[2])]
texts = json.loads(sys.argv[2])
print(json.dumps([tokenize(t) for t in texts]))
`;

function pyReferenceTokens(texts: string[]): number[][] {
  const r = spawnSync("python3", ["-I", "-c", PY_REFERENCE, SPEC_PATH, JSON.stringify(texts)], {
    encoding: "utf8",
    cwd: REPO,
  });
  if (r.status !== 0) throw new Error(`python reference tokenizer failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim());
}

/** Run the REAL trainer tokenizer (imports numpy). */
function pyTrainerTokens(texts: string[]): { tokens: number[][]; vocab: number; ctxCap: number } {
  const code = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(REPO, "tools"))})
from train_jev import tokenize, VOCAB, CTX_CAP
print(json.dumps({"tokens": [tokenize(t) for t in json.loads(sys.argv[1])], "vocab": VOCAB, "ctx_cap": CTX_CAP}))
`;
  const r = spawnSync("python3", ["-I", "-c", code, JSON.stringify(texts)], { encoding: "utf8", cwd: REPO });
  if (r.status !== 0) throw new Error(`train_jev tokenize probe failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim());
}

describe("tokenizer parity (Python trainer vs TS inference)", () => {
  const texts = [
    "hi",
    "write a python function to reverse a linked list",
    "traduce esta frase al español — be brief",
    " übersetze diesen Satz ins Deutsche",
    "", // empty → fallback trigram
    "hello \u{1F389} world", // astral char: UTF-16 surrogate pair on BOTH sides
    "policy considerations ".repeat(80), // exercises the cap
  ];

  it.skipIf(!hasPython)("TS tokenizer cap/vocab come from the shared tokenizer.json", () => {
    expect(TOKENIZER_SPEC.ctx_cap).toBe(CTX_CAP);
    expect(TOKENIZER_SPEC.vocab).toBe(VOCAB);
    expect(VOCAB).toBe(2048);
    expect(CTX_CAP).toBe(160);
  });

  it.skipIf(!hasPython)("pure-python reference agrees with TS: same tokens, hashes, cap", () => {
    const py = pyReferenceTokens(texts);
    const ts = texts.map(tokenize);
    expect(py.length).toBe(ts.length);
    for (let i = 0; i < texts.length; i++) {
      expect(py[i]).toEqual(ts[i]);
    }
    // cap: a very long text yields exactly CTX_CAP tokens
    expect(ts[ts.length - 1]).toHaveLength(CTX_CAP);
  });

  it.skipIf(!hasNumpy)("the REAL train_jev.py tokenizer agrees with TS", () => {
    const t = pyTrainerTokens(texts);
    const ts = texts.map(tokenize);
    expect(t.vocab).toBe(VOCAB);
    expect(t.ctx_cap).toBe(CTX_CAP);
    for (let i = 0; i < texts.length; i++) {
      expect(t.tokens[i]).toEqual(ts[i]);
    }
  });
});

describe("distillation reproducibility (seeded PRNG)", () => {
  it("same seed → byte-identical corpus; different seed → different corpus", () => {
    const a = buildCorpus(makeRng(42));
    const b = buildCorpus(makeRng(42));
    const c = buildCorpus(makeRng(43));
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toEqual(JSON.stringify(c));
    expect(a.length).toBeGreaterThan(0);
  });

  it("split assignment is a pure function of the family", () => {
    for (const f of ["design a distributed rate limiter for 10k rps across regions", "hi", "bench:something"]) {
      expect(assignSplit(f)).toBe(assignSplit(f));
      expect(["train", "validation", "test"]).toContain(assignSplit(f));
    }
  });

  it("corpus fingerprint tracks the corpus definition", () => {
    // deterministic within a process and stable across runs
    expect(corpusFingerprint()).toBe(corpusFingerprint());
    expect(typeof CORPUS_VERSION).toBe("number");
  });
});

describe("partition disjointness (train/validation/test)", () => {
  // Dedupe exactly as distill.mjs main() does (Map: context → family).
  function dedupedCorpus() {
    const seen = new Map<string, string>();
    for (const { context, family } of buildCorpus(makeRng(42))) {
      if (!seen.has(context)) seen.set(context, family);
    }
    return seen;
  }

  it("every paraphrase family lands in exactly ONE split (no leakage)", () => {
    const seen = dedupedCorpus();
    const familySplit = new Map<string, string>();
    for (const [, family] of seen) {
      const s = assignSplit(family);
      const prev = familySplit.get(family);
      if (prev !== undefined) expect(prev).toBe(s);
      familySplit.set(family, s);
    }
    // every template family is represented
    const templateFamilies = TEMPLATES.flat();
    for (const f of templateFamilies) {
      expect(familySplit.has(f)).toBe(true);
    }
  });

  it("no exact context string appears in two different splits", () => {
    const seen = dedupedCorpus();
    const bySplit: Record<string, Set<string>> = { train: new Set(), validation: new Set(), test: new Set() };
    for (const [context, family] of seen) {
      bySplit[assignSplit(family)].add(context);
    }
    for (const c of bySplit.train) {
      expect(bySplit.validation.has(c)).toBe(false);
      expect(bySplit.test.has(c)).toBe(false);
    }
    for (const c of bySplit.validation) {
      expect(bySplit.test.has(c)).toBe(false);
    }
  });

  it("all three partitions are non-empty for the default corpus", () => {
    const seen = dedupedCorpus();
    const counts = { train: 0, validation: 0, test: 0 };
    for (const [, family] of seen) counts[assignSplit(family)]++;
    expect(counts.train).toBeGreaterThan(0);
    expect(counts.validation).toBeGreaterThan(0);
    expect(counts.test).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Weights safety — training/calibration scripts must NOT touch the shipped
// weights file without --promote.
// ---------------------------------------------------------------------------
describe.skipIf(!hasNumpy)("weights safety (shipped artifact untouched)", () => {
  let workDir: string;
  let fixturePath: string;
  let shippedBefore: Buffer;

  function fixtureRow(context: string, label: number, split: string) {
    return {
      context,
      label,
      complexity: 0.4,
      needs_code: label === 1,
      options: [
        "m1 provider:p type:api strengths:code quality:0.8 cost:0.0010",
        "m2 provider:q type:api strengths:math quality:0.9 cost:0.0020",
        "m3 provider:r type:local strengths:cheap quality:0.5 cost:0.0000",
      ],
      family: context,
      split,
    };
  }

  beforeAll(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "jev-p1c-"));
    fixturePath = path.join(workDir, "fixture.jsonl");
    const rows = [
      fixtureRow("write a python function", 0, "train"),
      fixtureRow("solve this eigenvalue problem", 1, "train"),
      fixtureRow("design a distributed rate limiter", 1, "train"),
      fixtureRow("hello there", 2, "train"),
      fixtureRow("translate to japanese", 2, "validation"),
      fixtureRow("write a haiku about the sea", 0, "validation"),
      fixtureRow("penetration test plan for a web app", 1, "test"),
      fixtureRow("css center a div", 0, "test"),
    ];
    writeFileSync(fixturePath, rows.map((r) => JSON.stringify(r)).join("\n"));
    shippedBefore = readFileSync(SHIPPED_WEIGHTS);
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
    const shippedAfter = readFileSync(SHIPPED_WEIGHTS);
    if (!shippedAfter.equals(shippedBefore)) {
      throw new Error("shipped weights were modified during tests — restore from git");
    }
  });

  function run(cmd: string, args: string[]) {
    return spawnSync("python3", ["-I", cmd, ...args], { encoding: "utf8", cwd: REPO, timeout: 120_000 });
  }

  it("trainer defaults write a CANDIDATE file, never the shipped one", () => {
    expect(existsSync(SHIPPED_WEIGHTS)).toBe(true);
    // Default output path must be a candidate file, not the shipped artifact.
    const probe = spawnSync(
      "python3",
      ["-I", "-c",
        `import sys; sys.path.insert(0, ${JSON.stringify(path.join(REPO, "tools"))});
import train_jev
print(train_jev.SHIPPED_WEIGHTS)
print(train_jev.CANDIDATE_WEIGHTS)`],
      { encoding: "utf8", cwd: REPO }
    );
    expect(probe.status).toBe(0);
    const [shipped, candidate] = probe.stdout.trim().split("\n");
    expect(shipped).toBe(SHIPPED_WEIGHTS);
    expect(candidate).not.toBe(SHIPPED_WEIGHTS);
    expect(candidate).toContain("jev-router-weights.candidate.json");

    const r = run(path.join(REPO, "tools", "train_jev.py"), [
      "--data", fixturePath, "--epochs", "2", "--dim", "16", "--out", path.join(workDir, "cand.json"),
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("candidate");
    expect(r.stdout).toContain("HELD-OUT TEST teacher agreement");
    expect(existsSync(path.join(workDir, "cand.json"))).toBe(true);
    expect(readFileSync(SHIPPED_WEIGHTS).equals(shippedBefore)).toBe(true);
  });

  it("trainer refuses data without a split field", () => {
    const legacy = path.join(workDir, "legacy.jsonl");
    writeFileSync(legacy, JSON.stringify({ context: "x", label: 0, complexity: 0.3, needs_code: false, options: ["a", "b"] }));
    const r = run(path.join(REPO, "tools", "train_jev.py"), ["--data", legacy, "--epochs", "1", "--dim", "16"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("split");
  });

  it("calibration runs on validation and REFUSES the held-out test split", () => {
    const cand = path.join(workDir, "cand.json");
    const out = path.join(workDir, "calibrated.json");

    const ok = run(path.join(REPO, "tools", "calibrate_temp.py"), [
      "--data", fixturePath, "--weights", cand, "--split", "validation", "--out", out,
    ]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("split=validation");
    expect(ok.stdout).toContain("brier=");
    expect(ok.stdout).toContain("ECE");
    expect(ok.stdout).toContain("candidate");
    expect(existsSync(out)).toBe(true);

    // held-out test split must be refused
    const refused = run(path.join(REPO, "tools", "calibrate_temp.py"), [
      "--data", fixturePath, "--weights", cand, "--split", "test", "--out", out,
    ]);
    expect(refused.status).not.toBe(0);
    expect(readFileSync(SHIPPED_WEIGHTS).equals(shippedBefore)).toBe(true);
  });
});
