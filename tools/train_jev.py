#!/usr/bin/env python3
"""
train_jev.py — train the OptionAttention System One router (numpy only, vectorized).

Reads data/jev-distill.jsonl (from tools/distill.mjs), trains:
  - choice head: provider option → calibrated probability   (cross-entropy)
  - score head:  context → complexity in [0,1]              (MSE + sigmoid)
  - noul head:   context+"question" → boolean prob          (CE, 2-way)

Architecture (must match src/routing/jev/optionAttention.ts):
  q_i  = tanh(Wq · meanPool(trigrams(option)) + bq)
  a_ij = softmax_j(q_i · E_j / sqrt(D))
  c_i  = Σ_j a_ij E_j
  s_i  = w · (q_i ⊙ c_i) + b          →  softmax(s/T) = probs

Tokenizer (hash, cap, normalisation) is loaded from src/routing/jev/tokenizer.json —
the SAME file the TypeScript inference side reads, so the two cannot drift.

Data partitions: distill.mjs writes a disjoint "split" field per row
(train / validation / test). Training uses ONLY split=="train". Validation is
used for temperature calibration; split=="test" is reported as held-out
teacher-agreement AFTER training and is never trained or tuned on.

EVALUATION HONESTY: the reported metric is agreement with the heuristic
teacher (advancedRouter.routeQuery) on a distillation corpus. That is NOT
evidence of routing quality — answer quality, actual provider cost and task
outcome are NOT measured by this harness. Do not interpret "test top-1" as
"JEV routes better than the heuristic router".

Weights safety: by default this script writes a CANDIDATE file
(jev-router-weights.candidate.json). The shipped
jev-router-weights.json is only overwritten with --promote.

Usage:
    python3 tools/train_jev.py [--epochs 200] [--dim 64] [--lr 0.5]
        [--data data/jev-distill.jsonl]
        [--out PATH]      # explicit candidate output path
        [--promote]       # REQUIRED to overwrite the shipped weights file
"""

import argparse
import json
import math
import os
import struct
import sys
import time

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOKENIZER_SPEC_PATH = os.path.join(ROOT, "src", "routing", "jev", "tokenizer.json")

with open(TOKENIZER_SPEC_PATH) as _f:
    SPEC = json.load(_f)

VOCAB = SPEC["vocab"]
CTX_CAP = SPEC["ctx_cap"]

SHIPPED_WEIGHTS = os.path.join(ROOT, "src", "routing", "jev", "weights", "jev-router-weights.json")
CANDIDATE_WEIGHTS = os.path.join(ROOT, "src", "routing", "jev", "weights", "jev-router-weights.candidate.json")


def trigram_hash(b0, b1, b2):
    h = SPEC["fnv_offset_basis"] & 0xFFFFFFFF
    for c in (b0 & 0xFF, b1 & 0xFF, b2 & 0xFF):
        h = ((h ^ c) * SPEC["fnv_prime"]) & 0xFFFFFFFF
    return h % VOCAB


