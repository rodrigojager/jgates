from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sidecar"))

from quality_sidecar.bridge import evaluate_architecture
from quality_sidecar.evidence import analyze_dependency_graphs


DIRECTED_CYCLE = [("a", "c"), ("c", "b"), ("b", "a")]
MULTIPLE_CYCLES = [*DIRECTED_CYCLE, ("a", "b"), ("a", "d"), ("d", "a")]


def evaluate(nodes: list[str], edges: list[tuple[str, str]]) -> tuple[dict, int]:
    return evaluate_architecture({
        "schemaVersion": 1,
        "operation": "architecture",
        "required": True,
        "graph": {
            "nodes": [{"id": node, "path": f"{node}.py", "language": "python"} for node in nodes],
            "edges": [{"from": source, "to": target} for source, target in edges],
            "coverage": {"extractor": "audit-e3", "complete": True},
        },
        "architecture": {"rules": [{"id": "no-cycles", "kind": "no-cycles", "blocking": True}]},
    })


class CycleEvidenceTests(unittest.TestCase):
    def assert_directed_cycle(self, message: str, edges: list[tuple[str, str]], expected: list[str]) -> None:
        match = re.search(r"[a-z]\.py(?: -> [a-z]\.py)+", message)
        self.assertIsNotNone(match, message)
        path = match.group().split(" -> ")
        self.assertEqual(path, [f"{node}.py" for node in expected])
        self.assertEqual(path[0], path[-1])
        file_edges = {(f"{source}.py", f"{target}.py") for source, target in edges}
        for edge in zip(path, path[1:]):
            self.assertIn(edge, file_edges)

    def test_87_bridge_displays_the_three_node_cycle_with_its_closing_edge(self) -> None:
        """87: the bridge displays a.py -> c.py -> b.py -> a.py."""
        response, _ = evaluate(["a", "b", "c"], DIRECTED_CYCLE)
        finding, = response["findings"]
        self.assert_directed_cycle(finding["message"], DIRECTED_CYCLE, ["a", "c", "b", "a"])
        self.assertEqual(finding["path"], "a.py")
        self.assertEqual(finding["metadata"]["nodes"], ["a", "b", "c"])

    def test_87_shortest_cycle_is_stable_under_input_reordering(self) -> None:
        """87: a larger cyclic group displays the shortest cycle with sorted tie-breaking."""
        nodes = ["a", "b", "c", "d"]
        original, _ = evaluate(nodes, MULTIPLE_CYCLES)
        reordered, _ = evaluate(nodes[::-1], MULTIPLE_CYCLES[::-1])
        finding, = original["findings"]
        self.assertEqual(original["findings"], reordered["findings"])
        self.assert_directed_cycle(finding["message"], MULTIPLE_CYCLES, ["a", "b", "a"])
        self.assertIn("(4 modules form this cyclic group)", finding["message"])
        self.assertEqual(finding["path"], "a.py")
        self.assertEqual(finding["metadata"]["nodes"], nodes)

    def test_87_cycle_check_still_returns_a_blocking_finding(self) -> None:
        """87: a cycle still blocks and the acyclic twin still has verified coverage."""
        nodes = ["a", "b", "c"]
        response, code = evaluate(nodes, DIRECTED_CYCLE)
        self.assertEqual(code, 0)  # The bridge completed, and its finding blocks the gate.
        self.assertEqual(response["status"], "FINDINGS")
        self.assertTrue(response["verified"])
        self.assertTrue(response["required"])
        self.assertEqual(response["rules"], [{"id": "no-cycles", "kind": "no-cycles", "evaluated": True, "findings": 1}])
        finding, = response["findings"]
        self.assertEqual((finding["ruleId"], finding["rule"], finding["severity"]), ("no-cycles", "architecture.no-cycles", "high"))
        self.assertTrue(finding["blocking"])

        acyclic, acyclic_code = evaluate(nodes, DIRECTED_CYCLE[:-1])
        self.assertEqual(acyclic_code, 0)
        self.assertEqual(acyclic["status"], "OK")
        self.assertTrue(acyclic["verified"])
        self.assertEqual(acyclic["findings"], [])

    def test_87_self_loop_shows_a_closing_edge(self) -> None:
        """87: a self-loop shows a.py -> a.py."""
        edges = [("a", "a")]
        response, _ = evaluate(["a"], edges)
        finding, = response["findings"]
        self.assert_directed_cycle(finding["message"], edges, ["a", "a"])
        self.assertEqual(finding["metadata"]["nodes"], ["a"])

    def test_87_analyze_dependency_graphs_displays_a_real_closed_path(self) -> None:
        """87: the legacy dependency report displays the real cycle and preserves group metadata."""
        nodes = ["a.py", "b.py", "c.py"]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            report = root / "graph.json"
            report.write_text(json.dumps({
                "schemaVersion": 1,
                "nodes": nodes,
                "edges": [[f"{source}.py", f"{target}.py"] for source, target in DIRECTED_CYCLE],
            }), encoding="utf-8")
            results, findings, summaries = analyze_dependency_graphs(
                root, [report.name], {}, profile="standard", max_fan_in=None, max_fan_out=None, allow_cycles=False,
            )

        result, = results
        finding, = findings
        summary, = summaries
        self.assertEqual(result.status, "findings")
        self.assertEqual(summary["findings"], 1)
        self.assertEqual(summary["graphs"][0]["cycles"], 1)
        self.assertEqual((finding.rule, finding.path), ("dependency.cycle", "a.py"))
        self.assertEqual(finding.metadata["nodes"], nodes)
        self.assert_directed_cycle(finding.message, DIRECTED_CYCLE, ["a", "c", "b", "a"])
