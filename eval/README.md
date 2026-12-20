# Routing Evaluation Harness

This directory contains the reproducible evaluation system for A3M.

## Files

- `benchmark_dataset.jsonl`: frozen routing benchmark dataset
- `datasets/catalog.json`: dataset registry and slice metadata
- `datasets/slices/*.jsonl`: versioned slice datasets
- `thresholds.json`: minimum quality thresholds + max allowed regression
- `fault_injection_thresholds.json`: reliability gate threshold
- `golden_routes.json`: golden route snapshot (generated; see below)
- `golden_models.json`: pinned candidate fleet the snapshot was captured with
- `update_golden_routes.js`: snapshot regenerator (`npm run eval:golden:update`)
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
2. `eval:golden` — snapshot consistency gate (pinned, deterministic — see below)
3. `eval:faults` — reliability fault injection gate
4. `eval:shadow` — candidate-vs-primary divergence and projected cost delta (informational)
5. `eval:report` — consolidated markdown release summary

### How `eval:golden` works: pinned candidate fleet

`golden_routes.json` records the route chosen for every prompt in
`benchmark_dataset.jsonl` (model, provider type, detected domain, complexity).
Routing adapts to the provider fleet visible on the machine (cost percentiles,
budget cap and quality-gap scoring are computed from the fleet), so the check
pins the environment before it loads the router:

- **Pinned candidates** — `golden_models.json` defines the exact model list
  passed to `routeQuery(prompt, available_models)`, spanning the tiers the
  router chooses between (free/local, free/cli, free/api, cheap, mid,
  premium). All ids exist in the built-in catalogue in
  `src/providers/providerConfig.ts`.
- **Pinned fleet** — the check and the updater point `HOME` at a throwaway
  empty directory (so `~/.config/a3m-router/providers.json` can never merge
  into the fleet), zero out every built-in provider's API-key env var, then
  set a fixed dummy key for exactly the pinned providers. The keys are never
  used for network calls — credentials only gate fleet membership.
- **CI gate** — the `core-tests` job runs `npm run eval:golden` against the
  freshly built `dist/` as a hard gate; any route drift fails the job.

As a result the snapshot is byte-identical on every machine and regardless of
ambient API keys or user provider config.

### Re-baselining `eval:golden`

A change in routing behaviour requires an explicit re-baseline — do not
regenerate the snapshot to make a failing check pass:

```bash
npm run build             # the harness loads dist/index.js
npm run eval:golden:update
```

Review the diff to `golden_routes.json`, confirm every changed row is an
intended consequence of the routing change, and explain the re-baseline in
the PR/commit message. If a row changed for a reason you cannot attribute,
that is a routing regression — fix the router, not the snapshot.

## Updating Baseline

Only update `baselines/main.json` when routing behavior changes intentionally.

Suggested process:

1. Run `npm run eval:routing`
2. Review `eval/results/latest.json`
3. If changes are expected and desired, copy the new summary into `baselines/main.json`
4. Mention the reason in your PR/commit message
