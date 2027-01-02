"""
Optional LiteLLM -> A3M execution-memory evidence integration.

This module is a plug-in for an existing LiteLLM deployment. It does NOT replace
LiteLLM's routing or gateway functionality, does not intervene in routing by
default, and does not require A3M to be the primary gateway.

What it does
-------------
1. Receives execution events from LiteLLM through LiteLLM's own callback hooks
   (``async_log_success_event`` / ``async_log_failure_event`` and the sync
   ``log_success_event`` / ``log_failure_event`` variants).
2. Normalizes provider / model / model-version identity using the same rules as
   A3M's ``src/identity/modelVersionProvenance.ts`` (ADR-008).
3. Records logical requests, attempts, retries and fallbacks, linking every
   attempt to one logical task id.
4. Accepts externally verified task outcomes (``record_task_outcome``) and
   preserves the verifier's provenance and confidence.
5. Optionally exposes an explainable routing recommendation through an explicit
   handler that is disabled by default.

Privacy and safety
--------------------
- Raw prompts and completions are never read or stored. The only fields copied
  from LiteLLM are metadata: provider, model, version, transport outcome,
  usability, token usage, cost, latency, retries and ids.
- No network calls are made. Evidence is written to a local JSONL file that A3M
  can audit (``a3m-router workload audit --file <path>``).
- A successful HTTP response is NEVER treated as task success: the task outcome
  stays ``unverified`` until an external verifier records one.
- Every callback is failure-isolated: an exception inside the evidence layer is
  swallowed (and counted) so it can never affect a LiteLLM request.
- Recommendation mode is disabled by default and can never change LiteLLM's
  routing unless the user explicitly wires the returned recommendation.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence

WORKLOAD_EVIDENCE_SCHEMA_VERSION = "workload-evidence-v1"
WORKLOAD_VERIFICATION_SCHEMA_VERSION = "workload-verification-v1"
WORKLOAD_PROFILE_VERSION = "workload-profile-v1"

UNKNOWN_MODEL_VERSION = "unknown"

#: Fields that would carry raw prompt / completion content. Rejected by default.
RAW_CONTENT_FIELDS = (
    "prompt",
    "promptText",
    "messages",
    "completion",
    "completionText",
    "response",
    "responseText",
    "rawResponse",
    "input",
    "output",
    "content",
    "text",
)

MODEL_VERSION_SOURCES = (
    "exact_version",
    "configured_version",
    "mutable_alias",
    "unknown_version",
)

TRANSPORT_OUTCOMES = (
    "success",
    "provider_error",
    "timeout",
    "rate_limited",
    "cancelled",
    "unknown",
)

RESPONSE_USABILITIES = ("usable", "empty", "malformed", "tool_call")
TASK_OUTCOMES = ("success", "partial", "failure", "unverified")

VERIFIER_RECEIPT_SCHEMA_VERSION = "verifier-receipt-v1"
VERIFIER_COMMAND_KINDS = ("build", "test", "acceptance", "regression")


# ============================================================
# Contract profiles (mirrors src/evaluation/workloadContract.ts)
# ============================================================


def _coding_contract() -> Dict[str, Any]:
    return {
        "schemaVersion": "workload-contract-v1",
        "contractId": "workload/coding/build-and-tests",
        "profile": "coding",
        "profileVersion": WORKLOAD_PROFILE_VERSION,
        "verifiedProperty": "build_and_tests_pass",
        "verifier": {
            "kind": "deterministic",
            "id": "workload-coding-verifier",
            "version": "1",
            "description": (
                "Runs the build, the task test command, an independent acceptance "
                "check and the regression suite."
            ),
        },
        "criteria": [
            {
                "id": "build_succeeds",
                "description": "The project builds/compiles after the change.",
                "kind": "build",
                "required": True,
            },
            {
                "id": "tests_pass",
                "description": "The test command provided with the task passes.",
                "kind": "test",
                "required": True,
            },
            {
                "id": "independent_acceptance",
                "description": "An independent acceptance check (held-out tests) passes.",
                "kind": "acceptance",
                "required": True,
            },
            {
                "id": "no_regression",
                "description": "Previously passing tests still pass.",
                "kind": "regression",
                "required": True,
            },
        ],
        "allowLlmJudge": False,
    }


def _structured_tool_contract() -> Dict[str, Any]:
    return {
        "schemaVersion": "workload-contract-v1",
        "contractId": "workload/structured_tool/schema-and-postconditions",
        "profile": "structured_tool",
        "profileVersion": WORKLOAD_PROFILE_VERSION,
        "verifiedProperty": "tool_call_schema_and_postconditions",
        "verifier": {
            "kind": "schema",
            "id": "workload-structured-tool-verifier",
            "version": "1",
            "description": (
                "Checks tool selection, argument schema validity, tool execution "
                "and required postconditions."
            ),
        },
        "criteria": [
            {
                "id": "tool_selection",
                "description": "The model selected the correct tool.",
                "kind": "tool_selection",
                "required": True,
            },
            {
                "id": "arguments_schema_valid",
                "description": "The tool arguments validate against the tool schema.",
                "kind": "schema_validity",
                "required": True,
            },
            {
                "id": "tool_execution_succeeded",
                "description": "The tool executed successfully.",
                "kind": "tool_execution",
                "required": True,
            },
            {
                "id": "postconditions_met",
                "description": "The required postconditions hold after execution.",
                "kind": "postcondition",
                "required": True,
            },
        ],
        "allowLlmJudge": False,
    }


CODING_WORKLOAD_CONTRACT = _coding_contract()
STRUCTURED_TOOL_WORKLOAD_CONTRACT = _structured_tool_contract()

WORKLOAD_CONTRACTS = {
    CODING_WORKLOAD_CONTRACT["contractId"]: CODING_WORKLOAD_CONTRACT,
    STRUCTURED_TOOL_WORKLOAD_CONTRACT["contractId"]: STRUCTURED_TOOL_WORKLOAD_CONTRACT,
}


# ============================================================
# Model-version provenance (mirrors src/identity/modelVersionProvenance.ts)
# ============================================================

_ISO_DATE_RE = re.compile(r"(?:^|[-@_.])(\d{4})-(\d{2})-(\d{2})$")
_COMPACT_DATE_RE = re.compile(r"(?:^|[-@_.])(\d{4})(\d{2})(\d{2})$")


def extract_immutable_model_version(model: Optional[str]) -> Optional[str]:
    """Extract a dated snapshot token from an immutable model identifier.

    Recognises ``...-YYYY-MM-DD`` and ``...-YYYYMMDD`` only. A year alone, a
    marketing name or a ``-latest`` alias is never a version.
    """
    if not isinstance(model, str):
        return None
    m = model.strip()
    if not m:
        return None
    iso = _ISO_DATE_RE.search(m)
    if iso:
        month, day = int(iso.group(2)), int(iso.group(3))
        if 1 <= month <= 12 and 1 <= day <= 31:
            return f"{iso.group(1)}-{iso.group(2)}-{iso.group(3)}"
    compact = _COMPACT_DATE_RE.search(m)
    if compact:
        month, day = int(compact.group(2)), int(compact.group(3))
        if 1 <= month <= 12 and 1 <= day <= 31:
            return f"{compact.group(1)}{compact.group(2)}{compact.group(3)}"
    return None


def normalize_model_identity(
    provider: Optional[str],
    model: Optional[str],
    configured_versions: Optional[Dict[str, str]] = None,
    runtime_exact_version: Optional[str] = None,
    runtime_evidence: Optional[str] = None,
) -> Dict[str, str]:
    """Resolve provider/model/modelVersion with the same rules as ADR-008.

    Resolution order: provider-reported exact version -> configured version ->
    immutable dated model identifier -> mutable alias (unknown placeholder) ->
    unknown version.
    """
    prov = (provider or "").strip() or "unknown"
    raw_model = (model or "").strip() or "unknown"
    model_name = raw_model.split("/", 1)[1] if "/" in raw_model else raw_model

    if runtime_exact_version:
        v = str(runtime_exact_version).strip()
        if v:
            return {
                "provider": prov,
                "model": model_name,
                "modelVersion": v,
                "modelVersionSource": "exact_version",
                "modelVersionEvidence": runtime_evidence or "provider-response",
            }

    if configured_versions:
        configured = configured_versions.get(raw_model) or configured_versions.get(model_name)
        if isinstance(configured, str) and configured.strip():
            return {
                "provider": prov,
                "model": model_name,
                "modelVersion": configured.strip(),
                "modelVersionSource": "configured_version",
                "modelVersionEvidence": "provider.modelVersions",
            }

    immutable = extract_immutable_model_version(model_name)
    if immutable:
        return {
            "provider": prov,
            "model": model_name,
            "modelVersion": immutable,
            "modelVersionSource": "exact_version",
            "modelVersionEvidence": "immutable-model-identifier",
        }

    if model_name and model_name != UNKNOWN_MODEL_VERSION:
        return {
            "provider": prov,
            "model": model_name,
            "modelVersion": UNKNOWN_MODEL_VERSION,
            "modelVersionSource": "mutable_alias",
            "modelVersionEvidence": "mutable-model-alias",
        }

    return {
        "provider": prov,
        "model": model_name,
        "modelVersion": UNKNOWN_MODEL_VERSION,
        "modelVersionSource": "unknown_version",
        "modelVersionEvidence": "",
    }


def candidate_identity(provider: str, model: str, model_version: str) -> str:
    return f"{provider}/{model}@{model_version}"


# ============================================================
# Contract evaluation and validation
# ============================================================


def _is_iso_timestamp(value: Any) -> bool:
    if not isinstance(value, str) or not value:
        return False
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def evaluate_workload_contract(
    contract: Dict[str, Any],
    criterion_results: Sequence[Dict[str, Any]],
    timestamp: Optional[str] = None,
    evidence: Optional[str] = None,
    llm_judge_used: Optional[bool] = None,
) -> Dict[str, Any]:
    """Derive a verification from per-criterion results.

    Outcome rules: any required criterion failed -> ``failure``; all required
    passed -> ``success``; otherwise ``unverified``. A missing criterion result
    is "not evaluated" - never a pass and never a failure.
    """
    if llm_judge_used and not contract.get("allowLlmJudge", False):
        raise ValueError(
            "This contract does not allow an LLM judge as a verifier (allowLlmJudge is false)"
        )

    declared = {c["id"]: c for c in contract["criteria"]}
    results: Dict[str, Dict[str, Any]] = {}
    for r in criterion_results:
        cid = r.get("criterionId")
        if cid not in declared:
            raise ValueError(f"Unknown criterion '{cid}' for contract {contract['contractId']}")
        if cid in results:
            raise ValueError(f"Duplicate criterion result '{cid}'")
        results[cid] = r

    required = [c for c in contract["criteria"] if c.get("required")]
    any_failed = any(results.get(c["id"], {}).get("passed") is False for c in required)
    all_passed = bool(required) and all(
        results.get(c["id"], {}).get("passed") is True for c in required
    )
    outcome = "failure" if any_failed else ("success" if all_passed else "unverified")

    criteria = [results[c["id"]] for c in contract["criteria"] if c["id"] in results]

    verification: Dict[str, Any] = {
        "schemaVersion": WORKLOAD_VERIFICATION_SCHEMA_VERSION,
        "contractId": contract["contractId"],
        "verifierId": contract["verifier"]["id"],
        "verifierVersion": contract["verifier"]["version"],
        "verifiedProperty": contract["verifiedProperty"],
        "criteria": criteria,
        "outcome": outcome,
        "timestamp": timestamp or _now_iso(),
    }
    if evidence is not None:
        verification["evidence"] = evidence
    if llm_judge_used is not None:
        verification["llmJudgeUsed"] = bool(llm_judge_used)
    return verification


def validate_workload_verification(
    contract: Dict[str, Any], verification: Any
) -> List[str]:
    if not isinstance(verification, dict):
        return ["<not an object>"]
    errors: List[str] = []
    if verification.get("schemaVersion") != WORKLOAD_VERIFICATION_SCHEMA_VERSION:
        errors.append("schemaVersion")
    if verification.get("contractId") != contract["contractId"]:
        errors.append("contractId (mismatch)")
    if verification.get("verifierId") != contract["verifier"]["id"]:
        errors.append("verifierId (mismatch)")
    if verification.get("verifierVersion") != contract["verifier"]["version"]:
        errors.append("verifierVersion (mismatch)")
    if verification.get("verifiedProperty") != contract["verifiedProperty"]:
        errors.append("verifiedProperty (mismatch)")
    if not _is_iso_timestamp(verification.get("timestamp")):
        errors.append("timestamp")
    if verification.get("llmJudgeUsed") is True and not contract.get("allowLlmJudge", False):
        errors.append("llmJudgeUsed (contract forbids an LLM judge)")
    if verification.get("verifierConfidence") is not None:
        errors.append(
            "verifierConfidence (not accepted: caller-supplied confidence is not authenticated by the verifier policy)"
        )

    criteria = verification.get("criteria")
    if not isinstance(criteria, list):
        errors.append("criteria")
    else:
        declared = {c["id"] for c in contract["criteria"]}
        seen = set()
        for i, r in enumerate(criteria):
            if not isinstance(r, dict):
                errors.append(f"criteria[{i}]")
                continue
            cid = r.get("criterionId")
            if cid not in declared:
                errors.append(f"criteria[{i}].criterionId (not declared by the contract)")
            if cid in seen:
                errors.append(f"criteria[{i}].criterionId (duplicate)")
            seen.add(cid)
            if r.get("passed") not in (True, False, None):
                errors.append(f"criteria[{i}].passed")

        required = [c for c in contract["criteria"] if c.get("required")]
        by_id = {r.get("criterionId"): r for r in criteria if isinstance(r, dict)}
        any_failed = any(by_id.get(c["id"], {}).get("passed") is False for c in required)
        all_passed = bool(required) and all(
            by_id.get(c["id"], {}).get("passed") is True for c in required
        )
        expected = "failure" if any_failed else ("success" if all_passed else "unverified")
        if verification.get("outcome") != expected:
            errors.append(
                f"outcome (recorded '{verification.get('outcome')}', criteria give '{expected}')"
            )
    return errors


# ============================================================
# Verifier receipts (mirrors src/evaluation/verifierReceipt.ts)
# ============================================================


def canonical_json(value: Any) -> str:
    """Canonical JSON identical to the TypeScript ``canonicalJson`` helper.

    Keys are sorted, no whitespace, and non-ASCII is kept literal; ``undefined``
    (``None`` here) values are omitted.
    """
    if isinstance(value, dict):
        items = {k: v for k, v in value.items() if v is not None}
        return json.dumps(items, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _receipt_signing_payload(receipt: Dict[str, Any]) -> str:
    payload = {k: v for k, v in receipt.items() if k != "signature"}
    return canonical_json(payload)


def verify_verifier_receipt_signature(receipt: Any, secret: Optional[str]) -> bool:
    """Constant-time check of the HMAC-SHA256 receipt signature."""
    if not isinstance(receipt, dict) or not isinstance(secret, str) or not secret:
        return False
    signature = receipt.get("signature")
    if not isinstance(signature, str) or not signature:
        return False
    expected = hmac.new(
        secret.encode("utf-8"),
        _receipt_signing_payload(receipt).encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, signature)


def verifier_receipt_digest(receipt: Dict[str, Any]) -> str:
    return hashlib.sha256(canonical_json(receipt).encode("utf-8")).hexdigest()


def validate_verifier_receipt(
    receipt: Any,
    secret: Optional[str],
    expected_task_id: Optional[str] = None,
    expected_candidate_id: Optional[str] = None,
    expected_verifier_id: Optional[str] = None,
    expected_verifier_version: Optional[str] = None,
    expected_trajectory_id: Optional[str] = None,
    expected_attempt_id: Optional[str] = None,
    expected_attempt_ids: Optional[List[str]] = None,
    expected_policy_digest: Optional[str] = None,
) -> List[str]:
    """Validate completeness, binding and signature of a verifier receipt."""
    if not isinstance(receipt, dict):
        return ["<not an object>"]
    errors: List[str] = []
    if receipt.get("schemaVersion") != VERIFIER_RECEIPT_SCHEMA_VERSION:
        errors.append("schemaVersion")
    for field in ("receiptId", "taskId", "candidateId", "provider", "model", "modelVersion"):
        v = receipt.get(field)
        if not isinstance(v, str) or not v.strip():
            errors.append(field)
    if not isinstance(receipt.get("trajectoryId"), str) or not receipt.get("trajectoryId").strip():
        errors.append("trajectoryId")
    attempt_ids = receipt.get("attemptIds")
    if (
        not isinstance(attempt_ids, list)
        or len(attempt_ids) == 0
        or not all(isinstance(a, str) and a.strip() for a in attempt_ids)
    ):
        errors.append("attemptIds (must be a non-empty array of attempt record ids)")
    policy_digest = receipt.get("policyDigest")
    if not isinstance(policy_digest, str) or not re.match(r"^[0-9a-f]{64}$", policy_digest):
        errors.append("policyDigest (must be a 64-char lowercase hex SHA-256)")
    repo = receipt.get("repository")
    if not isinstance(repo, dict):
        errors.append("repository")
    else:
        for k in ("baseSha", "resultSha"):
            v = repo.get(k)
            if not isinstance(v, str) or not re.match(r"^[0-9a-f]{40}$", v):
                errors.append(f"repository.{k} (must be a 40-char lowercase hex SHA)")
    verifier = receipt.get("verifier")
    if not isinstance(verifier, dict):
        errors.append("verifier")
    else:
        if not isinstance(verifier.get("id"), str) or not verifier.get("id"):
            errors.append("verifier.id")
        if not isinstance(verifier.get("version"), str) or not verifier.get("version"):
            errors.append("verifier.version")
    env = receipt.get("environment")
    if not isinstance(env, dict):
        errors.append("environment")
    else:
        for k in ("node", "platform", "arch"):
            if not isinstance(env.get(k), str) or not env.get(k):
                errors.append(f"environment.{k}")
    artifacts = receipt.get("artifacts")
    if not isinstance(artifacts, list):
        errors.append("artifacts")
    else:
        for i, art in enumerate(artifacts):
            if not isinstance(art, dict):
                errors.append(f"artifacts[{i}]")
                continue
            if not isinstance(art.get("path"), str) or not art.get("path"):
                errors.append(f"artifacts[{i}].path")
            sha = art.get("sha256")
            if not isinstance(sha, str) or not re.match(r"^[0-9a-f]{64}$", sha):
                errors.append(f"artifacts[{i}].sha256 (must be a 64-char lowercase hex SHA-256)")
    if not _is_iso_timestamp(receipt.get("executedAt")):
        errors.append("executedAt")
    commands = receipt.get("commands")
    if not isinstance(commands, list):
        errors.append("commands")
    else:
        seen: Dict[str, int] = {}
        for i, c in enumerate(commands):
            if not isinstance(c, dict):
                errors.append(f"commands[{i}]")
                continue
            kind = c.get("kind")
            if kind not in VERIFIER_COMMAND_KINDS:
                errors.append(f"commands[{i}].kind")
            else:
                seen[kind] = seen.get(kind, 0) + 1
            argv = c.get("argv")
            if not (isinstance(argv, list) and argv and all(isinstance(x, str) for x in argv)):
                errors.append(f"commands[{i}].argv")
            if not isinstance(c.get("command"), str) or not c.get("command"):
                errors.append(f"commands[{i}].command")
            ec = c.get("exitCode")
            if not isinstance(ec, int) or isinstance(ec, bool) or ec < 0:
                errors.append(f"commands[{i}].exitCode")
        for kind in VERIFIER_COMMAND_KINDS:
            n = seen.get(kind, 0)
            if n == 0:
                errors.append(f"commands (missing required '{kind}' command)")
            if n > 1:
                errors.append(f"commands (duplicate '{kind}' command)")

    if expected_task_id is not None and receipt.get("taskId") != expected_task_id:
        errors.append("taskId (does not match the task)")
    if expected_candidate_id is not None and receipt.get("candidateId") != expected_candidate_id:
        errors.append("candidateId (does not match the candidate)")
    if (
        expected_verifier_id is not None
        and (verifier or {}).get("id") != expected_verifier_id
    ):
        errors.append("verifier.id (does not match the contract)")
    if (
        expected_verifier_version is not None
        and (verifier or {}).get("version") != expected_verifier_version
    ):
        errors.append("verifier.version (does not match the contract)")
    if (
        expected_trajectory_id is not None
        and receipt.get("trajectoryId") != expected_trajectory_id
    ):
        errors.append("trajectoryId (does not match the trajectory)")
    if expected_attempt_id is not None:
        actual = receipt.get("attemptIds") if isinstance(receipt.get("attemptIds"), list) else []
        if expected_attempt_id not in actual:
            errors.append("attemptIds (do not include this attempt)")
    if expected_attempt_ids is not None:
        expected = sorted(expected_attempt_ids)
        actual = sorted(receipt.get("attemptIds") or [])
        if actual != expected:
            errors.append("attemptIds (do not match the trajectory attempts)")
    if (
        expected_policy_digest is not None
        and receipt.get("policyDigest") != expected_policy_digest
    ):
        errors.append("policyDigest (does not match the locked policy)")

    if not verify_verifier_receipt_signature(receipt, secret):
        errors.append("signature (does not verify: receipt was forged or modified)")
    return errors


def criteria_from_receipt(receipt: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Map a verified receipt's exit codes to the coding contract's criteria."""
    by_kind = {c.get("kind"): c for c in receipt.get("commands", [])}
    mapping = [
        ("build_succeeds", "build"),
        ("tests_pass", "test"),
        ("independent_acceptance", "acceptance"),
        ("no_regression", "regression"),
    ]
    out = []
    for criterion_id, kind in mapping:
        cmd = by_kind.get(kind)
        item: Dict[str, Any] = {
            "criterionId": criterion_id,
            "passed": (cmd.get("exitCode") == 0) if cmd else None,
        }
        if cmd:
            item["detail"] = f"exit {cmd.get('exitCode')}: {cmd.get('command')}"
        out.append(item)
    return out


