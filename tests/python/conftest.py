"""Shared fixtures: a local mock gateway that mimics the real A3M Router
route table (src/server/proxyServer.ts):

  POST /v1/chat/completions   (Bearer auth required)
  POST /v1/completions        (Bearer auth required)
  POST /v1/embeddings         (Bearer auth required)
  GET  /v1/models             (Bearer auth required)
  GET  /health                (public)
  GET  /metrics               (Bearer auth required)

It returns realistic OpenAI-compatible JSON and can simulate upstream
errors (502) and slow responses (for client timeout tests).
"""
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

# Make the in-repo packages importable even without an editable install:
#   python/            -> the `a3m` SDK package
#   python/mcp-server  -> the `a3m_mcp` MCP server package
_PYTHON_DIR = Path(__file__).resolve().parents[2] / "python"
_REPO_ROOT = Path(__file__).resolve().parents[2]
for _path in (str(_REPO_ROOT), str(_PYTHON_DIR), str(_PYTHON_DIR / "mcp-server")):
    if _path not in sys.path:
        sys.path.insert(0, _path)

# Marker strings recognised inside a chat message to trigger special behavior.
TRIGGER_UPSTREAM_ERROR = "trigger-upstream-error"
TRIGGER_TIMEOUT = "trigger-timeout"

API_KEY = "test-key-12345"

# The gateway's real route table, transcribed from src/server/proxyServer.ts
# registerRoutes(). Used by the endpoint-truth tests.
REGISTERED_ROUTES = {
    ("POST", "/v1/chat/completions"),
    ("POST", "/v1/completions"),
    ("POST", "/v1/embeddings"),
    ("GET", "/v1/models"),
    ("GET", "/health"),
    ("GET", "/metrics"),
}


class _MockGatewayHandler(BaseHTTPRequestHandler):
    api_key = API_KEY

    # -- helpers ---------------------------------------------------------
    def log_message(self, *args):  # silence request logging
        pass

    def _authorized(self):
        header = self.headers.get("Authorization", "")
        expected = f"Bearer {self.api_key}"
        if header != expected:
            body = json.dumps(
                {
                    "error": {
                        "message": "Invalid API key.",
                        "type": "invalid_request_error",
                        "code": "invalid_api_key",
                    }
                }
            ).encode()
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return False
        return True

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        return json.loads(raw)

    # -- GET -------------------------------------------------------------
    def do_GET(self):
        if self.path == "/health":
            self._send_json(
                200,
                {
                    "status": "ok",
                    "providers": {"groq": True, "openai": False},
                    "uptimeSeconds": 1234,
                },
            )
            return
        if self.path == "/v1/models":
            if not self._authorized():
                return
            self._send_json(
                200,
                {
                    "object": "list",
                    "data": [
                        {"id": "auto", "object": "model", "owned_by": "a3m"},
                        {"id": "llama-3.1-8b-instant", "object": "model", "owned_by": "groq"},
                    ],
                },
            )
            return
        if self.path == "/metrics":
            if not self._authorized():
                return
            self._send_json(200, {"requests_total": 42})
            return
        self._send_json(
            404,
            {"error": {"message": f"Not found: GET {self.path}", "type": "not_found", "code": "404"}},
        )

    # -- POST ------------------------------------------------------------
    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self._send_json(
                404,
                {"error": {"message": f"Not found: POST {self.path}", "type": "not_found", "code": "404"}},
            )
            return
        # Drain the request body before responding — replying 401 without
        # reading the body closes the connection mid-upload and the client
        # sees a transport error instead of the 401.
        request = self._read_json()
        if not self._authorized():
            return
        prompt = " ".join(m.get("content", "") for m in request.get("messages", []))

        if TRIGGER_TIMEOUT in prompt:
            time.sleep(2.0)  # client timeout must fire first
            return

        if TRIGGER_UPSTREAM_ERROR in prompt:
            self._send_json(
                502,
                {
                    "error": {
                        "message": "Provider request failed after all fallbacks: connection refused",
                        "type": "upstream_error",
                        "code": 502,
                    }
                },
            )
            return

        if request.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for token in ["Hel", "lo"]:
                chunk = json.dumps(
                    {"choices": [{"index": 0, "delta": {"content": token}, "finish_reason": None}]}
                )
                self.wfile.write(f"data: {chunk}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            return

        self._send_json(
            200,
            {
                "id": "req-mock-1",
                "object": "chat.completion",
                "created": 1700000000,
                "model": request.get("model", "auto"),
                "provider": "groq",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Hello from the mock gateway"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 8,
                    "total_tokens": 18,
                },
            },
        )


@pytest.fixture(scope="module")
def mock_gateway_url():
    """Start the mock gateway on an ephemeral port and yield its base URL."""
    server = ThreadingHTTPServer(("127.0.0.1", 0), _MockGatewayHandler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
