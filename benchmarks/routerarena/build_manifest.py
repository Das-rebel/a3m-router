#!/usr/bin/env python3
"""Build an A3M RouterArena manifest from a local RouterArena price YAML.

This script reads a user-supplied RouterArena model_profiles.yaml and a small
explicit alias map. It does not download benchmark data, make API calls, or
select benchmark candidates automatically.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
from datetime import date
from pathlib import Path
from typing import Any


def resolve_price_profile(models: dict[str, Any], model_alias: str) -> tuple[str, dict[str, Any]]:
    """Resolve an exact profile key or exact alias. Ambiguity fails closed."""
    matches: list[tuple[str, dict[str, Any]]] = []
    for profile_name, profile in models.items():
        if not isinstance(profile, dict):
            continue
        aliases = profile.get("aliases") or []
        if not isinstance(aliases, list) or not all(isinstance(alias, str) for alias in aliases):
            raise ValueError(f"Price profile {profile_name!r} aliases must be a list of strings")
        if model_alias == profile_name or model_alias in aliases:
            matches.append((profile_name, profile))

    if not matches:
        raise ValueError(f"No exact RouterArena price profile or alias for {model_alias!r}")
    if len(matches) > 1:
        names = ", ".join(name for name, _ in matches)
        raise ValueError(f"Ambiguous RouterArena price alias {model_alias!r}: {names}")

    return matches[0]


def positive_price(value: Any, field: str) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{field} must be numeric") from exc
    if not math.isfinite(result) or result < 0:
        raise ValueError(f"{field} must be finite and non-negative")
    return result


def build_manifest(
    *,
    price_file_bytes: bytes,
    price_data: dict[str, Any],
    mapping_data: dict[str, Any],
    as_of: str,
    source: str,
) -> dict[str, Any]:
    """Pure manifest builder, separated from YAML file parsing for testability."""
    if not re.fullmatch(r"\\d{4}-\\d{2}-\\d{2}", as_of):
        raise ValueError("--as-of must use the exact YYYY-MM-DD format")
    try:
        date.fromisoformat(as_of)
    except ValueError as exc:
        raise ValueError("--as-of must be a valid YYYY-MM-DD date") from exc

    models = price_data.get("models")
    if not isinstance(models, dict) or not models:
        raise ValueError("RouterArena price YAML must contain a non-empty 'models' mapping")

    raw_candidates = mapping_data.get("candidates")
    if not isinstance(raw_candidates, list) or not raw_candidates:
        raise ValueError("Mapping file must contain a non-empty 'candidates' array")

    seen_aliases: set[str] = set()
    seen_a3m_keys: set[str] = set()
    seen_identities: set[str] = set()
    candidates = []

    for index, row in enumerate(raw_candidates):
        if not isinstance(row, dict):
            raise ValueError(f"candidates[{index}] must be an object")

        router_alias = str(row.get("routerArenaModel") or "").strip()
        a3m_key = str(row.get("a3mModelKey") or "").strip()
        candidate_id = str(row.get("candidateId") or "").strip()
        if not router_alias or not a3m_key or not candidate_id:
            raise ValueError(
                f"candidates[{index}] needs routerArenaModel, a3mModelKey and candidateId"
            )
        if router_alias in seen_aliases:
            raise ValueError(f"Duplicate RouterArena alias: {router_alias}")
        if a3m_key in seen_a3m_keys:
            raise ValueError(f"Duplicate A3M model key: {a3m_key}")
        if candidate_id in seen_identities:
            raise ValueError(f"Duplicate candidate identity: {candidate_id}")

        profile_name, profile = resolve_price_profile(models, router_alias)
        price = profile.get("price")
        if not isinstance(price, dict):
            raise ValueError(f"Price profile {profile_name!r} has no price object")

        input_price = positive_price(price.get("input"), f"{profile_name}.price.input")
        output_price = positive_price(price.get("output"), f"{profile_name}.price.output")

        # Candidate identity and actual A3M profile availability/prices are
        # independently rechecked by the TypeScript bridge at runtime.
        candidates.append({
            "routerArenaModel": router_alias,
            "a3mModelKey": a3m_key,
            "candidateId": candidate_id,
            "costPerMillionUsd": {
                "input": input_price,
                "output": output_price,
            },
        })
        seen_aliases.add(router_alias)
        seen_a3m_keys.add(a3m_key)
        seen_identities.add(candidate_id)

    return {
        "schemaVersion": "routerarena-a3m-manifest-v1",
        "decisionPolicy": "legacy-stateless",
        "priceManifest": {
            "source": source,
            "asOf": as_of,
            "sha256": hashlib.sha256(price_file_bytes).hexdigest(),
            "currency": "USD",
            "unit": "USD per 1M tokens",
        },
        "candidates": candidates,
    }


def load_yaml(path: Path) -> dict[str, Any]:
    try:
        import yaml
    except ImportError as exc:
        raise RuntimeError(
            "PyYAML is required. Install it in the RouterArena environment: pip install pyyaml"
        ) from exc

    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("RouterArena price YAML root must be an object")
    return data


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--price-file", required=True, type=Path)
    parser.add_argument("--mapping", required=True, type=Path)
    parser.add_argument("--as-of", required=True, help="Pinned price snapshot date YYYY-MM-DD")
    parser.add_argument("--source", help="Price source URL or pinned repository/path identifier")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()

    price_bytes = args.price_file.read_bytes()
    price_data = load_yaml(args.price_file)
    mapping_data = json.loads(args.mapping.read_text(encoding="utf-8"))
    manifest = build_manifest(
        price_file_bytes=price_bytes,
        price_data=price_data,
        mapping_data=mapping_data,
        as_of=args.as_of,
        source=args.source or str(args.price_file),
    )

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "manifest": str(args.out),
                "candidateCount": len(manifest["candidates"]),
                "priceFileSha256": manifest["priceManifest"]["sha256"],
                "note": "A3M's bridge revalidates each candidate ID and price against MODEL_PROFILES.",
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"manifest build failed: {exc}", file=sys.stderr)
        raise SystemExit(2)