def _collect_raw_content_fields(value: Any, path: str = "") -> List[str]:
    if isinstance(value, dict):
        out: List[str] = []
        for key, val in value.items():
            here = f"{path}.{key}" if path else str(key)
            if key in RAW_CONTENT_FIELDS:
                out.append(here)
            elif isinstance(val, (dict, list)):
                out.extend(_collect_raw_content_fields(val, here))
        return out
    if isinstance(value, list):
        out = []
        for i, item in enumerate(value):
            out.extend(_collect_raw_content_fields(item, f"{path}[{i}]"))
        return out
    return []


def validate_workload_evidence_record(
    record: Any,
    contract: Optional[Dict[str, Any]] = None,
    allow_raw_content: bool = False,
    receipt_secret: Optional[str] = None,
) -> List[str]:
    if not isinstance(record, dict):
        return ["<not an object>"]
    errors: List[str] = []
    if record.get("schemaVersion") != WORKLOAD_EVIDENCE_SCHEMA_VERSION:
        errors.append("schemaVersion")
    for field in ("recordId", "taskId", "profile", "contractId", "provider", "model", "modelVersion"):
        v = record.get(field)
        if not isinstance(v, str) or not v.strip():
            errors.append(field)
    if not _is_iso_timestamp(record.get("timestamp")):
        errors.append("timestamp")
    if record.get("transport") not in TRANSPORT_OUTCOMES:
        errors.append("transport")
    if record.get("responseUsability") not in RESPONSE_USABILITIES:
        errors.append("responseUsability")
    if record.get("taskOutcome") not in TASK_OUTCOMES:
        errors.append("taskOutcome")
    retries = record.get("retries")
    if not isinstance(retries, int) or isinstance(retries, bool) or retries < 0:
        errors.append("retries")
    latency = record.get("latencyMs")
    if not isinstance(latency, (int, float)) or isinstance(latency, bool) or latency < 0:
        errors.append("latencyMs")
    if not allow_raw_content:
        raw = _collect_raw_content_fields(record)
        if raw:
            errors.append("raw content fields are not stored by default: " + ", ".join(raw))
    verification = record.get("verification")
    if not isinstance(verification, dict):
        errors.append("verification")
    else:
        if contract is not None:
            for e in validate_workload_verification(contract, verification):
                errors.append("verification." + e)
        else:
            if verification.get("contractId") != record.get("contractId"):
                errors.append("verification.contractId (mismatch)")
            if not verification.get("verifierId"):
                errors.append("verification.verifierId")
            if not verification.get("verifierVersion"):
                errors.append("verification.verifierVersion")
            if not verification.get("verifiedProperty"):
                errors.append("verification.verifiedProperty")
        if verification.get("outcome") != record.get("taskOutcome"):
            errors.append("taskOutcome (does not match verification outcome)")

    # A verified (non-unverified) outcome must be backed by a signed receipt.
    receipt = record.get("receipt")
    is_verified_outcome = record.get("taskOutcome") != "unverified"
    if not receipt:
        if is_verified_outcome:
            errors.append("receipt (required for a verified outcome)")
    elif not receipt_secret:
        errors.append("receipt (cannot be authenticated without a receipt secret)")
    else:
        expected_candidate_id = (
            f"{record.get('provider')}/{record.get('model')}@{record.get('modelVersion')}"
        )
        expected_verifier_id = contract["verifier"]["id"] if contract else None
        expected_verifier_version = contract["verifier"]["version"] if contract else None
        receipt_errors = validate_verifier_receipt(
            receipt,
            receipt_secret,
            expected_task_id=record.get("taskId"),
            expected_candidate_id=expected_candidate_id,
            expected_verifier_id=expected_verifier_id,
            expected_verifier_version=expected_verifier_version,
            expected_trajectory_id=record.get("trajectoryId"),
            expected_attempt_id=record.get("recordId"),
        )
        for e in receipt_errors:
            errors.append("receipt." + e)
        if not receipt_errors:
            if verification.get("receiptId") != receipt.get("receiptId"):
                errors.append("verification.receiptId (does not match the receipt)")
            if verification.get("receiptDigest") != verifier_receipt_digest(receipt):
                errors.append("verification.receiptDigest (does not match the receipt)")
            expected_criteria = {c["criterionId"]: c["passed"] for c in criteria_from_receipt(receipt)}
            recorded = {
                c.get("criterionId"): c.get("passed")
                for c in (verification.get("criteria") or [])
                if isinstance(c, dict)
            }
            for cid, passed in expected_criteria.items():
                if recorded.get(cid) != passed:
                    errors.append(
                        f"verification.criteria['{cid}'] (recorded {recorded.get(cid)}, receipt proves {passed})"
                    )
    return errors