def _utf16_units(text):
    """UTF-16 code units — matches JS String.prototype.charCodeAt semantics,
    including surrogate pairs for astral characters."""
    raw = (SPEC["pad_prefix"] + text + SPEC["pad_suffix"]).encode("utf-16-le")
    return struct.unpack("<%dH" % (len(raw) // 2), raw)


def tokenize(text, cap=None):
    if cap is None:
        cap = CTX_CAP
    units = _utf16_units(text)
    out = []
    for i in range(len(units) - 2):
        out.append(trigram_hash(units[i], units[i + 1], units[i + 2]))
        if len(out) >= cap:
            break
    fb = SPEC["empty_fallback_bytes"]
    return out or [trigram_hash(fb[0], fb[1], fb[2])]


def softmax(x, axis=-1):
    x = x - np.max(x, axis=axis, keepdims=True)
    e = np.exp(x)
    return e / np.maximum(e.sum(axis=axis, keepdims=True), 1e-9)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/jev-distill.jsonl")
    ap.add_argument("--out", default=None, help="candidate output path (default: alongside shipped weights)")
    ap.add_argument("--promote", action="store_true",
                    help="overwrite the SHIPPED weights file (otherwise writes the candidate file)")
    ap.add_argument("--epochs", type=int, default=200)
    ap.add_argument("--dim", type=int, default=64)
    ap.add_argument("--lr", type=float, default=0.5)
    args = ap.parse_args()

    if args.promote and args.out:
        sys.exit("--promote and --out are mutually exclusive")

    rows = []
    with open(args.data) as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    if not rows:
        sys.exit("no training rows — run tools/distill.mjs first")

    if any("split" not in r for r in rows):
        sys.exit("rows missing 'split' field — regenerate the corpus with tools/distill.mjs "
                 "(it emits disjoint train/validation/test partitions)")
    train_rows = [r for r in rows if r["split"] == "train"]
    val_rows = [r for r in rows if r["split"] == "validation"]
    test_rows = [r for r in rows if r["split"] == "test"]
    if not train_rows:
        sys.exit("no rows with split=='train' in " + args.data)
    print(f"rows train={len(train_rows)} validation={len(val_rows)} test={len(test_rows)}")

    rng = np.random.default_rng(42)
    D = args.dim
    lr = args.lr
    lr_c = args.lr          # choice path
    lr_s = 0.20             # score path

    emb = rng.normal(0, 0.40, (VOCAB, D))
    wq = rng.normal(0, 0.40, (D, D))
    bq = np.zeros(D)
    w = rng.normal(0, 1.2, D)
    b = np.zeros(1)
    ws = rng.normal(0, 0.30, D)
    bs = np.array([0.0])
    temperature = 1.0

    NQ = "requires code generation"
    nq_yes_tok = np.array(tokenize(NQ + " — yes"))
    nq_no_tok = np.array(tokenize(NQ + " — no"))

    labels = np.array([r["label"] for r in train_rows])
    complexity = np.array([r["complexity"] for r in train_rows])
    needs_code = np.array([1.0 if r["needs_code"] else 0.0 for r in train_rows])
    n = len(train_rows)

    ctx_tok = [np.array(tokenize(r["context"])) for r in train_rows]
    opt_tok = [[np.array(tokenize(o)) for o in r["options"]] for r in train_rows]
    opt_lens = np.array([[len(t) for t in orow] for orow in opt_tok], dtype=float)

    scale = 1.0 / math.sqrt(D)
    M = len(train_rows[0]["options"])

    def forward_choice_tokens(ctx_tokens, opt_tokens):
        E = emb[ctx_tokens]                              # (T, D)
        Ho = np.stack([emb[ot].mean(axis=0) for ot in opt_tokens])  # (M, D)
        Q = np.tanh(Ho @ wq.T + bq)                      # (M, D)
        S = (Q @ E.T) * scale                            # (M, T)
        A = softmax(S, axis=1)
        C = A @ E                                        # (M, D)
        scores = (Q * C) @ w + b[0]
        return E, Ho, Q, A, C, scores

    def forward_choice(i, opt_tokens):
        return forward_choice_tokens(ctx_tok[i], opt_tokens)

    def agreement(split_rows):
        """Top-1 agreement with the heuristic teacher on a split (no training)."""
        if not split_rows:
            return None
        correct = 0
        for r in split_rows:
            t = np.array(tokenize(r["context"]))
            ot = [np.array(tokenize(o)) for o in r["options"]]
            _, _, _, _, _, scores = forward_choice_tokens(t, ot)
            if int(np.argmax(scores)) == r["label"]:
                correct += 1
        return correct / len(split_rows)

    print(f"train rows={n} options={M} dim={D} epochs={args.epochs} lr={lr}")
    t_start = time.time()
    for epoch in range(args.epochs):
        ce = se = ne = 0.0
        correct = 0
        order = rng.permutation(n)
        for i in order:
            y = labels[i]
            E, Ho, Q, A, C, scores = forward_choice(i, opt_tok[i])
            probs = softmax(scores / temperature)
            ce += -math.log(max(probs[y], 1e-9))
            if int(np.argmax(probs)) == y:
                correct += 1

            # ---- backward (vectorized over options) ----
            ds = probs.copy()
            ds[y] -= 1.0
            ds /= temperature                              # (M,)

            w -= lr_c * ((Q * C) * ds[:, None]).sum(0)     # scoring vector
            b -= lr_c * 0.10 * ds.sum()

            dQ = ds[:, None] * (w * C) * (1 - Q * Q)       # (M, D)
            wq -= lr_c * 0.10 * dQ.T @ Ho
            bq -= lr_c * 0.10 * dQ.sum(0)
            dHo = dQ @ wq                                  # (M, D)

            # option-token embedding grads — one batched np.add.at per row
            flat_idx = np.concatenate([t for t in opt_tok[i]])
            flat_rep = np.concatenate([np.full(len(t), m) for m, t in enumerate(opt_tok[i])])
            vals = (dHo[flat_rep] / opt_lens[i][flat_rep, None])
            np.add.at(emb, flat_idx, -lr_c * 0.10 * vals)

            # context embedding grads: dE = A.T @ dC
            dC = ds[:, None] * (w * Q)                     # (M, D)
            dE = A.T @ dC                                  # (T, D)
            np.add.at(emb, ctx_tok[i], -lr_c * 0.10 * dE)

            # ---- score head ----
            p = E.mean(axis=0)
            z = float(ws @ p + bs[0])
            sig = 1 / (1 + math.exp(-z))
            se += (sig - complexity[i]) ** 2
            gz = (sig - complexity[i]) * sig * (1 - sig)
            ws -= lr_s * gz * p
            bs -= lr_s * gz * 0.10
            np.add.at(emb, ctx_tok[i], -lr_s * 0.05 * (gz * ws) / E.shape[0])

            # ---- noul head (every 4th epoch) ----
            if epoch % 4 == 0:
                yn = 0 if needs_code[i] > 0.5 else 1
                ntoks = [nq_yes_tok, nq_no_tok]
                Hn = np.stack([emb[ot].mean(axis=0) for ot in ntoks])
                Qn = np.tanh(Hn @ wq.T + bq)
                Sn = (Qn @ E.T) * scale
                An = softmax(Sn, axis=1)
                Cn = An @ E
                ns = (Qn * Cn) @ w + b[0]
                npr = softmax(ns)
                ne += -math.log(max(npr[yn], 1e-9))
                gn = npr.copy()
                gn[yn] -= 1.0
                dQn = gn[:, None] * (w * Cn) * (1 - Qn * Qn)
                wq -= lr_c * 0.05 * dQn.T @ Hn
                bq -= lr_c * 0.05 * dQn.sum(0)

        if epoch % 10 == 0 or epoch == args.epochs - 1:
            el = time.time() - t_start
            print(f"epoch {epoch:4d}  CE={ce/n:.4f} (chance={math.log(M):.3f})  "
                  f"SE={se/n:.5f}  NE={ne/n:.4f}  top1={correct/n:.3f}  [{el:.0f}s]")

    # ---------- final eval: training agreement vs held-out agreement ----------
    correct = 0
    for i in range(n):
        _, _, _, _, _, scores = forward_choice(i, opt_tok[i])
        if int(np.argmax(scores)) == labels[i]:
            correct += 1
    train_top1 = correct / n
    print(f"FINAL train top-1 (teacher agreement): {train_top1:.3f}")
    val_top1 = agreement(val_rows)
    test_top1 = agreement(test_rows)
    if val_top1 is not None:
        print(f"VALIDATION teacher agreement: {val_top1:.3f} (n={len(val_rows)})")
    if test_top1 is not None:
        print(f"HELD-OUT TEST teacher agreement: {test_top1:.3f} (n={len(test_rows)})")
    print("NOTE: these numbers measure agreement with the heuristic teacher on a "
          "distillation corpus, NOT routing quality. Answer quality, actual provider "
          "cost and task outcome are NOT measured by this harness.")

    # ---------- temperature calibration on VALIDATION data only ----------
    cal_rows = val_rows if val_rows else train_rows
    if not val_rows:
        print("WARNING: no validation split rows — calibrating on TRAIN data (not ideal).")
    gaps = []
    for r in cal_rows:
        t = np.array(tokenize(r["context"]))
        ot = [np.array(tokenize(o)) for o in r["options"]]
        _, _, _, _, _, scores = forward_choice_tokens(t, ot)
        srt = np.sort(scores)[::-1]
        gaps.append(srt[0] - srt[1])
    mean_gap = float(np.mean(gaps)) if gaps else 1.0
    temperature = max(0.25, min(4.0, mean_gap))
    print(f"calibrated temperature (fit on {'validation' if val_rows else 'train'}): {temperature:.3f}")

    out_path = SHIPPED_WEIGHTS if args.promote else (args.out or CANDIDATE_WEIGHTS)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    weights = {
        "emb": emb.tolist(), "wq": wq.tolist(), "bq": bq.tolist(),
        "w": w.tolist(), "b": b.tolist(),
        "ws": ws.tolist(), "bs": bs.tolist(),
        "temperature": temperature, "dim": D,
    }
    with open(out_path, "w") as f:
        json.dump(weights, f)
    print(f"wrote {out_path} ({os.path.getsize(out_path)/1024:.0f} KB)"
          + ("  [PROMOTED — shipped weights overwritten]" if args.promote else "  [candidate — run with --promote to ship]"))

if __name__ == "__main__":
    main()
