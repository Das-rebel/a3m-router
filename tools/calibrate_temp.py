#!/usr/bin/env python3
"""
calibrate_temp.py — post-train temperature calibration + weight rounding.

Binary-searches temperature so mean(top_prob) on the corpus ≈ TARGET
(slightly below accuracy → honest calibration), then rounds all floats to
4 decimals (≈2× smaller JSON).

CALIBRATION HYGIENE:
  - Fits on the VALIDATION split only. --split is explicit and REQUIRED;
    the default is "validation" and split=="test" is REFUSED (the held-out
    test partition must never influence any fitted parameter).
  - Reports accuracy, Brier score and expected calibration error (ECE,
    10 equal-width bins) on the calibration split.

WEIGHTS SAFETY:
  - Writes a CANDIDATE file (jev-router-weights.candidate.json) by default.
    Overwriting the shipped jev-router-weights.json requires --promote.

Usage:
    python3 tools/calibrate_temp.py [--target 0.90]
        [--data data/jev-distill.jsonl]
        [--weights PATH]   # weights to calibrate (default: shipped, read-only)
        [--out PATH]       # output path (default: candidate file)
        [--promote]        # REQUIRED to overwrite the shipped weights file
        [--split validation]   # calibration split; "test" is refused
"""

import argparse
import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
from train_jev import tokenize, softmax, SHIPPED_WEIGHTS, CANDIDATE_WEIGHTS  # reuse exact tokenizer


def brier_score(probs_matrix, labels):
    """Mean squared error between predicted top-1 (one-hot) probability and outcome."""
    n, m = probs_matrix.shape
    onehot = np.zeros((n, m))
    onehot[np.arange(n), labels] = 1.0
    return float(np.mean(np.sum((probs_matrix - onehot) ** 2, axis=1)))


def expected_calibration_error(probs_matrix, labels, n_bins=10):
    """ECE over equal-width confidence bins on the top-1 probability."""
    confidences = probs_matrix.max(axis=1)
    predictions = probs_matrix.argmax(axis=1)
    correct = (predictions == labels).astype(float)
    ece = 0.0
    for i in range(n_bins):
        lo, hi = i / n_bins, (i + 1) / n_bins
        mask = (confidences > lo) & (confidences <= hi) if i > 0 else (confidences >= lo) & (confidences <= hi)
        if mask.sum() == 0:
            continue
        ece += mask.mean() * abs(correct[mask].mean() - confidences[mask].mean())
    return float(ece)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/jev-distill.jsonl")
    ap.add_argument("--weights", default=SHIPPED_WEIGHTS,
                    help="weights file to calibrate (default: shipped — read only)")
    ap.add_argument("--out", default=None, help="output path (default: candidate file)")
    ap.add_argument("--promote", action="store_true",
                    help="overwrite the SHIPPED weights file (otherwise writes the candidate file)")
    ap.add_argument("--target", type=float, default=0.90)
    ap.add_argument("--split", default="validation", choices=["validation", "train"],
                    help="calibration split (default validation; 'test' is refused)")
    args = ap.parse_args()

    if args.promote and args.out:
        sys.exit("--promote and --out are mutually exclusive")

    rows = [json.loads(l) for l in open(args.data) if l.strip()]
    if any("split" not in r for r in rows):
        sys.exit("rows missing 'split' field — regenerate the corpus with tools/distill.mjs")

    cal_rows = [r for r in rows if r["split"] == args.split]
    if not cal_rows:
        sys.exit(f"no rows with split=='{args.split}' in {args.data}")

    with open(args.weights) as f:
        W = json.load(f)
    emb = np.array(W["emb"]); wq = np.array(W["wq"]); bq = np.array(W["bq"])
    w = np.array(W["w"]); b = np.array(W["b"]); D = W["dim"]
    scale = 1.0 / math.sqrt(D)

    ctx_tok = [np.array(tokenize(r["context"])) for r in cal_rows]
    labels = np.array([r["label"] for r in cal_rows])

    # precompute all scores once (temperature-independent)
    all_scores = []
    for i, r in enumerate(cal_rows):
        E = emb[ctx_tok[i]]
        Ho = np.stack([emb[np.array(tokenize(o))].mean(axis=0) for o in r["options"]])
        Q = np.tanh(Ho @ wq.T + bq)
        A = softmax((Q @ E.T) * scale, axis=1)
        C = A @ E
        all_scores.append((Q * C) @ w + b[0])
    acc = float(np.mean([int(np.argmax(s)) == y for s, y in zip(all_scores, labels)]))
    print(f"split={args.split}  n={len(cal_rows)}  top-1 teacher agreement (T=1): {acc:.3f}")

    def probs_at(T):
        return np.stack([softmax(s / T) for s in all_scores])

    def mean_top_prob(T):
        return float(probs_at(T).max(axis=1).mean())

    def report(T, tag):
        P = probs_at(T)
        br = brier_score(P, labels)
        ece = expected_calibration_error(P, labels)
        print(f"{tag}: T={T:.4f}  mean top-prob={P.max(axis=1).mean():.3f}  "
              f"top-1={float((P.argmax(axis=1) == labels).mean()):.3f}  "
              f"brier={br:.4f}  ECE(10 bins)={ece:.4f}")
        return br, ece

    lo, hi = 0.1, 8.0
    for _ in range(40):
        mid = (lo + hi) / 2
        if mean_top_prob(mid) > args.target:
            lo = mid   # too confident → raise T
        else:
            hi = mid
    T = (lo + hi) / 2
    report(1.0, "before calibration")
    br, ece = report(T, "after calibration ")
    print(f"target mean top-prob {args.target} → calibrated temperature {T:.4f}")

    if args.promote:
        out_path = SHIPPED_WEIGHTS
    else:
        out_path = args.out or CANDIDATE_WEIGHTS

    # round to shrink file
    W["emb"] = np.round(emb, 4).tolist()
    W["wq"] = np.round(wq, 4).tolist()
    W["bq"] = np.round(bq, 4).tolist()
    W["w"] = np.round(w, 4).tolist()
    W["b"] = np.round(b, 4).tolist()
    W["ws"] = np.round(np.array(W["ws"]), 4).tolist()
    W["bs"] = np.round(np.array(W["bs"]), 4).tolist()
    W["temperature"] = round(T, 4)

    with open(out_path, "w") as f:
        json.dump(W, f)
    print(f"wrote {out_path} ({os.path.getsize(out_path)/1024:.0f} KB)"
          + ("  [PROMOTED — shipped weights overwritten]" if args.promote else "  [candidate — run with --promote to ship]"))

if __name__ == "__main__":
    main()
