from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path


QUALITY_GATE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(QUALITY_GATE / "sidecar"))
from quality_sidecar.bridge import evaluate_architecture


class LayerMembershipTests(unittest.TestCase):
    def test_79_members_agrees_with_shared_layer_membership_cases(self) -> None:
        """79: members() agrees with every case of layer-membership.json."""
        fixture = QUALITY_GATE.parent / "jgates/tests/fixtures/architecture/layer-membership.json"
        table = json.loads(fixture.read_text(encoding="utf-8"))
        nodes = table["nodes"]
        sentinel = "membership_target"
        graph = {
            "nodes": [*nodes, {"id": sentinel}],
            "edges": [{"from": node["id"], "to": sentinel} for node in nodes],
            "coverage": {"extractor": "import-linter", "complete": True},
        }

        # Each member must produce exactly one finding, exposing the whole selected set.
        for case in table["cases"]:
            layer = case["layer"]
            with self.subTest(layer=layer["id"]):
                response, code = evaluate_architecture({
                    "schemaVersion": 1,
                    "operation": "architecture",
                    "required": True,
                    "graph": graph,
                    "architecture": {
                        "layers": [layer, {"id": "target", "modules": [sentinel]}],
                        "rules": [{
                            "id": "observe-members",
                            "kind": "forbidden-dependency",
                            "from": layer["id"],
                            "to": ["target"],
                        }],
                    },
                })
                self.assertEqual(code, 0, response)
                self.assertTrue(response["verified"])
                self.assertEqual(response["status"], "FINDINGS")
                self.assertEqual(
                    sorted(finding["metadata"]["from"] for finding in response["findings"]),
                    case["expected"],
                )
