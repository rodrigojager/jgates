from __future__ import annotations

import io
import sys
import unittest
from contextlib import redirect_stderr
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sidecar"))

from quality_sidecar.cli import build_parser  # noqa: E402


class QualitySidecarScopeParserTests(unittest.TestCase):
    def test_26_rejects_scope_as_an_abbreviation(self) -> None:
        """26: check rejects --scope changed as an unknown argument."""
        stderr = io.StringIO()
        with redirect_stderr(stderr), self.assertRaises(SystemExit) as error:
            build_parser().parse_args(["check", "--scope", "changed"])

        self.assertEqual(error.exception.code, 2)
        self.assertIn("unrecognized arguments: --scope", stderr.getvalue())

    def test_26_accepts_the_full_scope_manifest_option(self) -> None:
        """26: check still accepts the explicit --scope-manifest option."""
        args = build_parser().parse_args(["check", "--scope-manifest", "x"])

        self.assertEqual(args.command, "check")
        self.assertEqual(args.scope_manifest, "x")


if __name__ == "__main__":
    unittest.main()