# ============================================================================
# LiteLLM evidence logger
# ============================================================================


def _get_first(mapping: Any, *keys: str, default: Any = None) -> Any:
    """Safely read the first present key from one or more dict-like objects."""
    if not isinstance(mapping, dict):
        return default
    for k in keys:
        if k in mapping and mapping[k] is not None:
            return mapping[k]
    return default


def _status_code_of(exc: Any) -> Optional[int]:
    code = getattr(exc, "status_code", None)
    if isinstance(code, int):
        return code
    code = getattr(exc, "http_status", None)
    if isinstance(code, int):
        return code
    response = getattr(exc, "response", None)
    if response is not None:
        code = getattr(response, "status_code", None)
        if isinstance(code, int):
            return code
    return None


def classify_transport_on_error(exc: Any) -> str:
    """Map a LiteLLM exception to an A3M transport outcome."""
    if exc is None:
        return "unknown"
    name = type(exc).__name__.lower()
    if "timeout" in name:
        return "timeout"
    if "ratelimit" in name or "rate_limit" in name:
        return "rate_limited"
    if "cancel" in name or "abort" in name:
        return "cancelled"
    code = _status_code_of(exc)
    if code == 429:
        return "rate_limited"
    if code is not None and (400 <= code < 600):
        return "provider_error"
    if "connection" in name or "api" in name:
        return "provider_error"
    return "unknown"


