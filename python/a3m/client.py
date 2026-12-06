"""A3M Router Python SDK — Async client"""
import json
from typing import Any, AsyncIterator, Dict, List, Optional

import httpx


class A3MRouterError(Exception):
    """Error raised when a request to the A3M Router gateway fails.

    Attributes:
        status: HTTP status code of the failed response, when the failure
            came from an HTTP response (None for timeouts / connection errors).
    """

    def __init__(self, message: str, status: Optional[int] = None):
        super().__init__(message)
        self.status = status


# The gateway's real route table (src/server/proxyServer.ts, registerRoutes).
# Every request this SDK makes must target one of these paths.
REGISTERED_ROUTES = {
    "POST /v1/chat/completions",
    "POST /v1/completions",
    "POST /v1/embeddings",
    "GET /v1/models",
    "GET /health",
    "GET /metrics",
}


def _error_message(response: httpx.Response) -> str:
    """Extract the gateway's error message from an OpenAI-style error body."""
    try:
        err = response.json().get("error")
        if isinstance(err, dict) and err.get("message"):
            return str(err["message"])
    except Exception:
        pass
    return response.text.strip() or f"HTTP {response.status_code}"


def _raise_for_status(response: httpx.Response) -> None:
    """Raise A3MRouterError with the gateway's message on any non-2xx."""
    if response.is_success:
        return
    detail = _error_message(response)
    if response.status_code == 401:
        raise A3MRouterError(f"Authentication failed (401): {detail}", status=401)
    raise A3MRouterError(
        f"A3M Router request failed (HTTP {response.status_code}): {detail}",
        status=response.status_code,
    )


class A3MRouter:
    """Python client for A3M Router.

    Usage:
        router = A3MRouter(base_url="http://localhost:8787")

        # Send a chat message through the gateway (OpenAI-compatible response)
        response = await router.chat("What is 2+2?")

        # List the models the gateway exposes
        models = await router.models()

        # Use with OpenAI SDK
        from openai import AsyncOpenAI
        client = AsyncOpenAI(base_url="http://localhost:8787/v1", api_key="not-needed")
        response = await client.chat.completions.create(
            model="auto",
            messages=[{"role": "user", "content": "Hello"}]
        )

    Note: routing decisions and cost reports are NOT exposed by the gateway
    (there is no /v1/route or /dashboard endpoint). The served provider is
    returned in the chat response's top-level "provider" field.
    """

    def __init__(
        self,
        base_url: str = "http://localhost:8787",
        timeout: float = 30.0,
        api_key: str = "not-needed",
    ):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            timeout=timeout,
            headers={"Authorization": f"Bearer {api_key}"},
        )

    async def _request(self, method: str, path: str, **kwargs) -> httpx.Response:
        """Send a request and convert gateway/httpx failures to A3MRouterError."""
        try:
            response = await self._client.request(method, path, **kwargs)
        except httpx.TimeoutException:
            raise A3MRouterError(
                f"Request to {path} timed out after {self._client.timeout.read}s"
            )
        _raise_for_status(response)
        return response

    async def chat(
        self,
        message: str,
        model: str = "auto",
        max_tokens: int = 100,
        temperature: float = 0.7,
        system: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Send a chat message and get a routed response.

        Args:
            message: User message
            model: Model to use (default "auto" for intelligent routing)
            max_tokens: Max response tokens
            temperature: Response temperature
            system: Optional system prompt

        Returns:
            OpenAI-compatible response dict. The provider that actually served
            the request (after fallback) is in the top-level "provider" field.
        """
        messages = []
        if system:
            messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": message})

        response = await self._request(
            "POST",
            "/v1/chat/completions",
            json={
                "model": model,
                "messages": messages,
                "max_tokens": max_tokens,
                "temperature": temperature,
            },
        )
        return response.json()

    async def models(self) -> List[Dict[str, Any]]:
        """List available models and their metadata."""
        response = await self._request("GET", "/v1/models")
        return response.json().get("data", [])

    async def health(self) -> Dict[str, Any]:
        """Check router health and provider availability."""
        response = await self._request("GET", "/health")
        return response.json()

    async def stream_chat(
        self,
        message: str,
        model: str = "auto",
        max_tokens: int = 100,
    ) -> AsyncIterator[str]:
        """Stream a chat response token by token.

        Args:
            message: User message
            model: Model to use
            max_tokens: Max response tokens

        Yields:
            Response tokens as they arrive
        """
        try:
            async with self._client.stream(
                "POST",
                "/v1/chat/completions",
                json={
                    "model": model,
                    "messages": [{"role": "user", "content": message}],
                    "max_tokens": max_tokens,
                    "stream": True,
                },
            ) as response:
                _raise_for_status(response)
                async for line in response.aiter_lines():
                    if line.startswith("data: "):
                        data = line[6:]
                        if data == "[DONE]":
                            break
                        chunk = json.loads(data)
                        content = chunk.get("choices", [{}])[0].get("delta", {}).get("content", "")
                        if content:
                            yield content
        except httpx.TimeoutException:
            raise A3MRouterError("Streaming request to /v1/chat/completions timed out")

    async def close(self):
        """Close the HTTP client."""
        await self._client.aclose()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await self.close()
