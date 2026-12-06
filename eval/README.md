# Routing Evaluation Harness

This directory contains the reproducible evaluation system for A3M.

## Files

- `benchmark_dataset.jsonl`: frozen routing benchmark dataset
- `datasets/catalog.json`: dataset registry and slice metadata
- `datasets/slices/*.jsonl`: versioned slice datasets
- `thresholds.json`: minimum quality thresholds + max allowed regression
- `fault_injection_thresholds.json`: reliability gate threshold
- `golden_routes.json`: golden route snapshot
- `baselines/main.json`: baseline summary for `main` branch
- `run_eval.js`: routing evaluator + hard gate
- `check_golden_routes.js`: golden regression check
- `run_fault_injection.js`: retry/health fault scenarios
- `run_shadow_eval.js`: shadow routing comparison (informational)
- `generate_report.js`: markdown summary from eval result artifacts
- `experiments.jsonl`: append-only experiment registry (local artifact)
- `results/*.json`: generated run outputs (not committed)
- `results/report_latest.md`: generated markdown evidence report

## Run

```bash
npm run build      # the harness loads dist/index.js
npm run eval:all
```

`eval:all` includes:

1. `eval:routing` — hard gate for routing quality thresholds
2. `eval:golden` — snapshot consistency gate (see the caveat below)
3. `eval:faults` — reliability fault injection gate
4. `eval:shadow` — candidate-vs-primary divergence and projected cost delta (informational)
5. `eval:report` — consolidated markdown release summary

### Caveat: `eval:golden` is environment-dependent

`golden_routes.json` records the route chosen for every prompt in
`benchmark_dataset.jsonl` (model, provider type, detected domain, complexity).
Those values depend on the provider fleet that is visible on the machine
running the harness (which providers are configured, which local models exist),
so the snapshot only reproduces on the machine/environment it was captured on.

As of this commit the check **fails in this environment — and it also fails on
the pre-repair baseline commit `078d615`**, i.e. the snapshot was already stale
before the routing repair. It is therefore not a gate that CI or a release can
rely on today.

Do not regenerate the snapshot blindly: that would only re-encode the current
machine's fleet. Regenerate it deliberately, from a pinned provider
configuration, and record the environment in the commit that updates it.

## Updating Baseline

Only update `baselines/main.json` when routing behavior changes intentionally.

Suggested process:

1. Run `npm run eval:routing`
2. Review `eval/results/latest.json`
3. If changes are expected and desired, copy the new summary into `baselines/main.json`
4. Mention the reason in your PR/commit message
