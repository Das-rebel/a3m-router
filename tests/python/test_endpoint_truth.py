"""Endpoint-truth tests: no SDK/MCP source file may reference an HTTP path
that the gateway does not register (src/server/proxyServer.ts)."""
import re
from pathlib import Path

import pytest

from conftest import REGISTERED_ROUTES

SDK_ROOT = Path(__file__).resolve().parents[2] / "python"

# Client/server sources whose path literals must all be registered routes.
SOURCES = [
    SDK_ROOT / "a3m" / "client.py",
    SDK_ROOT / "a3m" / "sync_client.py",
    SDK_ROOT / "mcp-server" / "a3m_mcp" / "server.py",
]

# Strings that look like HTTP paths but are not endpoint references.
IGNORED_LITERALS = {"/", "", "//"}


def _path_literals(source: str):
    literals = set()
    for match in re.finditer(r"""["'](/[^"']*)["']""", source):
        path = match.group(1)
        # Keep anything that looks like an API path; drop prose or fragments.
        if path in IGNORED_LITERALS or " " in path or "{" in path:
            continue
        if path.startswith("/v1/") or path in ("/health", "/metrics"):
            literals.add(path)
    return literals


@pytest.mark.parametrize("source", SOURCES, ids=lambda p: p.name)
def test_no_unregistered_endpoint_paths(source):
    assert source.exists(), f"missing source file: {source}"
    registered = {path for (_method, path) in REGISTERED_ROUTES}
    found = _path_literals(source.read_text())
    unregistered = found - registered
    assert not unregistered, (
        f"{source.name} references endpoints the gateway does not serve: "
        f"{sorted(unregistered)}. Registered: {sorted(registered)}"
    )
