from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch


class FakePipe:
    def __init__(self, response: str | None = None):
        self.responses = response.splitlines(keepends=True) if response else []
        self.writes: list[str] = []
        self.closed = False
        self.flushed = False

    def write(self, value: str) -> None:
        self.writes.append(value)

    def flush(self) -> None:
        self.flushed = True

    def readline(self) -> str:
        return self.responses.pop(0) if self.responses else ""

    def close(self) -> None:
        self.closed = True


class FakeProcess:
    def __init__(self, *args, **kwargs):
        self.args = args
        self.kwargs = kwargs
        router_models = kwargs.get("router_models", ["gpt-4o-mini"])
        self.stdin = FakePipe()
        self.stdout = FakePipe(
            json.dumps({
                "ready": True,
                "policy": "legacy-stateless",
                "candidateCount": 1,
                "candidatePoolSha256": "a" * 64,
                "routerArenaModels": router_models,
            }) + "\n"
            + json.dumps({
                "selected_model": "gpt-4o-mini",
                "selected_a3m_model": "openrouter/openai/gpt-4o-mini",
            }) + "\n"
        )
        self.returncode = None
        self.wait_called = False
        self.terminated = False
        self.killed = False

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        self.wait_called = True
        self.returncode = 0
        return self.returncode

    def terminate(self):
        self.terminated = True
        self.returncode = -15

    def kill(self):
        self.killed = True
        self.returncode = -9


class RouterArenaPluginTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        (root / "package.json").write_text("{}", encoding="utf-8")
        (root / "scripts").mkdir()
        (root / "scripts" / "routerarena_bridge.mjs").write_text(
            "// fake bridge for plugin unit test\n", encoding="utf-8"
        )
        self.manifest = root / "manifest.json"
        self.manifest.write_text("{}", encoding="utf-8")
        self.price_file = root / "model_profiles.yaml"
        self.price_file.write_text("models: {}\n", encoding="utf-8")
        manifest_path = self.manifest
        price_path = self.price_file

        base_module = types.ModuleType("router_inference.router.base_router")

        class FakeBaseRouter:
            def __init__(self, router_name: str):
                self.router_name = router_name
                self.models = ["gpt-4o-mini"]
                self.config = {
                    "pipeline_params": {
                        "a3m_repo_root": str(root),
                        "a3m_manifest": str(manifest_path),
                        "a3m_price_file": str(price_path),
                        "a3m_node": "node-test",
                    }
                }

        base_module.BaseRouter = FakeBaseRouter
        router_pkg = types.ModuleType("router_inference.router")
        router_pkg.__path__ = []
        root_pkg = types.ModuleType("router_inference")
        root_pkg.__path__ = []

        self.module_patches = [
            patch.dict(sys.modules, {
                "router_inference": root_pkg,
                "router_inference.router": router_pkg,
                "router_inference.router.base_router": base_module,
            }),
        ]
        for p in self.module_patches:
            p.start()

        plugin_path = (
            Path(__file__).resolve().parents[2]
            / "benchmarks"
            / "routerarena"
            / "a3m_router.py"
        )
        spec = importlib.util.spec_from_file_location("a3m_router_plugin_test", plugin_path)
        assert spec and spec.loader
        self.plugin = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.plugin)

    def tearDown(self):
        for p in self.module_patches:
            p.stop()
        self.temp.cleanup()

    def test_plugin_rejects_candidate_pool_mismatch_before_any_task(self):
        fake_process = FakeProcess(router_models=["not-in-router-config"])
        with patch.object(self.plugin.subprocess, "Popen", return_value=fake_process):
            with self.assertRaisesRegex(RuntimeError, "must exactly match"):
                self.plugin.A3MRouter("a3m-router")

        self.assertTrue(fake_process.terminated)
        self.assertTrue(fake_process.wait_called)
        self.assertEqual(fake_process.stdin.writes, [])

    def test_plugin_uses_persistent_jsonl_bridge_and_returns_official_alias(self):
        fake_process = FakeProcess()
        with patch.object(self.plugin.subprocess, "Popen", return_value=fake_process) as popen:
            router = self.plugin.A3MRouter("a3m-router")
            selected = router._get_prediction("Explain this code")

        self.assertEqual(selected, "gpt-4o-mini")
        self.assertEqual(len(fake_process.stdin.writes), 1)
        self.assertEqual(
            json.loads(fake_process.stdin.writes[0]),
            {"prompt": "Explain this code"},
        )
        self.assertTrue(fake_process.stdin.flushed)
        argv = popen.call_args.args[0]
        self.assertEqual(argv[0], "node-test")
        self.assertIn("--manifest", argv)
        # The plugin resolves paths before handing them to the bridge, so
        # compare resolved paths (on macOS the temp dir is a symlink:
        # /var -> /private/var).
        self.assertIn(str(Path(self.manifest).resolve()), argv)
        self.assertIn("--price-file", argv)
        self.assertIn(str(Path(self.price_file).resolve()), argv)
        router.close()
        self.assertTrue(fake_process.wait_called)
        self.assertTrue(fake_process.stdin.closed)


if __name__ == "__main__":
    unittest.main()
