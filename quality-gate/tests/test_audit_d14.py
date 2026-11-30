from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sidecar"))

from quality_sidecar.bridge import _subchecks  # noqa: E402
from quality_sidecar.tools import ToolResult, parse_tool_findings  # noqa: E402


# QA-20 captured this field layout in Trivy 0.76.2 with no Results member.
# Replace the run-specific path, timestamp, and report ID for replay.
OFFICIAL_EMPTY = {
    "SchemaVersion": 2,
    "Trivy": {"Version": "0.76.2"},
    "ReportID": "00000000-0000-4000-8000-000000000001",
    "CreatedAt": "2026-11-27T21:10:34Z",
    "ArtifactName": "/fixture",
    "ArtifactType": "filesystem",
}
INVALID_REPORT = "Invalid analyzer evidence: Trivy report needs a Results array."


class AuditD14TrivyTests(unittest.TestCase):
    def parse_report(self, payload):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            report = root / "trivy.json"
            report.write_text(json.dumps(payload), encoding="utf-8")
            result = ToolResult(name="trivy", status="ok", exit_code=0, output_path=str(report))
            findings = parse_tool_findings("trivy", result, root)
        return result, findings

    def trivy_subcheck(self, result):
        return next(
            item
            for item in _subchecks({"tools": [result.to_dict()]}, {"mode": "full", "subchecks": ["trivy"]})
            if item["id"] == "trivy"
        )

    def test_117_official_empty_filesystem_scan_is_valid_and_explains_zero_inputs(self):
        """117: a captured empty Trivy filesystem report completes with a reason."""
        result, findings = self.parse_report(OFFICIAL_EMPTY)

        self.assertEqual(result.status, "ok", result.error)
        self.assertIsNone(result.error)
        self.assertEqual(findings, [])
        self.assertIs(result.summary["evidenceValid"], True)
        self.assertIs(result.summary["emptyScan"], True)
        reason = result.summary["reason"]
        for pattern in (r"\b(?:zero|0)\b", r"\blanguage\b", r"\bconfig(?:uration)?\b", r"\bfiles\b"):
            self.assertRegex(reason.lower(), pattern)
        subcheck = self.trivy_subcheck(result)
        self.assertEqual(subcheck["status"], "ok")
        self.assertEqual(subcheck["exitCode"], 0)
        self.assertEqual(subcheck["reason"], reason)

    def test_117_explicit_empty_results_array_is_valid(self):
        """117: an explicit empty Results array still passes."""
        result, findings = self.parse_report({"Results": []})

        self.assertEqual(result.status, "ok", result.error)
        self.assertIsNone(result.error)
        self.assertEqual(findings, [])
        self.assertIs(result.summary["evidenceValid"], True)

    def test_117_populated_report_retains_its_finding(self):
        """117: a populated Trivy report yields its normalized finding."""
        result, findings = self.parse_report({
            "Results": [{
                "Target": "infra/terraform/main.tf",
                "Misconfigurations": [{
                    "ID": "AVD-AWS-0088",
                    "Severity": "HIGH",
                    "Status": "FAIL",
                    "Title": "Unencrypted bucket",
                }],
            }],
        })

        self.assertEqual(result.status, "ok", result.error)
        self.assertIs(result.summary["evidenceValid"], True)
        self.assertEqual(
            [(f.tool, f.rule, f.severity, f.path, f.message) for f in findings],
            [("trivy", "AVD-AWS-0088", "high", "infra/terraform/main.tf", "Unencrypted bucket")],
        )

    def test_117_malformed_empty_shapes_keep_the_specific_validation_error(self):
        """117: unsupported Trivy shapes stay invalid and expose the validator's error."""
        malformed_reports = {
            "no schema version": {key: value for key, value in OFFICIAL_EMPTY.items() if key != "SchemaVersion"},
            "wrong artifact type": {**OFFICIAL_EMPTY, "ArtifactType": "container_image"},
            "string schema version": {**OFFICIAL_EMPTY, "SchemaVersion": "2"},
            "noninteger schema version": {**OFFICIAL_EMPTY, "SchemaVersion": 2.0},
            "empty artifact name": {**OFFICIAL_EMPTY, "ArtifactName": ""},
            "unexpected array": {**OFFICIAL_EMPTY, "Targets": []},
            "null Results": {**OFFICIAL_EMPTY, "Results": None},
        }
        for name, payload in malformed_reports.items():
            with self.subTest(name=name):
                result, findings = self.parse_report(payload)

                self.assertEqual(findings, [])
                self.assertEqual(result.status, "error")
                self.assertIs(result.summary["evidenceValid"], False)
                self.assertEqual(result.error, INVALID_REPORT)
                subcheck = self.trivy_subcheck(result)
                self.assertEqual(subcheck["status"], "error")
                self.assertEqual(subcheck["exitCode"], 0)
                self.assertEqual(subcheck["error"], INVALID_REPORT)
                self.assertNotIn("reason", subcheck)
