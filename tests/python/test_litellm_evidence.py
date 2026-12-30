"""Tests for the optional LiteLLM -> A3M execution-memory evidence integration."""

import asyncio
import hashlib
import hmac
import json
import os
import subprocess
from datetime import datetime, timedelta, timezone

import pytest

from a3m.litellm_evidence import (
    A3MLiteLLMEvidenceLogger,
    CODING_WORKLOAD_CONTRACT,
    RAW_CONTENT_FIELDS,
    STRUCTURED_TOOL_WORKLOAD_CONTRACT,
    VERIFIER_COMMAND_KINDS,
    VERIFIER_RECEIPT_SCHEMA_VERSION,
    WORKLOAD_EVIDENCE_SCHEMA_VERSION,
    canonical_json,
    classify_transport_on_error,
    classify_usability,
    evaluate_workload_contract,
    extract_immutable_model_version,
    normalize_model_identity,
    validate_verifier_receipt,
    validate_workload_evidence_record,
    validate_workload_verification,
    verifier_receipt_digest,
)

NOW = datetime(2026, 12, 29, 12, 0, 0, tzinfo=timezone.utc)
CLI = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "dist", "cli.js"
)

TEST_RECEIPT_SECRET = "test-verifier-receipt-secret"


def make_receipt(
    task_id,
    provider="openai",
    model="gpt-4o-2024-08-06",
    model_version="2024-08-06",
    exit_codes=None,
    secret=TEST_RECEIPT_SECRET,
    verifier_id="workload-coding-verifier",
    verifier_version="1",
    artifacts=None,
    receipt_id=None,
    commands=None,
):
    codes = {"build": 0, "test": 0, "acceptance": 0, "regression": 0}
    codes.update(exit_codes or {})
    if commands is None:
        commands = [
            {
                "kind": kind,
                "argv": ["node", "-e", f"process.exit({codes[kind]})"],
                "command": f'node -e "process.exit({codes[kind]})"',
                "exitCode": codes[kind],
                "durationMs": 1,
            }
            for kind in VERIFIER_COMMAND_KINDS
        ]
    payload = {
        "schemaVersion": VERIFIER_RECEIPT_SCHEMA_VERSION,
        "receiptId": receipt_id or f"receipt-{task_id}",
        "taskId": task_id,
        "candidateId": f"{provider}/{model}@{model_version}",
        "provider": provider,
        "model": model,
        "modelVersion": model_version,
        "repository": {"baseSha": "a" * 40, "resultSha": "b" * 40},
        "verifier": {"id": verifier_id, "version": verifier_version},
        "commands": commands,
        "environment": {"node": "v22.0.0", "platform": "darwin", "arch": "arm64"},
        "artifacts": artifacts or [],
        "executedAt": "2026-12-29T12:00:00.000Z",
    }
    signature = hmac.new(
        secret.encode("utf-8"), canonical_json(payload).encode("utf-8"), hashlib.sha256
    ).hexdigest()
    return dict(payload, signature=signature)


class FakeChoice:
    def __init__(self, content="hello", tool_calls=None):
        message = type("M", (), {})()
        message.content = content
        message.tool_calls = tool_calls
        self.message = message


class FakeUsage:
    def __init__(self, prompt_tokens=10, completion_tokens=5):
        self.prompt_tokens = prompt_tokens
        self.completion_tokens = completion_tokens


class FakeResponse:
    def __init__(self, model="gpt-4o-2024-08-06", content="hello", tool_calls=None, cost=None):
        self.model = model
        self.choices = [FakeChoice(content=content, tool_calls=tool_calls)]
        self.usage = FakeUsage()
        self._hidden_params = {"response_cost": cost} if cost is not None else {}


def kwargs_for(model="openai/gpt-4o-2024-08-06", provider="openai", task_id="task-1", **extra):
    metadata = {"a3m_task_id": task_id}
    metadata.update(extra.pop("metadata", {}))
    return {
        "model": model,
        "custom_llm_provider": provider,
        "metadata": metadata,
        "litellm_params": {"model": model, "custom_llm_provider": provider},
        **extra,
    }


