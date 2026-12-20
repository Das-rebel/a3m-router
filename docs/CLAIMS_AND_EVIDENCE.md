# Claims and Evidence

This file maps product claims to reproducible evidence in-repo.

## Routing correctness and stability

- Claim: routing behavior is stable across releases.
- Evidence:
  - `eval/benchmark_dataset.jsonl`
  - `eval/golden_routes.json`
  - `node eval/check_golden_routes.js` (after `npm run build`; the runner imports `dist/index.js`)

## Routing quality thresholds

- Claim: routing meets minimum quality bars for complexity/flags/domain/provider type.
- Evidence:
  - `eval/thresholds.json`
  - `eval/run_eval.js`
  - `node eval/run_eval.js` (after `npm run build`)
  - Output artifact: `eval/results/latest.json`

## Reliability under failure

- Claim: retry/circuit-breaker/fallback logic works under failure scenarios.
- Evidence:
  - `eval/run_fault_injection.js`
  - `eval/fault_injection_thresholds.json`
  - `node eval/run_fault_injection.js` (after `npm run build`)
  - Output artifact: `eval/results/fault_injection_latest.json`

## Routing decision latency

- Claim: the README quotes a routing-decision latency (median/p95 per request for
  `model="auto"`; `model="jev-auto"` is a deprecated alias).
- Evidence:
  - `eval/measure_latency.js` — measures the routing decision only (`routeQuery` /
    `routeQuery`) over `eval/benchmark_dataset.jsonl`; no network, no provider calls.
  - `npm run eval:latency` (after `npm run build`; the runner imports `dist/index.js`)
  - Output artifact: `benchmark-results-latency.json`
  - Caveat: timings are machine- and run-specific measurements, not guarantees.
    Regenerating on different hardware or under different load will produce different
    numbers; the README quotes the committed artifact's values with that qualifier.
  - Guard: `tests/eval/latencyArtifact.test.ts` fails if the README quotes a latency
    number that the artifact does not contain.

## Test coverage enforcement

- Claim: changes are tested in CI before merge.
- Evidence:
  - `.github/workflows/ci.yml`
  - Includes:
    - `npx vitest run tests/`
    - `node eval/run_eval.js` (after `npm run build`)
    - `node eval/check_golden_routes.js` (after `npm run build`; the runner imports `dist/index.js`)
    - `node eval/run_fault_injection.js` (after `npm run build`)
    - `node eval/run_shadow_eval.js`
    - Python package import smoke test (see the `python-tests` job)

## Baseline governance

- Baseline file:
  - `eval/baselines/main.json`
- Rule:
  - Update baseline only when behavior change is intentional.
  - PR must explain what changed and why.

## Experiment traceability

- Claim: evaluation outcomes are auditable over time.
- Evidence:
  - `eval/lib/experiment_registry.js`
  - `eval/experiments.jsonl` (local append-only run log)
  - each eval runner appends run metadata + decision.
