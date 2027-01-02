# ADR-010: A3M can record execution evidence alongside LiteLLM as an optional evidence layer

- Status: **Accepted**
- Date: 2026-12-29
- Informs: [ADR-001](ADR-001-experience-driven-router.md), [ADR-009](ADR-009-verified-workload-evaluation.md)
- Evidence: `python/a3m/litellm_evidence.py`, `examples/litellm/evidence_logger_example.py`, `tests/python/test_litellm_evidence.py`, `tests/tools/workloadCli.test.ts`

## Context

A3M's value is customer-owned execution evidence, and the fastest way for a
customer to gather it is from the gateway they already run. Replacing an
existing gateway (LiteLLM or another OpenAI-compatible proxy) on day one is a
large, risky ask; being a passive evidence layer alongside it is small and
reversible.

No such integration existed: the A3M gateway exposes no HTTP ingest endpoint for
external execution events, and the Python SDK only had a client for the proxy.

## Decision

**A3M provides an optional, passive LiteLLM evidence-layer integration.**

1. **It does not replace or change LiteLLM's routing.** The integration is a
   LiteLLM callback object; it observes and records.
2. **It uses LiteLLM's own callback hooks**: `log_success_event`,
   `log_failure_event`, `async_log_success_event`, `async_log_failure_event`.
3. **Identity is normalised with the ADR-008 rules** (provider / model /
   model version / version source), so LiteLLM evidence has the same identity
   shape as A3M's own gateway evidence.
4. **Attempts are linked to one logical task** via `metadata["a3m_task_id"]`
   (also `task_id` / `a3m_request_id`). Retries and fallbacks are recorded from
   `metadata["a3m_retries"]` and `metadata["a3m_fallback"]`.
5. **A successful HTTP request is never task success.** Every recorded event
   has `taskOutcome: unverified` until an external verifier attaches a result
   through `record_task_outcome`; the outcome is derived from the contract's
   required criteria (ADR-009), and the verifier's identity, version and
   confidence are preserved.
6. **Raw prompts and completions are never read or stored**, and the shared
   JSONL validator rejects any record carrying raw-content fields unless
   explicit consent is given.
7. **No network calls and no cross-customer data sharing.** Evidence goes to a
   local JSONL file.
8. **The recommendation interface is disabled by default** and can only return a
   value to the caller; it never changes LiteLLM routing by itself.
9. **Failures are isolated**: callbacks catch and count errors
   (`logger.errors()`), and writes are atomic (`tmp` + `os.replace`).
10. **The evidence is consumable by A3M**: `a3m-router workload audit` validates
    and replays every record, and `a3m-router workload import` appends valid
    records into the memory directory's `workload-evidence.jsonl`.

## Update (2026-12-31): trajectory-bound receipts

Following the ADR-009 trust-boundary update:

- Every record carries a `trajectoryId` (from `metadata["a3m_trajectory_id"]`,
  defaulting to `trajectory:<task_id>:<provider>/<model>@<version>`).
- `record_task_outcome(task_id, receipt=...)` attaches a signed receipt only to
  the records of that exact trajectory, and only when the receipt's `attemptIds`
  equal the trajectory's record ids. Ambiguous trajectories, a receipt for another
  trajectory, and reuse of a receipt for a different trajectory are rejected.
  Re-attaching the same receipt is idempotent.
- The caller-supplied `verifier_confidence` argument was removed, because
  confidence must be authenticated and calibrated by the verifier policy.
- The receipt secret is accepted only through `A3M_VERIFIER_RECEIPT_SECRET`, never
  as a CLI flag.

## Consequences

- A customer can keep LiteLLM and still accumulate A3M evidence, with no
  routing intervention and a trivial rollback (remove the callback).
- The evidence uses the same schema as A3M's own workload ledger, so the
  `evaluateWorkload` harness can consume it unchanged.
- The Python integration mirrors the TypeScript contract/provenance rules; both
  are covered by tests, including a cross-language test that runs the Node
  `workload audit` CLI over Python-generated evidence.

## Non-goals

- Replacing LiteLLM or any other gateway.
- Changing routing or enabling learned selection.
- Copying LiteLLM source (no AGPL code is included).
- Storing prompt or completion content.
