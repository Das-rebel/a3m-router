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


def _run_node_verifier(task_id: str):
    """Run the trusted Node coding verifier against this repo and return its receipt.

    Returns None when the Node package has not been built.
    """
    script = r"""
import { runCodingVerifier } from './dist/evaluation/codingVerifier.js';
const receipt = runCodingVerifier({
  taskId: process.env.A3M_DEMO_TASK,
  provider: 'openai',
  model: 'gpt-4o-2024-08-06',
  modelVersion: '2024-08-06',
  repositoryDir: process.cwd(),
  baseSha: 'a'.repeat(40),
  resultSha: 'b'.repeat(40),
  receiptSecret: process.env.A3M_DEMO_SECRET,
  now: new Date('2026-12-29T12:00:00.000Z'),
  commands: {
    build: ['node', '-e', 'process.exit(0)'],
    test: ['node', '-e', 'process.exit(0)'],
    acceptance: ['node', '-e', 'process.exit(0)'],
    regression: ['node', '-e', 'process.exit(0)'],
  },
});
console.log(JSON.stringify(receipt));
"""
    env = dict(os.environ, A3M_DEMO_TASK=task_id, A3M_DEMO_SECRET=DEMO_SECRET)
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        env=env,
    )
    if proc.returncode != 0:
        return None
    lines = [l for l in proc.stdout.splitlines() if l.strip()]
    return json.loads(lines[-1]) if lines else None


def main() -> int:
    out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/a3m-litellm-evidence.jsonl"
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

    # 2. The trusted verifier runs the build/tests/acceptance/regression commands
    #    and signs a receipt. The outcome is derived from its exit codes.
    receipt = _run_node_verifier(task_id)
    if receipt is None:
        print("trusted verifier unavailable (run `npm run build` first); record stays unverified")
    else:
        logger.record_task_outcome(task_id, receipt=receipt, verifier_confidence=0.95)
        print("after verification, taskOutcome =", logger.records()[0]["taskOutcome"])

    print("identity:", normalize_model_identity("openai", "openai/gpt-4o-2024-08-06"))
    print("summary:", logger.summarize())
    print("evidence written to:", out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