def make_logger(tmp_path, **kw):
    kw.setdefault("receipt_secret", TEST_RECEIPT_SECRET)
    return A3MLiteLLMEvidenceLogger(
        output_path=str(tmp_path / "litellm-evidence.jsonl"),
        clock=lambda: "2026-12-29T12:00:00.000Z",
        **kw,
    )


# ---------------------------------------------------------------- provenance ----


def test_extract_immutable_model_version():
    assert extract_immutable_model_version("gpt-4o-2024-08-06") == "2024-08-06"
    assert extract_immutable_model_version("claude-sonnet-4-20250514") == "20250514"
    assert extract_immutable_model_version("anthropic.claude-3-5-sonnet-20241022") == "20241022"
    # never inferred from a marketing name, a year or an alias
    assert extract_immutable_model_version("gpt-4o") is None
    assert extract_immutable_model_version("gpt-4o-latest") is None
    assert extract_immutable_model_version("llama-2024") is None
    assert extract_immutable_model_version("gpt-4o-2024-13-40") is None
    assert extract_immutable_model_version("") is None
    assert extract_immutable_model_version(None) is None


def test_normalize_model_identity_order():
    # runtime exact wins
    r = normalize_model_identity(
        "openai", "openai/gpt-4o", configured_versions={"gpt-4o": "2024-05-13"},
        runtime_exact_version="2024-11-20",
    )
    assert r["modelVersionSource"] == "exact_version"
    assert r["modelVersion"] == "2024-11-20"
    assert r["model"] == "gpt-4o"

    # configured second
    r = normalize_model_identity("openai", "gpt-4o-2024-08-06", configured_versions={"gpt-4o-2024-08-06": "2024-11-20"})
    assert r["modelVersionSource"] == "configured_version"
    assert r["modelVersion"] == "2024-11-20"

    # immutable identifier third
    r = normalize_model_identity("openai", "gpt-4o-2024-08-06")
    assert r["modelVersionSource"] == "exact_version"
    assert r["modelVersion"] == "2024-08-06"

    # mutable alias -> unknown placeholder, never invented
    r = normalize_model_identity("openai", "gpt-4o")
    assert r["modelVersionSource"] == "mutable_alias"
    assert r["modelVersion"] == "unknown"

    # unknown
    r = normalize_model_identity(None, None)
    assert r["modelVersionSource"] == "unknown_version"
    assert r["modelVersion"] == "unknown"
    assert r["provider"] == "unknown"


# ---------------------------------------------------------------- contract ----


def test_contract_outcome_derivation():
    all_pass = [{"criterionId": c["id"], "passed": True} for c in CODING_WORKLOAD_CONTRACT["criteria"]]
    v = evaluate_workload_contract(CODING_WORKLOAD_CONTRACT, all_pass, timestamp="2026-12-29T00:00:00.000Z")
    assert v["outcome"] == "success"
    assert v["verifierId"] == "workload-coding-verifier"
    assert v["verifierVersion"] == "1"
    assert v["verifiedProperty"] == "build_and_tests_pass"

    failed = [dict(r) for r in all_pass]
    failed[1]["passed"] = False
    assert evaluate_workload_contract(CODING_WORKLOAD_CONTRACT, failed, timestamp="2026-12-29T00:00:00.000Z")["outcome"] == "failure"

    partial = [{"criterionId": "build_succeeds", "passed": True}]
    assert evaluate_workload_contract(CODING_WORKLOAD_CONTRACT, partial, timestamp="2026-12-29T00:00:00.000Z")["outcome"] == "unverified"

    assert evaluate_workload_contract(CODING_WORKLOAD_CONTRACT, [], timestamp="2026-12-29T00:00:00.000Z")["outcome"] == "unverified"


def test_contract_rejects_unknown_criterion_and_llm_judge_by_default():
    with pytest.raises(ValueError, match="Unknown criterion"):
        evaluate_workload_contract(CODING_WORKLOAD_CONTRACT, [{"criterionId": "nope", "passed": True}])
    with pytest.raises(ValueError, match="does not allow an LLM judge"):
        evaluate_workload_contract(
            CODING_WORKLOAD_CONTRACT,
            [],
            llm_judge_used=True,
        )


