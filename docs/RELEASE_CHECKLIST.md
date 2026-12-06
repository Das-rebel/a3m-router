# Release Checklist

Use this checklist before tagging a release.

## Mandatory quality gates

- [ ] `npx vitest run tests/` passes
- [ ] `python3 -m pytest tests/python -q` passes
- [ ] `node eval/run_eval.js` passes (after `npm run build`)
- [ ] `node eval/check_golden_routes.js` passes
- [ ] `node eval/run_fault_injection.js` passes
- [ ] `node eval/generate_report.js` produces the summary

## Evidence artifacts reviewed

- [ ] `eval/results/latest.json` reviewed for routing summary
- [ ] `eval/results/fault_injection_latest.json` reviewed for reliability scenarios
- [ ] `eval/results/shadow_latest.json` reviewed for divergence/cost deltas
- [ ] `eval/results/report_latest.md` attached to release review
- [ ] Any baseline change in `eval/baselines/main.json` is intentional and explained

## Documentation consistency

- [ ] `docs/ENGINEERING_SPEC.md` reflects current behavior
- [ ] `docs/CLAIMS_AND_EVIDENCE.md` mappings are still valid
- [ ] Public claims do not exceed available evidence

## Release hygiene

- [ ] Version bump completed
- [ ] Changelog updated
- [ ] CI green on release commit
