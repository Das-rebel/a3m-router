import hashlib
import unittest

from benchmarks.routerarena.build_manifest import build_manifest


class RouterArenaManifestBuilderTests(unittest.TestCase):
    def setUp(self):
        self.price_bytes = b"models:\n  vendor/model:\n    price: {input: 0.2, output: 0.8}\n"
        self.price_data = {
            "models": {
                "vendor/model": {
                    "price": {"input": 0.2, "output": 0.8},
                    "aliases": ["model-alias"],
                }
            }
        }
        self.mapping = {
            "candidates": [
                {
                    "routerArenaModel": "model-alias",
                    "a3mModelKey": "vendor/model",
                    "candidateId": "vendor/vendor/model@v1",
                }
            ]
        }

    def test_builds_manifest_and_pins_exact_price_file_hash(self):
        manifest = build_manifest(
            price_file_bytes=self.price_bytes,
            price_data=self.price_data,
            mapping_data=self.mapping,
            as_of="2026-12-27",
            source="routerarena://model_cost/model_profiles.yaml",
        )
        self.assertEqual(manifest["schemaVersion"], "routerarena-a3m-manifest-v1")
        self.assertEqual(
            manifest["priceManifest"]["sha256"],
            hashlib.sha256(self.price_bytes).hexdigest(),
        )
        self.assertEqual(
            manifest["candidates"][0]["costPerMillionUsd"],
            {"input": 0.2, "output": 0.8},
        )

    def test_rejects_unknown_alias(self):
        bad = {
            "candidates": [
                {
                    **self.mapping["candidates"][0],
                    "routerArenaModel": "not-present",
                }
            ]
        }
        with self.assertRaisesRegex(ValueError, "No exact RouterArena price profile"):
            build_manifest(
                price_file_bytes=self.price_bytes,
                price_data=self.price_data,
                mapping_data=bad,
                as_of="2026-12-27",
                source="test",
            )

    def test_rejects_ambiguous_alias(self):
        data = {
            "models": {
                "vendor/model": {"price": {"input": 0.2, "output": 0.8}, "aliases": ["same"]},
                "other/model": {"price": {"input": 0.3, "output": 0.9}, "aliases": ["same"]},
            }
        }
        bad = {
            "candidates": [
                {
                    **self.mapping["candidates"][0],
                    "routerArenaModel": "same",
                }
            ]
        }
        with self.assertRaisesRegex(ValueError, "Ambiguous RouterArena price alias"):
            build_manifest(
                price_file_bytes=self.price_bytes,
                price_data=data,
                mapping_data=bad,
                as_of="2026-12-27",
                source="test",
            )

    def test_rejects_malformed_string_alias_list(self):
        data = {
            "models": {
                "vendor/model": {
                    "price": {"input": 0.2, "output": 0.8},
                    "aliases": "model-alias",
                }
            }
        }
        with self.assertRaisesRegex(ValueError, "aliases must be a list of strings"):
            build_manifest(
                price_file_bytes=self.price_bytes,
                price_data=data,
                mapping_data=self.mapping,
                as_of="2026-12-27",
                source="test",
            )

    def test_rejects_noncanonical_date_format(self):
        with self.assertRaisesRegex(ValueError, "exact YYYY-MM-DD"):
            build_manifest(
                price_file_bytes=self.price_bytes,
                price_data=self.price_data,
                mapping_data=self.mapping,
                as_of="20261227",
                source="test",
            )

    def test_rejects_duplicate_a3m_mapping(self):
        row = self.mapping["candidates"][0]
        bad = {"candidates": [row, {**row, "routerArenaModel": "second-alias"}]}
        with self.assertRaisesRegex(ValueError, "Duplicate A3M model key"):
            build_manifest(
                price_file_bytes=self.price_bytes,
                price_data=self.price_data,
                mapping_data=bad,
                as_of="2026-12-27",
                source="test",
            )

    def test_rejects_invalid_price(self):
        data = {
            "models": {
                "vendor/model": {"price": {"input": -1, "output": 0.8}, "aliases": ["model-alias"]}
            }
        }
        with self.assertRaisesRegex(ValueError, "finite and non-negative"):
            build_manifest(
                price_file_bytes=self.price_bytes,
                price_data=data,
                mapping_data=self.mapping,
                as_of="2026-12-27",
                source="test",
            )


if __name__ == "__main__":
    unittest.main()