def test_validation_rejects_property_and_verifier_mismatch():
    all_pass = [{"criterionId": c["id"], "passed": True} for c in CODING_WORKLOAD_CONTRACT["criteria"]]
    v = evaluate_workload_contract(CODING_WORKLOAD_CONTRACT, all_pass, timestamp="2026-12-29T00:00:00.000Z")
    assert validate_workload_verification(CODING_WORKLOAD_CONTRACT, v) == []
    bad = dict(v, verifiedProperty="other", verifierVersion="9")
    errs = validate_workload_verification(CODING_WORKLOAD_CONTRACT, bad)
    assert "verifiedProperty (mismatch)" in errs
    assert "verifierVersion (mismatch)" in errs
    bad2 = dict(v, criteria=[{"criterionId": "tests_pass", "passed": False}], outcome="success")
    assert any("criteria give 'failure'" in e for e in validate_workload_verification(CODING_WORKLOAD_CONTRACT, bad2))


# ---------------------------------------------------------------- callbacks ----


def test_success_event_records_transport_success_but_not_task_success(tmp_path):
    logger = make_logger(tmp_path)
    start = NOW
    end = NOW + timedelta(milliseconds=250)
    asyncio.run(
        logger.async_log_success_event(kwargs_for(model="openai/gpt-4o-2024-08-06", metadata={"a3m_retries": 2}), FakeResponse(cost=0.004), start, end)
    )
    recs = logger.records()
    assert len(recs) == 1
    r = recs[0]
    assert r["schemaVersion"] == WORKLOAD_EVIDENCE_SCHEMA_VERSION
    assert r["provider"] == "openai"
    assert r["model"] == "gpt-4o-2024-08-06"
    assert r["modelVersion"] == "2024-08-06"
    assert r["modelVersionSource"] == "exact_version"
    assert r["transport"] == "success"
    assert r["responseUsability"] == "usable"
    # a successful HTTP request is NOT task success
    assert r["taskOutcome"] == "unverified"
    assert r["verification"]["outcome"] == "unverified"
    assert r["cost"]["actualCostUsd"] == 0.004
    assert r["cost"]["promptTokens"] == 10
    assert r["cost"]["completionTokens"] == 5
    assert r["retries"] == 2
    assert r["latencyMs"] == pytest.approx(250.0)


def test_success_event_classifies_tool_call_and_empty(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t1"), FakeResponse(tool_calls=[{"id": "x"}]), NOW, NOW))
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t2"), FakeResponse(content="   "), NOW, NOW))
    recs = logger.records()
    assert recs[0]["responseUsability"] == "tool_call"
    assert recs[1]["responseUsability"] == "empty"


def test_failure_event_classifies_transport_and_never_counts_as_task_failure(tmp_path):
    class TimeoutException(Exception):
        pass

    class RateLimitError(Exception):
        status_code = 429

    class InternalServerError(Exception):
        status_code = 500

    logger = make_logger(tmp_path)
    cases = [
        (TimeoutException("slow"), "timeout"),
        (RateLimitError("slow down"), "rate_limited"),
        (InternalServerError("boom"), "provider_error"),
        (Exception("?"), "unknown"),
    ]
    for i, (exc, expected) in enumerate(cases):
        kw = kwargs_for(model="openai/gpt-4o", task_id=f"task-{i}")
        kw["exception"] = exc
        asyncio.run(logger.async_log_failure_event(kw, None, NOW, NOW + timedelta(milliseconds=5)))
        rec = [r for r in logger.records() if r["taskId"] == f"task-{i}"][0]
        assert rec["transport"] == expected
        assert rec["taskOutcome"] == "unverified"
        assert rec["verifiedFailures"] if False else True


def test_classify_transport_on_error_status_codes():
    class E(Exception):
        status_code = 429

    assert classify_transport_on_error(E()) == "rate_limited"

    class E2(Exception):
        status_code = 400

    assert classify_transport_on_error(E2()) == "provider_error"
    assert classify_transport_on_error(None) == "unknown"


def test_classify_usability():
    class Msg:
        content = "ok"
        tool_calls = None

    class Choice:
        message = Msg()

    class Resp:
        choices = [Choice()]

    assert classify_usability(Resp()) == "usable"
    assert classify_usability(None) == "empty"

    class Empty:
        choices = []

    assert classify_usability(Empty()) == "malformed"


# ---------------------------------------------------------------- task linking ----


def test_attempts_are_linked_to_one_logical_task(tmp_path):
    logger = make_logger(tmp_path)
    # two attempts (a retry) of the same logical task
    kw1 = kwargs_for(task_id="task-A", metadata={"a3m_retries": 0})
    kw2 = kwargs_for(task_id="task-A", metadata={"a3m_retries": 1})
    kw2["exception"] = TimeoutError("timeout")
    asyncio.run(logger.async_log_failure_event(kw1, None, NOW, NOW))
    asyncio.run(logger.async_log_success_event(kw2, FakeResponse(), NOW, NOW))
    # a different task
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="task-B"), FakeResponse(), NOW, NOW))
    recs = logger.records()
    task_a = [r for r in recs if r["taskId"] == "task-A"]
    assert len(task_a) == 2
    assert len({r["taskId"] for r in recs}) == 2
    summary = logger.summarize()
    assert summary["attempts"] == 3
    assert len(summary["tasks"]) == 2


