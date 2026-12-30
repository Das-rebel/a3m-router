# LiteLLM evidence-layer integration

A3M can run **alongside** an existing LiteLLM (or any OpenAI-compatible) gateway
instead of replacing it. This optional integration records execution evidence from
LiteLLM into A3M's workload-evidence format, so customers can keep their gateway
and still accumulate A3M's customer-owned execution memory.

It does **not**:

- replace LiteLLM's routing or gateway behaviour;
- intervene in routing — the callbacks only observe and record;
- require A3M to be the primary gateway;
- read or store raw prompts or completions;
- make network calls (evidence is written to a local file).

## Quick start

```python
import litellm
from a3m.litellm_evidence import A3MLiteLLMEvidenceLogger

logger = A3MLiteLLMEvidenceLogger(
    output_path="~/.a3m-router/litellm-evidence.jsonl",
    profile="coding",                 # or "structured_tool"
)

litellm.callbacks = [logger]

# ... use LiteLLM normally ...
MODEL_NAME = "openai/gpt-4o-2024-08-06"
resp = litellm.completion(model=MODEL_NAME, messages=[...])

# When the trusted coding verifier has run the build/tests/acceptance/regression
# checks, it issues a signed receipt (runCodingVerifier in the Node package).
# Attach that receipt to the task's recorded attempts:
logger.record_task_outcome("task-1", receipt=signed_receipt)
```

A verified outcome **requires a signed verifier receipt** — the logger rejects an
outcome without one, because a verifier identity string is not evidence that a
verifier ran (ADR-009). The receipt's HMAC-SHA256 signature and task/candidate
binding are validated; the criterion results are derived from the receipt's
command exit codes.

Then audit or import the evidence with the A3M CLI:

```bash
A3M_VERIFIER_RECEIPT_SECRET="$A3M_VERIFIER_RECEIPT_SECRET" \
  npx a3m-router workload audit --file ~/.a3m-router/litellm-evidence.jsonl
A3M_VERIFIER_RECEIPT_SECRET="$A3M_VERIFIER_RECEIPT_SECRET" \
  npx a3m-router workload import --file ~/.a3m-router/litellm-evidence.jsonl \
                                   --dir ~/.a3m-router/memory
```

The verifier receipt secret is read from the environment variable
`A3M_VERIFIER_RECEIPT_SECRET` only — it is never accepted as a command-line
argument (that would expose it in the process list and to child processes). Without
it, records with a verified outcome are rejected (`cannot be authenticated without a
receipt secret`); unverified records still audit fine.

`workload audit` validates every record, replays its verification from the stored
criteria and reports the transport/outcome/provenance breakdown. `workload import`
moves valid records into `<dir>/workload-evidence.jsonl`.

## What LiteLLM callbacks are used

| Callback | Behaviour |
|---|---|
| `log_success_event(kwargs, response_obj, start_time, end_time)` | records transport `success`, response usability (`usable` / `tool_call` / `empty` / `malformed`) |
| `log_failure_event(...)` | classifies the exception (`timeout`, `rate_limited`, `provider_error`, `cancelled`, `unknown`) |
| `async_log_success_event(...)` / `async_log_failure_event(...)` | async variants, same behaviour |

Every callback is wrapped in a failure-isolated guard: an exception inside the
evidence layer is counted (`logger.errors()`) and never propagates into LiteLLM.

## Identity normalisation

Same rules as A3M's TypeScript `src/identity/modelVersionProvenance.ts` (ADR-008):

1. provider-reported exact version (`a3m_exact_model_version` in metadata) → `exact_version`
2. `configured_versions` map → `configured_version`
3. immutable dated model identifier (`...-YYYY-MM-DD` or `...-YYYYMMDD`) → `exact_version`
4. any other model name → `mutable_alias` with the `unknown` placeholder (never invented)
5. nothing known → `unknown_version`

The provider/model are taken from `custom_llm_provider` / the model prefix, and
the provider prefix is stripped from the model name.

## Linking attempts to one logical task

Set `metadata["a3m_task_id"]` (or `task_id` / `a3m_request_id`) in the LiteLLM
call. Every event with the same id is grouped as attempts of that logical task.
Retries and fallbacks can be recorded through `metadata["a3m_retries"]` and
`metadata["a3m_fallback"]` (both default to 0 / false).

## Outcome verification

A successful HTTP response is **never** task success. Every event is recorded
with `taskOutcome: "unverified"` and `verification.outcome: "unverified"` until
`record_task_outcome(task_id, receipt=...)` attaches a result backed by a signed
**verifier receipt** from the trusted verifier runner (`runCodingVerifier` in the
Node package, ADR-009):

- The receipt is validated: schema, required command kinds (`build`, `test`,
  `acceptance`, `regression`), command exit codes, repository base/result SHAs,
  environment, artifact digests, execution timestamp, HMAC-SHA256 signature, and
  binding to the task, the candidate, the trajectory and its exact attempt ids.
  The policy digest it was issued under is recorded too.
