"""
Integration tests for A3M Router adapters.
Requires A3M Router server running on localhost:8787
"""

import os

import pytest


@pytest.fixture
def a3m_server_url():
    """Get A3M Router server URL."""
    return os.environ.get("A3M_SERVER_URL", "http://localhost:8787")


@pytest.fixture
def skip_if_no_server():
    """Skip test if server is not available."""
    import requests

    try:
        resp = requests.get("http://localhost:8787/health", timeout=2)
        if resp.status_code != 200:
            pytest.skip("A3M Router server not running")
    except Exception:
        pytest.skip("A3M Router server not running")


# Provider credential env vars checked before a live upstream call. The
# gateway needs at least one of them to answer a chat request; without any of
# them it returns 502 and the test would be testing a missing secret, not the
# adapter.
PROVIDER_KEY_ENV_VARS = (
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
    "GOOGLE_API_KEY",
    "GEMINI_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "PERPLEXITY_API_KEY",
    "XAI_API_KEY",
    "TOGETHER_API_KEY",
    "CEREBRAS_API_KEY",
)


@pytest.fixture
def skip_if_no_provider_credentials():
    """Skip tests that need a real upstream provider."""
    if not any(os.environ.get(name) for name in PROVIDER_KEY_ENV_VARS):
        pytest.skip(
            "no provider credentials configured - live upstream call not possible"
        )


@pytest.mark.integration
def test_simple_chat_completion(
    a3m_server_url, skip_if_no_server, skip_if_no_provider_credentials
):
    """Test simple chat completion via HTTP API."""
    import requests

    response = requests.post(
        f"{a3m_server_url}/v1/chat/completions",
        json={
            "model": "auto",
            "messages": [{"role": "user", "content": "What is 2+2?"}],
        },
        timeout=30,
    )

    assert response.status_code == 200
    data = response.json()
    assert "choices" in data
    assert len(data["choices"]) > 0
    assert "message" in data["choices"][0]
    assert data["choices"][0]["message"]["content"]


@pytest.mark.integration
def test_routed_response_reports_provider(
    a3m_server_url, skip_if_no_server, skip_if_no_provider_credentials
):
    """The gateway reports which provider served the request."""
    import requests

    response = requests.post(
        f"{a3m_server_url}/v1/chat/completions",
        json={
            "model": "auto",
            "messages": [{"role": "user", "content": "Explain gravity"}],
        },
        timeout=60,
    )

    assert response.status_code == 200
    data = response.json()
    assert "choices" in data
    # the routed provider is reported in the response metadata
    assert data.get("provider")


@pytest.mark.integration
def test_health_endpoint(a3m_server_url, skip_if_no_server):
    """Test health endpoint."""
    import requests

    response = requests.get(f"{a3m_server_url}/health", timeout=10)

    assert response.status_code == 200
    data = response.json()
    assert "providers" in data or "status" in data
