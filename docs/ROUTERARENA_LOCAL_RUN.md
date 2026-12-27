# RouterArena local prediction run (A3M legacy selector)

Date: 2026-12-27
Status: **prediction files generated and validated locally. No paid model inference was run. No official RouterArena evaluation/rank result exists.**

## Environment
- RouterArena upstream worktree: `/tmp/ra-upstream-sub10` (detached worktree of `/Users/Subho/RouterArena`, remote `routeworks`, branch `main`)
- RouterArena commit: `00cb25a470165b846a24bf3f2112d22dfc5758ce` (2026-11-16)
  (The older local fork checkout at `/Users/Subho/RouterArena` predates `model_cost/model_profiles.yaml`.)
- A3M repository: `/Users/Subho/a3m-router` at `3f771eb` (this branch)
- A3M isolated selection-only home: `/tmp/a3m-ra-home` (dummy API keys, unreachable base URL, prices pinned to RouterArena's `model_cost/model_profiles.yaml`; no real provider calls)
- Datasets used (RouterArena):
  - `sub_10`: 809 rows (HF `data/sub_10-00000-of-00001.parquet`, global indices joined to local `dataset/router_data.json` `prompt_formatted`)
  - `full`: 8,400 rows (`dataset/router_data.json`)
  - `robustness`: 420 rows (`dataset/router_robustness.json`)

## Candidate cohort (4 models, version `unknown` in A3M identity)
| RouterArena model | A3M model key | Canonical candidate id | USD / 1M input | USD / 1M output |
|---|---|---|---:|---:|
| `openai/gpt-oss-120b` | `cerebras/gpt-oss-120b` | `cerebras/gpt-oss-120b@unknown` | 0.115 | 0.51 |
| `google/gemini-2.5-flash` | `google/gemini-2.5-flash` | `google/gemini-2.5-flash@unknown` | 0.3 | 2.5 |
| `MiniMax-M3` | `minimax/MiniMax-M3` | `minimax/MiniMax-M3@unknown` | 0.3 | 1.2 |
| `gpt-oss-20b` | `openai/gpt-oss-20b` | `groq/openai/gpt-oss-20b@unknown` | 0.04 | 0.15 |

Pinned manifest (built with `benchmarks/routerarena/build_manifest.py --as-of 2026-12-27`, source pinned to the RouterArena commit):
SHA-256 `a1c158054789f2ba6a403af164adc02eb1935bce14143c2ae1ae09a4647c2827`.

## Commands run (in `/tmp/ra-upstream-sub10`)
```
HOME=/tmp/a3m-ra-home python3 router_inference/generate_prediction_file.py a3m-router sub_10 --no-optimality
HOME=/tmp/a3m-ra-home python3 router_inference/generate_prediction_file.py a3m-router full --no-optimality
HOME=/tmp/a3m-ra-home python3 router_inference/generate_prediction_file.py a3m-router robustness

HOME=/tmp/a3m-ra-home python3 router_inference/check_config_prediction_files.py a3m-router sub_10
HOME=/tmp/a3m-ra-home python3 router_inference/check_config_prediction_files.py a3m-router full
HOME=/tmp/a3m-ra-home python3 router_inference/check_config_prediction_files.py a3m-router robustness
```
Results: each validator printed `ALL CHECKS PASSED for 'a3m-router'` (exit 0).

## Prediction files (local only — NOT committed to A3M; they contain RouterArena prompts)
| Split | Entries | SHA-256 | Distribution |
|---|---:|---|---|
| sub_10 | 809 | `e32a5834ae976e3135aec94fbf9c813bb86ab971cd908862f33e462cc2efc697` | MiniMax-M3 763, gpt-oss-20b 26, google/gemini-2.5-flash 20, openai/gpt-oss-120b 0 |
| full | 8,400 | `43f5c3ef131ecaec4378701cd514bfdaa402c9c416ae0dad0cbab80b3ffae597` | MiniMax-M3 7,995, google/gemini-2.5-flash 209, gpt-oss-20b 196, openai/gpt-oss-120b 0 |
| robustness | 420 | `36a26fa1944eb2412c82145b67a179000d0f50ae9992f317bfdf3bb0c48f976f` | MiniMax-M3 392, gpt-oss-20b 22, google/gemini-2.5-flash 6, openai/gpt-oss-120b 0 |

- Determinism checked on `sub_10`: two consecutive runs produced byte-identical output (same SHA-256).
- `openai/gpt-oss-120b` was never selected by the legacy stateless selector; the other three were.
- This evaluates A3M's **legacy stateless selector** only (the memory challenger is shadow-only and was not evaluated here).

## Estimated inference cost for the official RouterArena stage
Input tokens estimated as `ceil(len(prompt_formatted)/4)` per task (real tokenizers vary). Prices from RouterArena `model_cost/model_cost.json`. Output tokens assumed per column.

| Split | Est. input tokens (total / mean / max) | Output=256 | Output=512 | Output=2048 (RouterArena max_tokens) |
|---|---|---:|---:|---:|
| sub_10 | 196,839 / 243.3 / 2,501 | $0.3069 | $0.5551 | $2.0442 |
| full | 2,110,708 / 251.3 / 2,501 | $3.2277 | $5.8251 | $21.4092 |
| robustness | 101,862 / 242.5 / 2,401 | $0.1554 | $0.2805 | $1.0312 |

Reference: running all four candidates on every `sub_10` task at 512 output tokens would be about $1.9546.

These are estimates, not billing: RouterArena's actual cost comes from real token usage and `model_cost.json` during evaluation.

## Licences and commit provenance

- **Licences (corrected):** RouterArena repository code is **Apache-2.0**; the RouterArena
  dataset is **CC-BY-4.0**. Individual questions may remain subject to their original
  source-dataset terms.
The benchmark envelope now records `repositoryLicense: "Apache-2.0"`
  and `datasetLicense: "CC-BY-4.0"` (previously an ambiguous `MIT` value was wrong).
- **Commit provenance:** the routing decisions were produced with A3M
  `3f771eb` (the selector/adapter code; `git diff 3f771eb..HEAD` for
  `src/benchmark/routerArenaAdapter.ts`, `benchmarks/routerarena/*.py` and
  `scripts/routerarena_bridge.mjs` is empty).
The `BenchmarkRun` envelope is generated by a later commit that only added
  benchmark contracts/metadata.
The envelope records `a3mCommit`/`selectorCommit` = `3f771eb` and a separate
  `envelopeCommit` for the commit that generated the envelope.

## Local artifact locations (not in the A3M repo)
`/Users/Subho/RouterArena/a3m_submission/`:
- `sub_10/a3m-router.json`, `sub_10/analysis.json`
- `full/a3m-router.json`, `full/analysis.json`
- `robustness/a3m-router-robustness.json`, `robustness/analysis.json`
- `sub_10/routerarena-a3m-manifest.json`, `sub_10/routerarena-candidate-mapping.json`, `sub_10/a3m-router-config.json`, `sub_10/a3m-selection-only-providers.json`

## Reproducibility envelopes generated

The shared `BenchmarkRun` envelope (see `docs/BENCHMARK_STRATEGY_V1.md` §4.4) was generated for
each local split with `scripts/routerarena_benchmark_run.mjs`
(`npm run bench:routerarena:run-manifest`):

```
HOME=/tmp/a3m-ra-home node scripts/routerarena_benchmark_run.mjs   --manifest /tmp/routerarena-a3m-manifest.json   --out /Users/Subho/RouterArena/a3m_submission/<split>/benchmark-run.json   --split <split> --dataset-hash <sha256 of dataset JSON>   --a3m-commit 5d26484 --run-id routerarena-<split>-local --seed 0 --repeats 1
```

| Split | Dataset SHA-256 | Source manifest hash | Candidate pool hash |
|---|---|---|---|
| sub_10 | `53ecb8128c647ca229556aad994a6de0a7c590e0630442e555cb25d74ae94365` | `aefdd371588af787fc96908f4507a93b5255c1c4e84c59d26bbfee21ff62408f` | `7c42f36e0dac6aefd28ad8d2a2626dd986a45b5f93f199630168819bf0570528` |
| full | `2477938c5b0c0642e114d3a092f5811f0728f55231eb2174bc4f39fac32dc2ef` | `11f093de74e34c05e2aeafb82e987b95b3936e58b5fd420a1149a02c4159534c` | `b9592c6db46b27ad2e8a29564f2f65dbea6284c73acf3b80529de5db1c9e8d58` |
| robustness | `e4ad97113a26e2b2ec17adb9c193bb20b54404efc1b65e4d2bcba72366b9ebda` | `94edeac1910628bd3c965ffcb49ff6a03cc4cf9c8fb71d55ed6759b83b9fa20c` | `f5bd8b95fd8bc8813952d2bc3741ff749a1cdadcf7445bb3f85cc7463c7b5f92` |

The envelopes were regenerated after the licence and commit-provenance fix:
`a3mCommit=3f771eb`, `selectorCommit=3f771eb`, `envelopeCommit=ee02f80`,
`repositoryLicense=Apache-2.0`, `datasetLicense=CC-BY-4.0`.

Envelope files are saved next to each prediction file as `benchmark-run.json` under
`/Users/Subho/RouterArena/a3m_submission/<split>/`.

## Not done
- Official RouterArena evaluation (requires paid model inference with real provider keys and explicit approval).
- LLMRouterBench, AutoBench, BFCL V4, Terminal-Bench 3.0, SWE-Bench Pro V2, tau-bench 2.0.
- A memory-challenger RouterArena evaluation (must use only permitted non-RouterArena training evidence).
- Production routing remains the legacy heuristic router (`A3M_DECISION_ENGINE=legacy` default; memory challenger `activated: false`).
