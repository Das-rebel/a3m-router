"""A3M RouterArena BaseRouter plugin.

Install this file into RouterArena's router_inference/router/ directory and
register A3MRouter in router_inference/router/__init__.py. The plugin talks to
A3M's local Node JSONL bridge. It never sends prompts to A3M providers; the
official RouterArena inference stage is separate.
"""

from __future__ import annotations

import atexit
import json
import os
import subprocess
import threading
from pathlib import Path
from typing import Any

from router_inference.router.base_router import BaseRouter


class A3MRouter(BaseRouter):
    """Stateless A3M legacy routing adapter for RouterArena prediction generation."""

    def __init__(self, router_name: str):
        super().__init__(router_name)
        params = self.config["pipeline_params"]

        repo_root_value = (
            params.get("a3m_repo_root")
            or os.environ.get("A3M_REPO_ROOT")
        )
        if not repo_root_value:
            raise RuntimeError("Set pipeline_params.a3m_repo_root or A3M_REPO_ROOT to the A3M repository.")
        repo_root = Path(repo_root_value).expanduser().resolve()
        if not (repo_root / "package.json").is_file():
            raise RuntimeError(
                "Set pipeline_params.a3m_repo_root or A3M_REPO_ROOT to the A3M repository."
            )

        manifest = Path(
            params.get("a3m_manifest")
            or os.environ.get("A3M_ROUTERARENA_MANIFEST", "")
        ).expanduser().resolve()
        price_file = Path(
            params.get("a3m_price_file")
            or os.environ.get("A3M_ROUTERARENA_PRICE_FILE", "")
        ).expanduser().resolve()
        if not manifest.is_file():
            raise RuntimeError("A3M RouterArena manifest file does not exist.")
        if not price_file.is_file():
            raise RuntimeError("RouterArena model_profiles.yaml price file does not exist.")

        node = str(params.get("a3m_node") or os.environ.get("A3M_NODE") or "node")
        bridge = repo_root / "scripts" / "routerarena_bridge.mjs"
        if not bridge.is_file():
            raise RuntimeError("A3M RouterArena bridge script is missing from the repository.")

        self._lock = threading.Lock()
        self._process = subprocess.Popen(
            [
                node,
                str(bridge),
                "--manifest",
                str(manifest),
                "--price-file",
                str(price_file),
            ],
            cwd=str(repo_root),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=None,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        try:
            if self._process.poll() is not None or self._process.stdout is None:
                raise RuntimeError("A3M RouterArena bridge failed during startup.")
            # Fail during plugin initialization, not on the first task, if the
            # manifest, pinned price hash or candidate mapping is invalid.
            ready_line = self._process.stdout.readline()
            ready = json.loads(ready_line) if ready_line else {}
            if ready.get("ready") is not True:
                raise RuntimeError(
                    "A3M RouterArena bridge did not send a ready handshake: "
                    + str(ready.get("error") or "unexpected EOF/response")
                )
            if ready.get("policy") != "legacy-stateless":
                raise RuntimeError("A3M RouterArena bridge selected an unsupported policy.")
            if not isinstance(ready.get("candidateCount"), int) or ready["candidateCount"] <= 0:
                raise RuntimeError("A3M RouterArena bridge reported an empty candidate pool.")
            if not isinstance(ready.get("candidatePoolSha256"), str):
                raise RuntimeError("A3M RouterArena bridge did not report a candidate-pool hash.")
            manifest_models = ready.get("routerArenaModels")
            if not isinstance(manifest_models, list) or not all(
                isinstance(model, str) and model for model in manifest_models
            ):
                raise RuntimeError("A3M RouterArena bridge did not report its exact model aliases.")
            if len(set(self.models)) != len(self.models):
                raise RuntimeError("RouterArena config contains duplicate model aliases.")
            if set(self.models) != set(manifest_models):
                missing = sorted(set(self.models) - set(manifest_models))
                extra = sorted(set(manifest_models) - set(self.models))
                raise RuntimeError(
                    "RouterArena model pool must exactly match the A3M candidate manifest. "
                    + "Missing from manifest: " + repr(missing)
                    + "; not configured in RouterArena: " + repr(extra)
                )
            self.candidate_pool_sha256 = ready["candidatePoolSha256"]
            self.candidate_count = ready["candidateCount"]
        except Exception:
            if self._process.poll() is None:
                self._process.terminate()
                try:
                    self._process.wait(timeout=3)
                except Exception:
                    self._process.kill()
            raise
        atexit.register(self.close)

    def _get_prediction(self, query: str) -> str:
        process = self._process
        if process.poll() is not None:
            raise RuntimeError(
                "A3M RouterArena bridge exited with code " + str(process.returncode)
            )
        if process.stdin is None or process.stdout is None:
            raise RuntimeError("A3M RouterArena bridge pipes are unavailable.")

        with self._lock:
            process.stdin.write(json.dumps({"prompt": query}, ensure_ascii=False) + "\n")
            process.stdin.flush()
            line = process.stdout.readline()

        if not line:
            raise RuntimeError("A3M RouterArena bridge closed stdout unexpectedly.")

        result: dict[str, Any] = json.loads(line)
        if result.get("error"):
            raise RuntimeError("A3M RouterArena selection failed: " + str(result["error"]))
        selected = result.get("selected_model")
        if not isinstance(selected, str) or not selected:
            raise RuntimeError("A3M RouterArena bridge returned no selected model.")
        return selected

    def close(self) -> None:
        process = getattr(self, "_process", None)
        if process is None or process.poll() is not None:
            return
        try:
            if process.stdin:
                process.stdin.close()
            process.wait(timeout=3)
        except Exception:
            process.terminate()
            try:
                process.wait(timeout=3)
            except Exception:
                process.kill()
