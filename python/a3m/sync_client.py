"""A3M Router Python SDK — Synchronous client"""
import json
from typing import Any, Dict, Iterator, List, Optional

import httpx

from .client import A3MRouterError, REGISTERED_ROUTES, _raise_for_status  # noqa: F401


class A3MRouterSync:
    """Synchronous Python client for A3M Router.

    Mirrors A3MRouter (async) operation-for-operation: same method names,
    same parameters, same result objects. Only the transport differs.

    Usage:
        router = A3MRouterSync()
        response = router.chat("What is 2+2?")
        models = router.models()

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
        self._client = httpx.Client(
            base_url=self.base_url,
            timeout=timeout,
            headers={"Authorization": f"Bearer {api_key}"},
        )

    def _request(self, method: str, path: str, **kwargs) -> httpx.Response:
        """Send a request and convert gateway/httpx failures to A3MRouterError."""
        try:
            response = self._client.request(method, path, **kwargs)
        except httpx.TimeoutException:
            raise A3MRouterError(
                f"Request to {path} timed out after {self._client.timeout.read}s"
            )
        _raise_for_status(response)
        return response

    def chat(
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

        response = self._request(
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

    def models(self) -> List[Dict[str, Any]]:
        """List available models and their metadata."""
        response = self._request("GET", "/v1/models")
        return response.json().get("data", [])

    def health(self) -> Dict[str, Any]:
        """Check router health and provider availability."""
        response = self._request("GET", "/health")
        return response.json()

    def stream_chat(
        self,
        message: str,
        model: str = "auto",
        max_tokens: int = 100,
    ) -> Iterator[str]:
        """Stream a chat response token by token.

        Args:
            message: User message
            model: Model to use
            max_tokens: Max response tokens

        Yields:
            Response tokens as they arrive
        """
        try:
            with self._client.stream(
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
                for line in response.iter_lines():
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

    def close(self):
        """Close the HTTP client."""
        self._client.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()