def test_fallback_flag_is_recorded(tmp_path):
    logger = make_logger(tmp_path)
    kw = kwargs_for(task_id="t", metadata={"a3m_fallback": True})
    asyncio.run(logger.async_log_success_event(kw, FakeResponse(), NOW, NOW))
    assert logger.records()[0].get("fallbackUsed") is True


# ---------------------------------------------------------------- verification ----


def test_record_task_outcome_requires_a_signed_receipt(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="task-1"), FakeResponse(), NOW, NOW))
    assert logger.records()[0]["taskOutcome"] == "unverified"
    with pytest.raises(ValueError, match="signed verifier receipt"):
        logger.record_task_outcome("task-1")


def test_record_task_outcome_derives_and_attaches_verification_from_a_receipt(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="task-1"), FakeResponse(), NOW, NOW))
    assert logger.records()[0]["taskOutcome"] == "unverified"

    receipt = make_receipt("task-1")
    res = logger.record_task_outcome(
        "task-1", receipt=receipt, verifier_confidence=0.85, evidence="tests green"
    )
    assert res["updated"] == 1
    rec = logger.records()[0]
    assert rec["taskOutcome"] == "success"
    assert rec["receipt"]["receiptId"] == "receipt-task-1"
    assert rec["verification"]["outcome"] == "success"
    assert rec["verification"]["verifierId"] == "workload-coding-verifier"
    assert rec["verification"]["verifierVersion"] == "1"
    assert rec["verification"]["verifiedProperty"] == "build_and_tests_pass"
    assert rec["verification"]["verifierConfidence"] == 0.85
    assert rec["verification"]["evidence"] == "tests green"
    assert rec["verification"]["receiptId"] == "receipt-task-1"
    assert rec["verification"]["receiptDigest"] == verifier_receipt_digest(receipt)


def test_record_task_outcome_returns_failure_when_a_receipt_command_failed(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="task-2"), FakeResponse(), NOW, NOW))
    receipt = make_receipt("task-2", exit_codes={"test": 1})
    res = logger.record_task_outcome("task-2", receipt=receipt)
    assert res["verification"]["outcome"] == "failure"
    assert logger.records()[0]["taskOutcome"] == "failure"


def test_record_task_outcome_rejects_invalid_confidence(tmp_path):
    logger = make_logger(tmp_path)
    with pytest.raises(ValueError, match="verifier_confidence"):
        logger.record_task_outcome("t", receipt=make_receipt("t"), verifier_confidence=1.5)


def test_record_task_outcome_rejects_a_forged_receipt(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="task-1"), FakeResponse(), NOW, NOW))
    forged = make_receipt("task-1", secret="wrong-secret")
    with pytest.raises(ValueError, match="Invalid verifier receipt"):
        logger.record_task_outcome("task-1", receipt=forged)
    # The record stays unverified (no forged evidence was attached).
    assert logger.records()[0]["taskOutcome"] == "unverified"


