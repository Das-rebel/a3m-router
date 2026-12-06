"""Tests for the MCP server tool handlers against the local mock gateway.

The handlers are invoked directly with the parameter objects the mcp
lowlevel Server would pass them, so an un-awaited coroutine or a wrong
handler signature fails loudly here.
"""
import asyncio
import inspect
import json
from types import SimpleNamespace

import pytest

from mcp.types import CallToolResult

import a3m_mcp.server as mcp_server
from a3m_mcp.server import A3MServer, get_router, TOOLS


@pytest.fixture(autouse=True)
def _reset_router(mock_gateway_url, monkeypatch):
    """Point the module-level router at the mock gateway for every test."""
    monkeypatch.setenv("A3M_BASE_URL", mock_gateway_url)
    monkeypatch.setenv("A3M_API_KEY", "test-key-12345")
    monkeypatch.setattr(mcp_server, "_router", None)
    yield
    monkeypatch.setattr(mcp_server, "_router", None)


def _call_params(name, arguments):
    """Build the CallToolRequestParams the mcp Server passes to handlers."""
    from mcp.types import CallToolRequestParams

    return CallToolRequestParams.model_validate({"name": name, "arguments": arguments})


def _run(coro):
    return asyncio.run(coro)


def test_tool_names_only_cover_registered_endpoints():
    names = {t.name for t in TOOLS}
    # /v1/route and /dashboard are not served by the gateway.
    assert "a3m_route" not in names
    assert "a3m_cost_report" not in names
    assert names == {"a3m_chat", "a3m_models"}


def test_list_tools_returns_tool_definitions():
    result = _run(A3MServer().handle_list_tools(None, None))
    names = {t.name for t in result.tools}
    assert names == {"a3m_chat", "a3m_models"}
    for tool in result.tools:
        assert tool.input_schema.get("type") == "object"


def test_call_tool_chat_returns_json_result_not_coroutine(mock_gateway_url):
    server = A3MServer()
    result = _run(server.handle_call_tool(None, _call_params("a3m_chat", {"query": "Hi there"})))
    assert isinstance(result, CallToolResult)
    assert not inspect.iscoroutine(result)
    assert result.is_error is False
    payload = json.loads(result.content[0].text)
    assert payload["provider"] == "groq"
    assert payload["choices"][0]["message"]["content"].startswith("Hello")


def test_call_tool_models_returns_json_result_not_coroutine():
    server = A3MServer()
    result = _run(server.handle_call_tool(None, _call_params("a3m_models", {})))
    assert isinstance(result, CallToolResult)
    assert not inspect.iscoroutine(result)
    payload = json.loads(result.content[0].text)
    assert [m["id"] for m in payload] == ["auto", "llama-3.1-8b-instant"]


def test_call_tool_upstream_error_is_reported_not_crashing():
    server = A3MServer()
    result = _run(
        server.handle_call_tool(
            None, _call_params("a3m_chat", {"query": "trigger-upstream-error please"})
        )
    )
    assert isinstance(result, CallToolResult)
    assert result.is_error is True
    assert "502" in result.content[0].text


def test_call_tool_missing_query_is_tool_error():
    server = A3MServer()
    result = _run(server.handle_call_tool(None, _call_params("a3m_chat", {})))
    assert result.is_error is True
    assert "query" in result.content[0].text


def test_call_tool_unknown_tool_is_error():
    server = A3MServer()
    result = _run(server.handle_call_tool(None, _call_params("nope", {})))
    assert result.is_error is True
    assert "Unknown tool" in result.content[0].text


def test_get_router_requires_a3m_package(monkeypatch):
    monkeypatch.setattr(mcp_server, "_router", None)
    monkeypatch.setattr(mcp_server, "A3MRouter", None)
    with pytest.raises(RuntimeError, match="a3m"):
        get_router()
