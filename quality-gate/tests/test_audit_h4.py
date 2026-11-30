import io
import json
import math
import sys
import tomllib
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sidecar"))

from quality_sidecar import toml_edit

BIG_INTEGER = 9007199254740993
LOCAL_DATE = date(2026, 11, 28)
INTEGER_LINE = f"  {BIG_INTEGER}, # keep integer\n"
DATE_LINE = f"  {LOCAL_DATE}, # keep date\n"
UNRELATED = 'other = "keep" # untouched\n'
ARRAY = f"values = [\n{INTEGER_LINE}{DATE_LINE}]\n{UNRELATED}"


def reject_non_json_number(token):
    raise AssertionError(f"Helper emitted a non-JSON numeric token: {token}")


def call(operation, text, **options):
    request = {"schemaVersion": 1, "operation": operation, "text": text, **options}
    output = io.StringIO()
    code = toml_edit.main(io.StringIO(json.dumps(request)), output)
    return code, json.loads(output.getvalue(), parse_constant=reject_non_json_number)


class AuditH4Tests(unittest.TestCase):
    def assert_insert(self, index, expected):
        intent = {"path": ["values"], "op": "insert", "index": index, "value": 7}
        code, response = call("apply", ARRAY, intents=[intent])
        self.assertEqual(code, 0, response)
        self.assertIs(response["ok"], True)
        self.assertIs(response["changed"], True)

        edited = response["text"]
        values = tomllib.loads(edited)["values"]
        self.assertEqual(values, expected)
        self.assertIs(type(values[expected.index(BIG_INTEGER)]), int)
        self.assertIs(type(values[expected.index(LOCAL_DATE)]), date)
        self.assertIn(INTEGER_LINE, edited)
        self.assertIn(DATE_LINE, edited)
        self.assertTrue(edited.endswith(f"]\n{UNRELATED}"))
        self.assertIs(response["verified"], True)

    def test_138_insert_before_typed_members(self):
        """138: Insert before the integer and date in a multiline array."""
        self.assert_insert(0, [7, BIG_INTEGER, LOCAL_DATE])

    def test_138_insert_between_typed_members(self):
        """138: Insert between the integer and date in a multiline array."""
        self.assert_insert(1, [BIG_INTEGER, 7, LOCAL_DATE])

    def test_138_append_after_typed_members(self):
        """138: Append after the typed members with a null index."""
        self.assert_insert(None, [BIG_INTEGER, LOCAL_DATE, 7])

    def test_138_insert_into_a_scalar_is_refused(self):
        """138: The helper diagnoses a non-array insert target."""
        intent = {"path": ["other"], "op": "insert", "index": 0, "value": 7}
        code, response = call("apply", ARRAY, intents=[intent])
        self.assertEqual(code, 1, response)
        self.assertIs(response["ok"], False)
        self.assertEqual(response["error"]["code"], "BAD_INTENT")
        self.assertNotIn("text", response)

    def test_138_noninteger_index_is_refused(self):
        """138: The helper diagnoses a noninteger insert index."""
        intent = {"path": ["values"], "op": "insert", "index": 0.5, "value": 7}
        code, response = call("apply", ARRAY, intents=[intent])
        self.assertEqual(code, 1, response)
        self.assertIs(response["ok"], False)
        self.assertEqual(response["error"]["code"], "BAD_INTENT")
        self.assertNotIn("text", response)

    def assert_nonfinite_edit(self, token, expected):
        source = f"number = {token} # keep the token\nlimit = 10\n"
        code, response = call("read", source)
        self.assertEqual(code, 0, response)
        self.assertIs(response["ok"], True)
        self.assertEqual(response["fields"], {"number": {"$tomlFloat": token}, "limit": 10})

        intent = {"path": ["limit"], "op": "set", "value": 20}
        code, response = call("apply", source, intents=[intent])
        self.assertEqual(code, 0, response)
        self.assertIs(response["ok"], True)
        self.assertIs(response["changed"], True)
        self.assertEqual(response["fields"], {"number": {"$tomlFloat": token}, "limit": 20})
        self.assertEqual(response["text"], source.replace("limit = 10", "limit = 20"))
        parsed = tomllib.loads(response["text"])
        self.assertIs(type(parsed["number"]), float)
        if math.isnan(expected):
            self.assertTrue(math.isnan(parsed["number"]))
        else:
            self.assertEqual(parsed["number"], expected)
        self.assertEqual(parsed["limit"], 20)
        self.assertIs(response["verified"], True)

    def test_139_nan_round_trip(self):
        """139: A NaN travels as strict JSON and remains a TOML NaN."""
        self.assert_nonfinite_edit("nan", math.nan)

    def test_139_positive_infinity_round_trip(self):
        """139: Positive infinity travels as strict JSON and stays positive."""
        self.assert_nonfinite_edit("inf", math.inf)

    def test_139_negative_infinity_round_trip(self):
        """139: Negative infinity travels as strict JSON and stays negative."""
        self.assert_nonfinite_edit("-inf", -math.inf)


if __name__ == "__main__":
    unittest.main()