def classify_usability(response_obj: Any) -> str:
    """Classify the response payload usability without reading the text content."""
    if response_obj is None:
        return "empty"
    choices = getattr(response_obj, "choices", None)
    if choices is None and isinstance(response_obj, dict):
        choices = response_obj.get("choices")
    if not choices:
        return "malformed"
    try:
        first = choices[0]
        message = getattr(first, "message", None)
        if message is None and isinstance(first, dict):
            message = first.get("message")
        tool_calls = getattr(message, "tool_calls", None)
        if tool_calls is None and isinstance(message, dict):
            tool_calls = message.get("tool_calls")
        if tool_calls:
            return "tool_call"
        content = getattr(message, "content", None)
        if content is None and isinstance(message, dict):
            content = message.get("content")
        if content is None or (isinstance(content, str) and not content.strip()):
            return "empty"
        return "usable"
    except Exception:
        return "malformed"


def _usage_tokens(response_obj: Any) -> Dict[str, Optional[int]]:
    usage = getattr(response_obj, "usage", None)
    if usage is None and isinstance(response_obj, dict):
        usage = response_obj.get("usage")
    if usage is None:
        return {
            "promptTokens": None,
            "completionTokens": None,
            "cacheReadTokens": None,
            "cacheWriteTokens": None,
        }

    def read(obj: Any, *names: str) -> Optional[int]:
        for name in names:
            v = obj.get(name) if isinstance(obj, dict) else getattr(obj, name, None)
            if isinstance(v, int):
                return int(v)
        return None

    prompt = read(usage, "prompt_tokens")
    completion = read(usage, "completion_tokens")

    # Cache telemetry: LiteLLM/OpenAI expose cached prompt tokens in a nested
    # details object; Anthropic-style usage uses cache_read_input_tokens /
    # cache_creation_input_tokens. Missing stays None - never zero.
    details = None
    if isinstance(usage, dict):
        details = usage.get("prompt_tokens_details")
    else:
        details = getattr(usage, "prompt_tokens_details", None)
    cache_read = None
    if details is not None:
        cache_read = read(details, "cached_tokens")
    if cache_read is None:
        cache_read = read(usage, "cache_read_input_tokens", "cache_read_tokens")
    cache_write = read(usage, "cache_creation_input_tokens", "cache_write_input_tokens", "cache_write_tokens")

    return {
        "promptTokens": prompt,
        "completionTokens": completion,
        "cacheReadTokens": cache_read,
        "cacheWriteTokens": cache_write,
    }


