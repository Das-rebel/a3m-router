"""Tests for the async (A3MRouter) and sync (A3MRouterSync) clients against
the local mock gateway (see conftest.py) — not against mocked client objects."""
import asyncio

import pytest

import a3m
from a3m import A3MRouter, A3MRouterError, A3MRouterSync


# ------------------------------------------------------------------
# Happy paths — async client
# ------------------------------------------------------------------

async def test_async_chat_completion_returns_openai_shape(mock_gateway_url):
    async with A3MRouter(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        response = await router.chat("What is 2+2?")
    assert response["object"] == "chat.completion"
    assert response["provider"] == "groq"
    assert response["choices"][0]["message"]["content"] == "Hello from the mock gateway"
    assert response["usage"]["total_tokens"] == 18


async def test_async_chat_with_system_prompt_sends_both_messages(mock_gateway_url):
    async with A3MRouter(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        response = await router.chat("Hi", system="You are terse.")
    assert response["choices"][0]["message"]["content"].startswith("Hello")


async def test_async_models_list(mock_gateway_url):
    async with A3MRouter(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        models = await router.models()
    assert [m["id"] for m in models] == ["auto", "llama-3.1-8b-instant"]


async def test_async_health_is_public(mock_gateway_url):
    async with A3MRouter(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        health = await router.health()
    assert health["status"] == "ok"


async def test_async_stream_chat_yields_tokens(mock_gateway_url):
    async with A3MRouter(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        tokens = [t async for t in router.stream_chat("Hi")]
    assert "".join(tokens) == "Hello"


# ------------------------------------------------------------------
# Happy paths — sync client
# ------------------------------------------------------------------

def test_sync_chat_completion_returns_openai_shape(mock_gateway_url):
    with A3MRouterSync(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        response = router.chat("What is 2+2?")
    assert response["object"] == "chat.completion"
    assert response["provider"] == "groq"
    assert response["choices"][0]["message"]["content"] == "Hello from the mock gateway"


def test_sync_models_list(mock_gateway_url):
    with A3MRouterSync(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        models = router.models()
    assert [m["id"] for m in models] == ["auto", "llama-3.1-8b-instant"]


def test_sync_health(mock_gateway_url):
    with A3MRouterSync(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        health = router.health()
    assert health["status"] == "ok"


def test_sync_stream_chat_yields_tokens(mock_gateway_url):
    with A3MRouterSync(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        tokens = list(router.stream_chat("Hi"))
    assert "".join(tokens) == "Hello"


# ------------------------------------------------------------------
# Parity: sync and async expose the same operations
# ------------------------------------------------------------------

def test_sync_async_parity_same_method_sets():
    async_public = {n for n in dir(A3MRouter) if not n.startswith("_")}
    sync_public = {n for n in dir(A3MRouterSync) if not n.startswith("_")}
    # close exists on both; __aenter__/__aexit__ vs __enter__/__exit__ are
    # dunder so excluded above.
    assert async_public == sync_public, f"parity mismatch: {async_public ^ sync_public}"


def test_sync_async_parity_same_chat_signature():
    import inspect

    async_params = list(inspect.signature(A3MRouter.chat).parameters)
    sync_params = list(inspect.signature(A3MRouterSync.chat).parameters)
    assert async_params == sync_params == ["self", "message", "model", "max_tokens", "temperature", "system"]


# ------------------------------------------------------------------
# Error paths
# ------------------------------------------------------------------

async def test_async_invalid_key_raises_401(mock_gateway_url):
    async with A3MRouter(base_url=mock_gateway_url, api_key="wrong-key") as router:
        with pytest.raises(A3MRouterError) as excinfo:
            await router.chat("Hi")
    assert excinfo.value.status == 401


def test_sync_invalid_key_raises_401(mock_gateway_url):
    with A3MRouterSync(base_url=mock_gateway_url, api_key="wrong-key") as router:
        with pytest.raises(A3MRouterError) as excinfo:
            router.models()
    assert excinfo.value.status == 401


async def test_async_upstream_error_surfaced(mock_gateway_url):
    async with A3MRouter(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        with pytest.raises(A3MRouterError) as excinfo:
            await router.chat("trigger-upstream-error please")
    assert excinfo.value.status == 502
    assert "fallbacks" in str(excinfo.value)


def test_sync_upstream_error_surfaced(mock_gateway_url):
    with A3MRouterSync(base_url=mock_gateway_url, api_key="test-key-12345") as router:
        with pytest.raises(A3MRouterError) as excinfo:
            router.chat("trigger-upstream-error please")
    assert excinfo.value.status == 502


async def test_async_timeout_raises_clear_error(mock_gateway_url):
    # Mock gateway sleeps 2s on the timeout trigger; 0.3s client timeout wins.
    async with A3MRouter(base_url=mock_gateway_url, api_key="test-key-12345", timeout=0.3) as router:
        with pytest.raises(A3MRouterError) as excinfo:
            await router.chat("trigger-timeout please")
    assert excinfo.value.status is None
    assert "timed out" in str(excinfo.value)


def test_sync_timeout_raises_clear_error(mock_gateway_url):
    with A3MRouterSync(base_url=mock_gateway_url, api_key="test-key-12345", timeout=0.3) as router:
        with pytest.raises(A3MRouterError) as excinfo:
            router.chat("trigger-timeout please")
    assert "timed out" in str(excinfo.value)


def test_removed_endpoints_are_not_client_methods():
    """/v1/route and /dashboard are not served by the gateway, so neither
    client may expose route/route_batch/cost_report any more."""
    for name in ("route", "route_batch", "cost_report"):
        assert not hasattr(A3MRouter, name)
        assert not hasattr(A3MRouterSync, name)
    # And the public API no longer re-exports the types that backed them.
    assert not hasattr(a3m, "RoutingDecision")
    assert not hasattr(a3m, "CostReport")