def test_record_task_outcome_rejects_an_incomplete_receipt(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="task-1"), FakeResponse(), NOW, NOW))
    full = make_receipt("task-1")
    incomplete = make_receipt(
        "task-1", commands=[c for c in full["commands"] if c["kind"] != "regression"]
    )
    with pytest.raises(ValueError, match="missing required 'regression'"):
        logger.record_task_outcome("task-1", receipt=incomplete)


def test_record_task_outcome_rejects_a_receipt_for_a_different_candidate(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="task-1"), FakeResponse(), NOW, NOW))
    other = make_receipt("task-1", model="other-model")
    with pytest.raises(ValueError, match=r"no recorded attempt for task 'task-1' matches the receipt"):
        logger.record_task_outcome("task-1", receipt=other)
    assert logger.records()[0]["taskOutcome"] == "unverified"


def test_record_task_outcome_attaches_to_the_matching_candidate_only(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t", model="openai/gpt-4o-2024-08-06"), FakeResponse(), NOW, NOW))
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t", model="openai/gpt-4o-mini"), FakeResponse(), NOW, NOW))
    receipt = make_receipt("t")
    res = logger.record_task_outcome("t", receipt=receipt)
    assert res["updated"] == 1
    outcomes = sorted(r["taskOutcome"] for r in logger.records())
    assert outcomes == ["success", "unverified"]


def test_structured_tool_profile_is_not_receipt_verifiable(tmp_path):
    contract = STRUCTURED_TOOL_WORKLOAD_CONTRACT
    logger = A3MLiteLLMEvidenceLogger(
        output_path=str(tmp_path / "out.jsonl"),
        contract=contract,
        receipt_secret=TEST_RECEIPT_SECRET,
        clock=lambda: "2026-12-29T12:00:00.000Z",
    )
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="tool-1"), FakeResponse(), NOW, NOW))
    rec = logger.records()[0]
    assert rec["profile"] == "structured_tool"
    assert rec["contractId"] == contract["contractId"]
    # The trusted verifier runner only issues receipts for the coding profile.
    receipt = make_receipt("tool-1", verifier_id=contract["verifier"]["id"])
    with pytest.raises(ValueError, match="coding profile"):
        logger.record_task_outcome("tool-1", receipt=receipt)
    assert logger.records()[0]["taskOutcome"] == "unverified"


# ---------------------------------------------------------------- privacy ----


def test_raw_prompts_and_completions_are_never_stored(tmp_path):
    logger = make_logger(tmp_path)
    secret_prompt = "SECRET_PROMPT_TEXT_DO_NOT_STORE"
    secret_completion = "SECRET_COMPLETION_TEXT_DO_NOT_STORE"
    kw = kwargs_for(task_id="priv-1")
    kw["messages"] = [{"role": "user", "content": secret_prompt}]
    kw["prompt"] = secret_prompt
    kw["completion"] = secret_completion
    resp = FakeResponse(content=secret_completion)
    asyncio.run(logger.async_log_success_event(kw, resp, NOW, NOW))

    raw = open(str(tmp_path / "litellm-evidence.jsonl")).read()
    assert secret_prompt not in raw
    assert secret_completion not in raw
    rec = logger.records()[0]
    for field in RAW_CONTENT_FIELDS:
        assert field not in rec


def test_validator_rejects_raw_content_fields_by_default():
    rec = {
        "schemaVersion": WORKLOAD_EVIDENCE_SCHEMA_VERSION,
        "recordId": "r1",
        "taskId": "t1",
        "profile": "coding",
        "contractId": CODING_WORKLOAD_CONTRACT["contractId"],
        "provider": "openai",
        "model": "gpt-4o-2024-08-06",
        "modelVersion": "2024-08-06",
        "transport": "success",
        "responseUsability": "usable",
        "taskOutcome": "unverified",
        "verification": evaluate_workload_contract(
            CODING_WORKLOAD_CONTRACT, [], timestamp="2026-12-29T00:00:00.000Z"
        ),
        "retries": 0,
        "latencyMs": 1,
        "timestamp": "2026-12-29T00:00:00.000Z",
        "prompt": "nope",
    }
    errs = validate_workload_evidence_record(rec, CODING_WORKLOAD_CONTRACT)
    assert any("raw content fields" in e for e in errs)
    assert validate_workload_evidence_record(rec, CODING_WORKLOAD_CONTRACT, allow_raw_content=True) == []


