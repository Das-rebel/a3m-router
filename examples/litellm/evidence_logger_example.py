"""
Optional LiteLLM -> A3M execution-memory evidence integration example.

Runs without LiteLLM installed: it drives the logger the way LiteLLM's
callbacks would, then writes evidence that A3M can audit:

    python examples/litellm/evidence_logger_example.py /tmp/a3m-evidence.jsonl
    node dist/cli.js workload audit --file /tmp/a3m-evidence.jsonl --receipt-secret demo-verifier-secret

With LiteLLM installed, wire it as a callback:

    import litellm
    from a3m.litellm_evidence import A3MLiteLLMEvidenceLogger

    logger = A3MLiteLLMEvidenceLogger(output_path="~/.a3m-router/litellm-evidence.jsonl")
    litellm.callbacks = [logger]
    # A3M does not replace LiteLLM's routing; it only records evidence.
    # Recommendation mode is disabled by default.

A verified outcome needs a signed verifier receipt from the trusted coding
verifier runner (`runCodingVerifier` in the Node package). This example asks the
Node runner to sign one for the demo task; if the package is not built it leaves
the record unverified and says so.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

from a3m.litellm_evidence import (
    A3MLiteLLMEvidenceLogger,
    normalize_model_identity,
)

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DEMO_SECRET = os.environ.get("A3M_VERIFIER_RECEIPT_SECRET", "demo-verifier-secret")


class _Message:
    content = "def add(a, b):\n    return a + b"
    tool_calls = None


class _Choice:
    message = _Message()


class _Usage:
    prompt_tokens = 120
    completion_tokens = 30


class _Response:
    model = "gpt-4o-2024-08-06"
    choices = [_Choice()]
    usage = _Usage()
    _hidden_params = {"response_cost": 0.0012}


def _load_receipt(path: str):
    """Load a signed verifier receipt produced by the trusted Node verifier.

    Example (see docs/WORKLOAD_EVALUATION.md):

        node dist/cli.js workload policy lock --file policy.json
        node dist/cli.js workload verify --policy policy.json --task-id example-task-1 \
          --provider openai --model gpt-4o-2024-08-06 --model-version 2024-08-06 \
          --repo . --base-sha <sha> --trajectory-id <trajectoryId> --out-dir ~/.a3m-router/pilot
        # -> <out-dir>/receipts/<receiptId>.json

    A verified outcome without such a receipt is rejected by A3M.
    """
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def main() -> int:
    out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/a3m-litellm-evidence.jsonl"
    receipt_path = sys.argv[2] if len(sys.argv) > 2 else None
    task_id = "example-task-1"
    logger = A3MLiteLLMEvidenceLogger(
        output_path=out,
        profile="coding",
        # Optional deployment pins (equivalent to provider.modelVersions):
        configured_versions={},
        # Secret used to authenticate verifier receipts when attaching outcomes:
        receipt_secret=DEMO_SECRET,
        # Recommendation interface stays disabled unless you opt in:
        recommendation_mode=False,
    )

    start = datetime(2026, 12, 29, 12, 0, 0, tzinfo=timezone.utc)
    end = datetime(2026, 12, 29, 12, 0, 1, 250000, tzinfo=timezone.utc)

    # 1. LiteLLM records a successful call. A successful HTTP request is NOT a
    #    successful task, so the record starts as `unverified`.
    kwargs = {
        "model": "openai/gpt-4o-2024-08-06",
        "custom_llm_provider": "openai",
        "metadata": {"a3m_task_id": task_id, "a3m_retries": 0},
        "litellm_params": {"model": "openai/gpt-4o-2024-08-06", "custom_llm_provider": "openai"},
        # NOTE: messages/prompt/completion are never read or stored by A3M.
    }
    asyncio.run(logger.async_log_success_event(kwargs, _Response(), start, end))
    print("after the call, taskOutcome =", logger.records()[0]["taskOutcome"])
    print("trajectoryId =", logger.records()[0]["trajectoryId"])

    # 2. Attach a signed verifier receipt produced by the trusted verifier
    #    runner. The outcome is derived from the receipt's command exit codes.
    if receipt_path:
        receipt = _load_receipt(receipt_path)
        logger.record_task_outcome(task_id, receipt=receipt)
        print("after verification, taskOutcome =", logger.records()[0]["taskOutcome"])
    else:
        print(
            "no receipt supplied: the record stays unverified "
            "(pass the path to a receipt JSON as the second argument)"
        )

    print("identity:", normalize_model_identity("openai", "openai/gpt-4o-2024-08-06"))
    print("summary:", logger.summarize())
    print("evidence written to:", out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
