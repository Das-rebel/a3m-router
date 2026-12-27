# A3M RouterArena decision adapter

This integration implements the official RouterArena **BaseRouter decision contract**.
It generates route predictions only. It does not call model APIs, run inference, score
answers, or persist prompts.

## What it does

1. RouterArena gives the plugin the current prompt and its configured model pool.
2. A3M validates an explicit mapping from every RouterArena alias to an exact A3M profile key.
3. A3M verifies canonical provider/model/version identity and USD-per-1M-token price parity.
4. A3M runs its legacy selector over exactly that candidate pool.
5. A3M resets traffic-history state before every prompt so benchmark order/history cannot
   influence later decisions.
6. The plugin returns the exact RouterArena model alias. RouterArena validates the alias
   against pipeline_params.models and writes its official prediction file.

The bridge runs in a separate process with A3M decision-engine mode set to legacy and memory
recording disabled. The production gateway and its selector are not changed by this adapter.

## Prerequisites

- Clone RouterArena using its own instructions.
- Clone A3M and install its dependencies.
- Use a dedicated temporary HOME and provider configuration for selection-only evaluation.
- Build A3M before launching the bridge.

From the A3M repository:

~~~bash
npm ci
npm run build
~~~

Inventory the actual configured A3M model profiles before writing the candidate map:

~~~bash
npm run bench:routerarena:profiles -- --pretty --out /tmp/a3m-routerarena-profiles.json
~~~

Optionally filter the inventory by provider/model text:

~~~bash
npm run bench:routerarena:profiles -- --filter openrouter --pretty
~~~

The inventory contains profile keys, canonical candidate identities, configured versions,
provider type and prices. It does not print API keys or prompt data. It reflects the current
A3M `HOME` and project provider configuration at process start.

## Install the Python plugin into a RouterArena checkout

From the RouterArena repository root, copy the adapter file:

~~~bash
cp /path/to/a3m-router/benchmarks/routerarena/a3m_router.py \
  router_inference/router/a3m_router.py
~~~

Add this import to RouterArena's router_inference/router/__init__.py:

~~~python
from router_inference.router.a3m_router import A3MRouter
~~~

Add "A3MRouter" to that module's __all__ list. Do not copy or modify RouterArena's
BaseRouter, inference code, evaluator or datasets.

## Create a pinned candidate manifest

Copy candidate-mapping.example.json and replace every placeholder. This mapping contains
only the explicit RouterArena alias, A3M model profile key and canonical candidate identity.

Build the actual manifest from the exact local RouterArena price file:

~~~bash
python3 /path/to/a3m-router/benchmarks/routerarena/build_manifest.py \
  --price-file /path/to/RouterArena/model_cost/model_profiles.yaml \
  --mapping /path/to/candidate-mapping.json \
  --as-of 2026-12-27 \
  --source https://github.com/RouteWorks/RouterArena/blob/<pinned-sha>/model_cost/model_profiles.yaml \
  --out /path/to/routerarena-a3m-manifest.json
~~~