- The outcome is derived from the receipt's command exit codes via the contract
  exactly like the TypeScript contract (`src/evaluation/workloadContract.ts`):
  any required criterion failed → `failure`; all required passed → `success`;
  otherwise `unverified`.
- The verifier's identity and version come from the contract and are recorded,
  as are `receiptId` and `receiptDigest`. A caller-supplied confidence is not
  accepted: confidence must be authenticated and calibrated by the verifier policy.
- `record_task_outcome` updates only the records of the receipt's own trajectory
  (`receipt["trajectoryId"]`) whose ids match `receipt["attemptIds"]`. It rejects an
  ambiguous set of trajectories, a receipt for another trajectory, and reuses of a
  receipt for a different trajectory; re-attaching the same receipt is idempotent.
- An LLM judge is rejected unless the contract sets `allowLlmJudge` to true.
- Only the `coding` profile is receipt-verifiable (the pilot is coding only);
  `STRUCTURED_TOOL_WORKLOAD_CONTRACT` remains available for reference only.

## Recommendation interface

`logger.recommend(context)` returns a routing recommendation **only** when
`recommendation_mode=True` and a `recommendation_handler` was supplied. Both are
off by default: `recommend()` returns `None` and calls nothing.

Even when enabled, the recommendation is a plain return value — it cannot change
LiteLLM's routing unless you explicitly wire it into your own call.

```python
def pick(payload):
    # payload: {"context": ..., "evidenceSummary": {...}}
    return {"candidateId": "openai/gpt-4o-2024-08-06@2024-08-06"}

logger = A3MLiteLLMEvidenceLogger(
    output_path="...",
    recommendation_mode=True,
    recommendation_handler=pick,
)
```

## Privacy

- Raw prompts and completions are never read or stored. The only copied fields
  are metadata: provider, model, version and version source, transport outcome,
  usability, token usage, cost, latency, retries and task/attempt ids.
- Records containing raw-content fields (`prompt`, `messages`, `completion`,
  `content`, `text`, …) are rejected by the validator unless `allow_raw_content=True`
  is passed explicitly.
- No network calls are made; no cross-customer data sharing exists. Evidence
  stays in the local file you configure.

## Deployment, failure isolation and rollback

**Deployment**

1. `pip install` A3M's Python SDK (or add `python/` to `PYTHONPATH`).
2. Construct `A3MLiteLLMEvidenceLogger(output_path=...)`.
3. Append it to `litellm.callbacks` (or pass `callbacks=[logger]` per call).
4. Optionally add `metadata={"a3m_task_id": "...", "a3m_trajectory_id": "...",
   "a3m_retries": n, "a3m_fallback": bool}` to LiteLLM calls. Attempts sharing a
   trajectory id belong to the same candidate-task trajectory; if
   `a3m_trajectory_id` is omitted the logger derives
   `trajectory:<task_id>:<provider>/<model>@<version>`.
5. Record verified outcomes with `record_task_outcome(...)`.

**Failure isolation**

- All callbacks catch and record errors; a failing evidence write never affects
  a LiteLLM request. `logger.errors()` lists what went wrong.
- Writes are atomic (`<path>.tmp` then `os.replace`).
- Recommendation errors are also swallowed and counted.

**Rollback**

1. Remove the logger from `litellm.callbacks` (or set `litellm.callbacks = []`).
2. Delete the evidence file if desired: `logger.clear_evidence()` also empties the
   in-memory records and rewrites the file, and `logger.delete_task(task_id)`
   removes one task's records. The file is a plain JSONL file, so external
   deletion works too.
3. Nothing in the A3M gateway, routing or LiteLLM configuration was changed by
   this integration, so no further rollback is needed.

## Evidence format

Records use the same `workload-evidence-v1` schema as
`src/learning/workloadLedger.ts`:

- `schemaVersion`, `recordId`, `taskId`, `trajectoryId`, `profile`, `contractId`
- `provider`, `model`, `modelVersion`, `modelVersionSource`
- `transport`, `responseUsability`, `taskOutcome`
- `verification` (verifier id/version, verified property, criteria, outcome,
  evidence, timestamp, `receiptId`, `receiptDigest`)
- `cost` (`actualCostUsd`, `promptTokens`, `completionTokens`, and when the
  provider reports them `cacheReadTokens`, `cacheWriteTokens`), `retries`,
  `latencyMs`, `timestamp`
- optional `fallbackUsed`, `sessionId`, `modelChangedInSession`
- `receipt` (the signed verifier receipt)

## Tests

- `tests/python/test_litellm_evidence.py` — 39 tests: identity normalisation,
contract derivation, callback classification, task linking, receipt-backed
verification, trajectory/attempt binding, idempotent re-attachment, receipt
reuse rejection, ambiguous trajectory rejection, privacy, recommendation
interface, persistence, and end-to-end interoperability with the Node CLI
(`workload audit`, `workload import`).
- `tests/tools/workloadCli.test.ts` — 22 tests for the CLI subcommands
(`policy lock/validate`, `verify`, `audit`, `import`, `report`).