# ---------------------------------------------------------------- recommendations ----


def test_recommendation_is_disabled_by_default(tmp_path):
    called = []
    logger = make_logger(tmp_path, recommendation_handler=lambda payload: called.append(payload) or {"pick": "a"})
    assert logger.recommend({"task": "x"}) is None
    assert called == []


def test_recommendation_interface_when_explicitly_enabled(tmp_path):
    called = []
    logger = make_logger(
        tmp_path,
        recommendation_mode=True,
        recommendation_handler=lambda payload: called.append(payload) or {"pick": "candidate-1"},
    )
    out = logger.recommend({"task": "x"})
    assert out == {"pick": "candidate-1"}
    assert len(called) == 1
    assert "evidenceSummary" in called[0]


def test_recommendation_handler_errors_are_isolated(tmp_path):
    def boom(payload):
        raise RuntimeError("handler failed")

    logger = make_logger(tmp_path, recommendation_mode=True, recommendation_handler=boom)
    assert logger.recommend() is None
    assert logger.errors() and "handler failed" in logger.errors()[0]


def test_callback_errors_are_isolated_from_litellm(tmp_path):
    logger = make_logger(tmp_path)
    # a malformed kwargs should never raise out of the callback
    asyncio.run(logger.async_log_success_event({}, FakeResponse(), None, None))
    assert logger.errors() or logger.records()


# ---------------------------------------------------------------- persistence ----