def _response_cost(kwargs: Dict[str, Any], response_obj: Any) -> Optional[float]:
    hidden = getattr(response_obj, "_hidden_params", None)
    if isinstance(hidden, dict) and isinstance(hidden.get("response_cost"), (int, float)):
        return float(hidden["response_cost"])
    for source in (kwargs, kwargs.get("litellm_params") if isinstance(kwargs, dict) else None):
        if isinstance(source, dict):
            cost = source.get("response_cost")
            if isinstance(cost, (int, float)):
                return float(cost)
    return None


def _duration_ms(start_time: Any, end_time: Any) -> float:
    if start_time is None or end_time is None:
        return 0.0
    try:
        return max(0.0, (end_time - start_time).total_seconds() * 1000.0)
    except Exception:
        return 0.0


class A3MLiteLLMEvidenceLogger:
    """LiteLLM callback that records execution evidence for A3M.

    Wire it into LiteLLM::

        from a3m.litellm_evidence import A3MLiteLLMEvidenceLogger
        import litellm

        logger = A3MLiteLLMEvidenceLogger(output_path="~/.a3m-router/litellm-evidence.jsonl")
        litellm.callbacks = [logger]

    LiteLLM calls ``async_log_success_event(kwargs, response_obj, start_time,
    end_time)`` and ``async_log_failure_event(...)``. The logger never raises
    into LiteLLM and never changes a routing decision.
    """

    def __init__(
        self,
        output_path: Optional[str] = None,
        profile: str = "coding",
        contract: Optional[Dict[str, Any]] = None,
        configured_versions: Optional[Dict[str, str]] = None,
        allow_raw_content: bool = False,
        receipt_secret: Optional[str] = None,
        recommendation_handler: Optional[Callable[[Dict[str, Any]], Any]] = None,
        recommendation_mode: bool = False,
        clock: Optional[Callable[[], str]] = None,
    ) -> None:
        self.output_path = os.path.expanduser(output_path) if output_path else None
        self.profile = profile
        self.configured_versions = configured_versions or {}
        self.allow_raw_content = allow_raw_content
        self.receipt_secret = receipt_secret
        self._clock = clock or _now_iso

        self._contracts: Dict[str, Dict[str, Any]] = {}
        for cid, c in WORKLOAD_CONTRACTS.items():
            self._contracts[cid] = json.loads(json.dumps(c))
        if contract is not None:
            self._contracts[contract["contractId"]] = json.loads(json.dumps(contract))
        self._default_contract = self._select_contract(profile, contract)

        self._records: Dict[str, Dict[str, Any]] = {}
        self._task_contract: Dict[str, str] = {}
        # receiptId -> trajectoryId: a receipt may only be used for its own trajectory.
        self._used_receipts: Dict[str, str] = {}
        self._errors = 0
        self._error_messages: List[str] = []

        # Recommendation interface: disabled by default and never invoked
        # unless the user explicitly opts in.
        self._recommendation_handler = recommendation_handler
        self._recommendation_mode = bool(recommendation_mode)

    # ---- contract helpers ----

    def _select_contract(
        self, profile: str, contract: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        if contract is not None:
            return self._contracts[contract["contractId"]]
        for c in self._contracts.values():
            if c["profile"] == profile:
                return c
        raise ValueError(f"Unknown workload profile: {profile}")

    def register_contract(self, contract: Dict[str, Any]) -> None:
        self._contracts[contract["contractId"]] = json.loads(json.dumps(contract))

    def contract_for(self, contract_id: Optional[str] = None) -> Dict[str, Any]:
        if contract_id and contract_id in self._contracts:
            return self._contracts[contract_id]
        return self._default_contract

    # ---- internal recording ----

    def _fail_safe(self, where: str, fn: Callable[[], Any]) -> Any:
        try:
            return fn()
        except Exception as exc:  # never propagate into LiteLLM
            self._errors += 1
            self._error_messages.append(f"{where}: {exc}")
            return None

    def _task_id_from(self, kwargs: Dict[str, Any]) -> str:
        metadata = kwargs.get("metadata") if isinstance(kwargs, dict) else None
        litellm_params = kwargs.get("litellm_params") if isinstance(kwargs, dict) else None
        for source in (metadata, litellm_params, kwargs):
            if isinstance(source, dict):
                for key in ("a3m_task_id", "task_id", "a3m_request_id"):
                    v = source.get(key)
                    if isinstance(v, str) and v.strip():
                        return v.strip()
        for key in ("litellm_call_id", "call_id"):
            v = kwargs.get(key) if isinstance(kwargs, dict) else None
            if isinstance(v, str) and v.strip():
                return v.strip()
        return str(uuid.uuid4())

    def _model_identity(self, kwargs: Dict[str, Any], response_obj: Any) -> Dict[str, str]:
        litellm_params = kwargs.get("litellm_params") if isinstance(kwargs, dict) else None
        provider = (
            kwargs.get("custom_llm_provider")
            or (litellm_params or {}).get("custom_llm_provider")
            or kwargs.get("provider")
            or None
        )
        model = (
            kwargs.get("model")
            or (litellm_params or {}).get("model")
            or getattr(response_obj, "model", None)
            or None
        )
        if provider is None and isinstance(model, str) and "/" in model:
            provider = model.split("/", 1)[0]
        if provider is None:
            provider = "unknown"
        # runtime exact version only if the provider actually returned one
        runtime_exact = kwargs.get("a3m_exact_model_version") or (litellm_params or {}).get(
            "a3m_exact_model_version"
        )
        identity = normalize_model_identity(
            provider=provider,
            model=model,
            configured_versions=self.configured_versions,
            runtime_exact_version=runtime_exact if isinstance(runtime_exact, str) else None,
        )
        return identity

    def _record_event(
        self,
        kwargs: Dict[str, Any],
        response_obj: Any,
        start_time: Any,
        end_time: Any,
        transport: str,
    ) -> Optional[Dict[str, Any]]:
        task_id = self._task_id_from(kwargs)
        identity = self._model_identity(kwargs, response_obj)
        contract = self._contract_for_task(task_id)
        self._task_contract.setdefault(task_id, contract["contractId"])

        usage = _usage_tokens(response_obj)
        cost = _response_cost(kwargs, response_obj)
        cost_block: Dict[str, Any] = {}
        if usage["promptTokens"] is not None:
            cost_block["promptTokens"] = usage["promptTokens"]
        if usage["completionTokens"] is not None:
            cost_block["completionTokens"] = usage["completionTokens"]
        if usage.get("cacheReadTokens") is not None:
            cost_block["cacheReadTokens"] = usage["cacheReadTokens"]
        if usage.get("cacheWriteTokens") is not None:
            cost_block["cacheWriteTokens"] = usage["cacheWriteTokens"]
        if cost is not None:
            cost_block["actualCostUsd"] = cost

        latency_ms = _duration_ms(start_time, end_time)
        metadata = kwargs.get("metadata") if isinstance(kwargs.get("metadata"), dict) else {}
        litellm_params = (
            kwargs.get("litellm_params") if isinstance(kwargs.get("litellm_params"), dict) else {}
        )
        retries = metadata.get("a3m_retries", litellm_params.get("a3m_retries", 0))
        try:
            retries = max(0, int(retries))
        except Exception:
            retries = 0
        fallback_used = bool(
            metadata.get("a3m_fallback", litellm_params.get("a3m_fallback", False))
        )
        session_id = metadata.get("a3m_session_id", litellm_params.get("a3m_session_id"))
        model_changed = metadata.get(
            "a3m_model_changed", litellm_params.get("a3m_model_changed")
        )

        usability = classify_usability(response_obj) if transport == "success" else "empty"

        verification = evaluate_workload_contract(
            contract,
            [],  # no criteria evaluated yet -> outcome unverified
            timestamp=self._clock(),
        )

        candidate_id = candidate_identity(
            identity["provider"], identity["model"], identity["modelVersion"]
        )
        trajectory_id = (
            metadata.get("a3m_trajectory_id")
            or litellm_params.get("a3m_trajectory_id")
            or f"trajectory:{task_id}:{candidate_id}"
        )

        record: Dict[str, Any] = {
            "schemaVersion": WORKLOAD_EVIDENCE_SCHEMA_VERSION,
            "recordId": f"{task_id}:{uuid.uuid4().hex[:12]}",
            "taskId": task_id,
            "trajectoryId": trajectory_id,
            "profile": contract["profile"],
            "contractId": contract["contractId"],
            "provider": identity["provider"],
            "model": identity["model"],
            "modelVersion": identity["modelVersion"],
            "modelVersionSource": identity["modelVersionSource"],
            "transport": transport,
            "responseUsability": usability,
            "taskOutcome": "unverified",
            "verification": verification,
            "cost": cost_block,
            "retries": retries,
            "latencyMs": latency_ms,
            "timestamp": self._clock(),
        }
        if fallback_used:
            record["fallbackUsed"] = True
        if isinstance(session_id, str) and session_id.strip():
            record["sessionId"] = session_id.strip()
        if isinstance(model_changed, bool):
            record["modelChangedInSession"] = model_changed

        errors = validate_workload_evidence_record(
            record, contract, allow_raw_content=self.allow_raw_content
        )
        if errors:
            raise ValueError("Invalid workload evidence record: " + ", ".join(errors))

        self._records[record["recordId"]] = record
        self._persist()
        return record

    def _contract_for_task(self, task_id: str) -> Dict[str, Any]:
        cid = self._task_contract.get(task_id)
        return self._contracts[cid] if cid and cid in self._contracts else self._default_contract

    # ---- LiteLLM callback API ----

    def log_success_event(self, kwargs, response_obj, start_time, end_time):  # pragma: no cover
        self._fail_safe(
            "log_success_event",
            lambda: self._record_event(kwargs, response_obj, start_time, end_time, "success"),
        )

    def log_failure_event(self, kwargs, response_obj, start_time, end_time):  # pragma: no cover
        err = kwargs.get("exception") if isinstance(kwargs, dict) else None
        transport = classify_transport_on_error(err)
        self._fail_safe(
            "log_failure_event",
            lambda: self._record_event(kwargs, response_obj, start_time, end_time, transport),
        )

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._fail_safe(
            "async_log_success_event",
            lambda: self._record_event(kwargs, response_obj, start_time, end_time, "success"),
        )

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        err = kwargs.get("exception") if isinstance(kwargs, dict) else None
        transport = classify_transport_on_error(err)
        self._fail_safe(
            "async_log_failure_event",
            lambda: self._record_event(kwargs, response_obj, start_time, end_time, transport),
        )

    # ---- external verification ----

    def record_task_outcome(
        self,
        task_id: str,
        receipt: Optional[Dict[str, Any]] = None,
        trajectory_id: Optional[str] = None,
        receipt_secret: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Attach an externally verified task outcome, backed by a signed receipt.

        A verified outcome requires a signed verifier receipt issued by the
        trusted coding verifier (``runCodingVerifier`` in the Node package).
        The receipt must bind exactly one task, candidate and trajectory,
        including the precise attempt ids. The outcome is derived from the
        receipt's command exit codes.

        Rules:
          - no receipt -> rejected;
          - the receipt's ``trajectoryId`` must match the trajectory being
            updated; if several trajectories exist for the same task+candidate
            the attachment is ambiguous and rejected;
          - the receipt's ``attemptIds`` must equal the record ids of that
            trajectory;
          - a receipt can never be reused for a different trajectory;
          - re-attaching the same receipt to the same trajectory is idempotent.
        """
        if receipt is None:
            raise ValueError(
                "a verified outcome requires a signed verifier receipt "
                "(issued by runCodingVerifier)"
            )
        secret = receipt_secret or self.receipt_secret
        if not secret:
            raise ValueError("a receipt secret is required to authenticate the verifier receipt")

        contract = self.contract_for(self._task_contract.get(task_id))
        if contract.get("profile") != "coding":
            raise ValueError(
                "the trusted verifier runner only issues receipts for the coding profile"
            )

        effective_trajectory_id = trajectory_id or receipt.get("trajectoryId")
        if not isinstance(effective_trajectory_id, str) or not effective_trajectory_id.strip():
            raise ValueError("the receipt has no trajectoryId")

        candidate_id = receipt.get("candidateId")

        # A receipt may never be reused for a different trajectory. This check
        # runs before target resolution so reuse is reported as reuse.
        previous = self._used_receipts.get(str(receipt.get("receiptId")))
        if previous is not None and previous != effective_trajectory_id:
            raise ValueError(
                f"receipt '{receipt.get('receiptId')}' was already used for trajectory "
                f"'{previous}' and cannot be reused for '{effective_trajectory_id}'"
            )

        # All records for this task + candidate, across trajectories.
        same_task_candidate = [
            r
            for r in self._records.values()
            if r["taskId"] == task_id
            and (
                candidate_id is None
                or f"{r['provider']}/{r['model']}@{r['modelVersion']}" == candidate_id
            )
        ]
        trajectories = {r.get("trajectoryId") for r in same_task_candidate}
        if len(trajectories) > 1:
            raise ValueError(
                f"ambiguous: {len(trajectories)} trajectories exist for task '{task_id}' and "
                f"candidate '{candidate_id}'; cannot attach one receipt"
            )
        if not same_task_candidate:
            raise ValueError(
                f"no recorded attempt for task '{task_id}' matches the receipt's "
                f"candidateId '{candidate_id}'"
            )
        targets = [
            r for r in same_task_candidate if r.get("trajectoryId") == effective_trajectory_id
        ]
        if not targets:
            raise ValueError(
                f"no recorded attempt for task '{task_id}' belongs to trajectory "
                f"'{effective_trajectory_id}'"
            )

        receipt_errors = validate_verifier_receipt(
            receipt,
            secret,
            expected_task_id=task_id,
            expected_candidate_id=candidate_id,
            expected_trajectory_id=effective_trajectory_id,
            expected_attempt_ids=sorted(r["recordId"] for r in targets),
            expected_verifier_id=contract["verifier"]["id"],
            expected_verifier_version=contract["verifier"]["version"],
        )
        if receipt_errors:
            raise ValueError("Invalid verifier receipt: " + "; ".join(receipt_errors))

        criteria = criteria_from_receipt(receipt)
        verification = evaluate_workload_contract(
            contract,
            criteria,
            timestamp=receipt.get("executedAt") or self._clock(),
            evidence=f"receipt {receipt.get('receiptId')}",
        )
        verification["receiptId"] = receipt.get("receiptId")
        verification["receiptDigest"] = verifier_receipt_digest(receipt)
        errors = validate_workload_verification(contract, verification)
        if errors:
            raise ValueError("Invalid workload verification: " + ", ".join(errors))

        for record in targets:
            record["contractId"] = contract["contractId"]
            record["profile"] = contract["profile"]
            record["verification"] = json.loads(json.dumps(verification))
            record["taskOutcome"] = verification["outcome"]
            record["receipt"] = json.loads(json.dumps(receipt))
        self._used_receipts[str(receipt.get("receiptId"))] = effective_trajectory_id
        self._persist()
        return {
            "taskId": task_id,
            "candidateId": candidate_id,
            "trajectoryId": effective_trajectory_id,
            "updated": len(targets),
            "verification": verification,
        }

    # ---- optional recommendation interface ----

    def recommend(self, context: Optional[Dict[str, Any]] = None) -> Any:
        """Return a routing recommendation, or None.

        Disabled by default: unless ``recommendation_mode=True`` and a handler
        was supplied, this returns None and never calls anything. Even when
        enabled, the recommendation is a plain value returned to the caller -
        it cannot change LiteLLM routing on its own.
        """
        if not self._recommendation_mode or self._recommendation_handler is None:
            return None
        payload = {
            "context": context or {},
            "evidenceSummary": self.summarize(),
        }
        try:
            return self._recommendation_handler(payload)
        except Exception as exc:
            self._errors += 1
            self._error_messages.append(f"recommend: {exc}")
            return None

    # ---- evidence access ----

    def records(self) -> List[Dict[str, Any]]:
        return [json.loads(json.dumps(r)) for r in self._records.values()]

    def summarize(self) -> Dict[str, Any]:
        by_model: Dict[str, Dict[str, Any]] = {}
        outcomes = {"success": 0, "partial": 0, "failure": 0, "unverified": 0}
        for r in self._records.values():
            outcomes[r["taskOutcome"]] = outcomes.get(r["taskOutcome"], 0) + 1
            key = candidate_identity(r["provider"], r["model"], r["modelVersion"])
            entry = by_model.setdefault(
                key,
                {
                    "candidateId": key,
                    "attempts": 0,
                    "verifiedSuccesses": 0,
                    "verifiedFailures": 0,
                    "totalCostUsd": 0.0,
                },
            )
            entry["attempts"] += 1
            if r["taskOutcome"] == "success":
                entry["verifiedSuccesses"] += 1
            elif r["taskOutcome"] in ("failure", "partial"):
                entry["verifiedFailures"] += 1
            entry["totalCostUsd"] += float((r.get("cost") or {}).get("actualCostUsd") or 0)
        for entry in by_model.values():
            denom = entry["verifiedSuccesses"] + entry["verifiedFailures"]
            entry["verifiedSuccessRate"] = (
                entry["verifiedSuccesses"] / denom if denom else None
            )
        return {
            "tasks": sorted({r["taskId"] for r in self._records.values()}),
            "attempts": len(self._records),
            "outcomes": outcomes,
            "byCandidate": by_model,
            "errors": self._errors,
        }

    def export_evidence(self) -> Dict[str, Any]:
        return {
            "schemaVersion": "workload-evidence-export-v1",
            "exportedAt": self._clock(),
            "count": len(self._records),
            "records": self.records(),
        }

    def clear_evidence(self) -> int:
        removed = len(self._records)
        self._records.clear()
        self._persist()
        return removed

    def delete_task(self, task_id: str) -> int:
        ids = [rid for rid, r in self._records.items() if r["taskId"] == task_id]
        for rid in ids:
            del self._records[rid]
        self._persist()
        return len(ids)

    def _persist(self) -> None:
        if not self.output_path:
            return
        directory = os.path.dirname(self.output_path)
        if directory:
            os.makedirs(directory, exist_ok=True)
        tmp = self.output_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            for record in self._records.values():
                fh.write(json.dumps(record, sort_keys=True) + "\n")
        os.replace(tmp, self.output_path)

    def errors(self) -> List[str]:
        return list(self._error_messages)


def transport_from_http_status(status_code: Optional[int]) -> str:
    """Helper to classify a raw HTTP status into an A3M transport outcome."""
    if status_code is None:
        return "unknown"
    if status_code == 429:
        return "rate_limited"
    if 200 <= status_code < 300:
        return "success"
    if status_code >= 400:
        return "provider_error"
    return "unknown"
