from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sidecar"))

from quality_sidecar.bridge import evaluate_architecture  # noqa: E402


class BoundaryOwnershipTests(unittest.TestCase):
    def evaluate(self, source_owner: dict, target_owner: dict, *, duplicate: bool = False) -> dict:
        edge = {"from": "pkg.api", "to": "shared.lib", "origin": "apps/service/pkg/api.py:1"}
        graph = {
            "nodes": [
                {"id": "pkg.api", "path": "apps/service/pkg/api.py", "kind": "module", "language": "python", **source_owner},
                {"id": "shared.lib", "path": "shared/lib.py", "kind": "module", "language": "python", **target_owner},
                {"id": "pkg", "path": "apps/service/pkg/__init__.py", "kind": "module", "language": "python", "component": "service"},
            ],
            "edges": [edge, edge.copy()] if duplicate else [edge],
            "unresolved": [],
            "coverage": {"extractor": "import-linter", "complete": True},
        }
        response, status = evaluate_architecture({
            "schemaVersion": 1,
            "operation": "architecture",
            "required": True,
            "graph": graph,
            "architecture": {
                "file": ".jgates/architecture.yml",
                "rules": [{
                    "id": "guard",
                    "kind": "component-boundary",
                    "component": "service",
                    "allowedDependencies": ["workspace"],
                    "blocking": True,
                }],
            },
        })
        self.assertEqual(status, 0, response)
        self.assertTrue(response["ok"])
        self.assertTrue(response["required"])
        self.assertEqual(response["findings"], [])
        self.assertEqual(response["rules"], [
            {"id": "guard", "kind": "component-boundary", "evaluated": True, "findings": 0},
        ])
        self.assertEqual(response["coverage"]["nodes"], 3)
        self.assertEqual(response["coverage"]["unresolved"], 0)
        return response

    def assert_boundary_gap(self, response: dict, code: str) -> dict:
        self.assertFalse(response["verified"])
        self.assertEqual(response["coverage"]["status"], "partial")
        reasons = response["coverage"]["reasons"]
        self.assertEqual(len(reasons), 1)
        reason = reasons[0]
        self.assertEqual(
            {key: reason[key] for key in ("code", "rule", "from", "to")},
            {"code": code, "rule": "guard", "from": "pkg.api", "to": "shared.lib"},
        )
        return reason

    def test_78_boundary_target_unowned(self) -> None:
        """78: boundary-target-unowned is reported once per rule and edge."""
        for ownership in ({}, {"ownerCandidates": ["another", "workspace"]}):
            with self.subTest(ownership=ownership):
                response = self.evaluate({"component": "service"}, ownership, duplicate=True)
                reason = self.assert_boundary_gap(response, "boundary-target-unowned")
                self.assertEqual(reason.get("candidates"), ownership.get("ownerCandidates"))

    def test_78_boundary_source_ambiguous(self) -> None:
        """78: boundary-source-ambiguous applies when the source could belong to the bounded component."""
        response = self.evaluate({"ownerCandidates": ["another", "service"]}, {"component": "workspace"})
        self.assert_boundary_gap(response, "boundary-source-ambiguous")
        self.assertEqual(response["coverage"]["edges"], 1)

    def test_78_owned_allowed_target_stays_complete(self) -> None:
        """78: an owned, allowed target stays complete."""
        response = self.evaluate({"component": "service"}, {"component": "workspace"})
        self.assertTrue(response["verified"])
        self.assertEqual(response["coverage"]["status"], "complete")
        self.assertEqual(response["coverage"]["edges"], 1)
        self.assertEqual(response["coverage"]["reasons"], [])