The builder requires PyYAML (already used by RouterArena's price tooling). It resolves
exact profile keys or exact aliases only. Unknown or ambiguous aliases fail closed. It pins
the SHA-256 of the exact price file bytes and copies USD-per-1M input/output prices into the
generated manifest.

For each candidate:
- routerArenaModel must exactly match one entry in RouterArena's model pool.
- a3mModelKey must exactly match a key in A3M's built MODEL_PROFILES snapshot.
- candidateId must be the canonical provider/model@version identity. Use unknown if A3M
  does not know the exact version.

The A3M bridge then revalidates candidate availability, identity/version and price equality
against the loaded A3M MODEL_PROFILES. If the candidate pool or prices cannot be represented
exactly by A3M, the adapter fails closed. Do not silence or override a price mismatch.

## Prepare an isolated A3M selection-only provider profile

A3M's current availability filter requires API providers to have a non-empty apiKey in its
provider configuration. The decision bridge never makes provider calls, so use a dummy
placeholder value in a dedicated, temporary HOME only. Do not place a fake key in your normal
A3M provider configuration, and do not run a live inference command with this temporary
configuration.

The temporary provider profile must define only the candidate models in the manifest. Set
their A3M input/output prices to exactly the manifest values. For providers with different
model prices, use separate provider definitions where the A3M model-key rules permit it.
If a provider's models cannot be represented without key collisions or per-model price drift,
exclude that candidate cohort and document the coverage limitation instead of faking parity.

Example shape for the temporary provider file:

~~~json
{
  "providers": {
    "openrouter": {
      "id": "openrouter",
      "name": "OpenRouter",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKeyEnv": "",
      "apiKey": "selection-only-placeholder-not-a-secret",
      "models": ["openai/gpt-4o-mini"],
      "costPerK": { "input": 0.15, "output": 0.6 },
      "tier": "mid",
      "format": "openai",
      "type": "api",
      "priority": 10,
      "maxTokens": 128000,
      "modelVersions": { "openai/gpt-4o-mini": "unknown" }
    }
  }
}
~~~

A3M's ProviderCost legacy property name costPerK is deprecated and misleading. Its values
are USD per 1M tokens, not per 1K. The adapter validates those values against the manifest.

Use a disposable HOME:

~~~bash
export A3M_BENCH_HOME="$(mktemp -d)"
mkdir -p "$A3M_BENCH_HOME/.config/a3m-router"
cp /path/to/selection-only-providers.json \
  "$A3M_BENCH_HOME/.config/a3m-router/providers.json"
~~~

The real API keys used by RouterArena's later inference stage belong in the RouterArena
inference environment, not in this A3M selection-only profile.

## Configure RouterArena

Copy routerarena-config.example.json to
router_inference/config/a3m-router.json, then set the exact model aliases listed in the
candidate manifest and provide absolute paths for the A3M repository, manifest and pinned
price file.

RouterArena expects pipeline_params.router_cls_name to equal A3MRouter and the models list
to contain every and only the model aliases in the manifest.

## Validate decisions without paid inference

After configuring RouterArena and the isolated A3M HOME:

~~~bash
export HOME="$A3M_BENCH_HOME"
export A3M_REPO_ROOT="/absolute/path/to/a3m-router"
export A3M_ROUTERARENA_MANIFEST="/absolute/path/to/routerarena-a3m-manifest.json"
export A3M_ROUTERARENA_PRICE_FILE="/absolute/path/to/RouterArena/model_cost/model_profiles.yaml"

cd /absolute/path/to/RouterArena
python router_inference/generate_prediction_file.py a3m-router sub_10 --no-optimality
python router_inference/check_config_prediction_files.py a3m-router sub_10
~~~

This creates an official-format route prediction file. It is **not a scored benchmark result**.
No model inference or paid API call is made by A3M's adapter.

Before RouterArena's separate inference stage:
1. Inspect prediction coverage and the selected-model distribution.
2. Verify the output aliases all belong to the configured common pool.
3. Reconfirm the RouterArena and A3M price manifest hashes.
4. Estimate the exact model-call count, including optimality augmentation if enabled.
5. Obtain explicit spend approval.

Do not launch llm_inference/run.py or the full split without that approval.

## Limits

- V1 supports the A3M legacy selector only. The memory challenger is not the production
  selector; a future experimental adapter must load an immutable memory snapshot built only
  from permitted non-RouterArena training data.
- A3M's current MODEL_PROFILES is a static snapshot created at module import. Start a fresh
  bridge process after changing provider configuration.
- If exact candidate price parity or identity cannot be proven, the adapter refuses to run.
- RouterArena data is evaluation-only. Do not train, tune, calibrate or build memory from its
  prompts, labels, templates, config or predictions.
- The official RouterArena inference and evaluation stages remain separate from route
  prediction generation.