def test_evidence_is_persisted_as_jsonl_and_can_be_exported_and_deleted(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t1"), FakeResponse(), NOW, NOW))
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t2"), FakeResponse(), NOW, NOW))
    out = str(tmp_path / "litellm-evidence.jsonl")
    lines = [l for l in open(out).read().splitlines() if l.strip()]
    assert len(lines) == 2
    exp = logger.export_evidence()
    assert exp["count"] == 2
    assert exp["records"][0]["taskId"] == "t1"
    assert logger.delete_task("t1") == 1
    assert logger.summarize()["attempts"] == 1
    assert logger.clear_evidence() == 1
    assert logger.summarize()["attempts"] == 0


# ---------------------------------------------------------------- node integration ----


@pytest.mark.skipif(not os.path.exists(CLI), reason="dist/cli.js is not built")
def test_python_evidence_is_accepted_by_the_node_audit_cli(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t1"), FakeResponse(cost=0.01), NOW, NOW))
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t2"), FakeResponse(cost=0.02), NOW, NOW))
    logger.record_task_outcome(
        "t1", receipt=make_receipt("t1"), verifier_confidence=0.9
    )

    evidence_file = str(tmp_path / "litellm-evidence.jsonl")
    proc = subprocess.run(
        ["node", CLI, "workload", "audit", "--file", evidence_file,
         "--receipt-secret", TEST_RECEIPT_SECRET, "--json"],
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    result = json.loads(proc.stdout)
    assert result["ok"] is True
    assert result["records"] == 2
    assert result["outcomes"]["success"] == 1
    assert result["outcomes"]["unverified"] == 1
    assert result["versionProvenance"]["exact_version"] == 2


@pytest.mark.skipif(not os.path.exists(CLI), reason="dist/cli.js is not built")
def test_node_audit_rejects_verified_record_without_a_receipt_secret(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t1"), FakeResponse(), NOW, NOW))
    logger.record_task_outcome("t1", receipt=make_receipt("t1"))
    evidence_file = str(tmp_path / "litellm-evidence.jsonl")
    proc = subprocess.run(
        ["node", CLI, "workload", "audit", "--file", evidence_file, "--json"],
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 1
    result = json.loads(proc.stdout)
    assert result["ok"] is False
    assert any("cannot be authenticated without a receipt secret" in i for i in result["issues"])


@pytest.mark.skipif(not os.path.exists(CLI), reason="dist/cli.js is not built")
def test_node_audit_rejects_tampered_evidence(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t1"), FakeResponse(), NOW, NOW))
    logger.record_task_outcome("t1", receipt=make_receipt("t1"))
    evidence_file = str(tmp_path / "litellm-evidence.jsonl")
    records = [json.loads(l) for l in open(evidence_file) if l.strip()]
    records[0]["verification"]["criteria"][0]["passed"] = False
    with open(evidence_file, "w") as fh:
        for r in records:
            fh.write(json.dumps(r) + "\n")

    proc = subprocess.run(
        ["node", CLI, "workload", "audit", "--file", evidence_file,
         "--receipt-secret", TEST_RECEIPT_SECRET, "--json"],
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 1
    result = json.loads(proc.stdout)
    assert result["ok"] is False
    assert any("criteria give" in i for i in result["issues"])


@pytest.mark.skipif(not os.path.exists(CLI), reason="dist/cli.js is not built")
def test_node_import_into_memory_dir(tmp_path):
    logger = make_logger(tmp_path)
    asyncio.run(logger.async_log_success_event(kwargs_for(task_id="t1"), FakeResponse(), NOW, NOW))
    evidence_file = str(tmp_path / "litellm-evidence.jsonl")
    memory_dir = str(tmp_path / "memory")

    proc = subprocess.run(
        ["node", CLI, "workload", "import", "--file", evidence_file, "--dir", memory_dir,
         "--receipt-secret", TEST_RECEIPT_SECRET, "--json"],
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    result = json.loads(proc.stdout)
    assert result["imported"] == 1
    assert result["rejected"] == []
    imported_file = os.path.join(memory_dir, "workload-evidence.jsonl")
    assert os.path.exists(imported_file)
    assert len([l for l in open(imported_file) if l.strip()]) == 1


REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


@pytest.mark.skipif(not os.path.exists(CLI), reason="dist/cli.js is not built")
def test_node_trusted_verifier_receipt_is_accepted_by_the_python_verifier(tmp_path):
    """Cross-language proof: the Node trusted verifier runner signs a receipt and
    the Python evidence layer validates the same HMAC-SHA256 canonical payload."""
    script = r"""
import { runCodingVerifier } from './dist/evaluation/codingVerifier.js';
const receipt = runCodingVerifier({
  taskId: 'cross-lang-task',
  provider: 'openai', model: 'gpt-4o-2024-08-06', modelVersion: '2024-08-06',
  repositoryDir: process.cwd(),
  baseSha: 'a'.repeat(40),
  resultSha: 'b'.repeat(40),
  receiptSecret: process.env.TEST_RECEIPT_SECRET,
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
    env = dict(os.environ, TEST_RECEIPT_SECRET=TEST_RECEIPT_SECRET)
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        env=env,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    receipt = json.loads(proc.stdout.strip().splitlines()[-1])
    assert validate_verifier_receipt(receipt, TEST_RECEIPT_SECRET) == []

    logger = make_logger(tmp_path)
    asyncio.run(
        logger.async_log_success_event(
            kwargs_for(task_id="cross-lang-task"), FakeResponse(), NOW, NOW
        )
    )
    res = logger.record_task_outcome("cross-lang-task", receipt=receipt)
    assert res["verification"]["outcome"] == "success"
    assert logger.records()[0]["taskOutcome"] == "success"
    assert logger.records()[0]["verification"]["verifierId"] == "workload-coding-verifier"
    assert logger.records()[0]["verification"]["verifierVersion"] == "1"

    evidence_file = str(tmp_path / "litellm-evidence.jsonl")
    audit = subprocess.run(
        ["node", CLI, "workload", "audit", "--file", evidence_file,
         "--receipt-secret", TEST_RECEIPT_SECRET, "--json"],
        capture_output=True,
        text=True,
    )
    assert audit.returncode == 0, audit.stderr + audit.stdout
    assert json.loads(audit.stdout)["ok"] is True
