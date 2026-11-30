import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { jsonCodec } from "../dist/core/codecs/json/index.js";
import { createTomlCodec } from "../dist/core/codecs/toml/index.js";
import { yamlCodec } from "../dist/core/codecs/yaml/codec.js";
import { validateText } from "../dist/core/documents/validate.js";
import { openForm, previewForm, saveForm } from "../dist/core/forms/index.js";
import { setLocale } from "../dist/i18n/index.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const venv = path.join(repo, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
process.env.JGATES_IMAGE_JSON = path.join(repo, "jgates", "release", "image-tools.json");
process.env.JGATES_PYTHON ||= fs.existsSync(venv) ? venv : process.platform === "win32" ? "python" : "python3";
process.env.JGATES_SIDECAR_DIR = path.join(repo, "quality-gate", "sidecar");
setLocale("en");

const tomlCodec = createTomlCodec();
const integer = "9007199254740993";
const date = "2026-11-28";
const members = "[\n  " + integer + ", # keep integer\n  " + date + ", # keep date\n]";
const keptToml = 'other = "keep" # untouched\n';
const arrayToml = 'values = ' + members + '\n' + keptToml;
const inserted = { type: "int", value: "7" };
const originalMembers = [{ type: "int", value: integer }, { type: "date", value: date }];

function nativeTomlValue(text, keys) {
  // Cross the test boundary as type names and strings so JS cannot round the oracle's integer.
  const script = [
    "import json, sys, tomllib",
    "value = tomllib.loads(sys.stdin.read())",
    "for key in sys.argv[1:]:",
    "    value = value[key]",
    "def describe(item):",
    "    return {'type': type(item).__name__, 'value': str(item)}",
    "print(json.dumps([describe(item) for item in value] if isinstance(value, list) else describe(value)))",
  ].join("\n");
  const result = spawnSync(process.env.JGATES_PYTHON, ["-c", script, ...keys], {
    input: text, encoding: "utf8", windowsHide: true, timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function project(t, adapter, name, content) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-h4-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, ".jgates"));
  fs.writeFileSync(path.join(dir, "jgates.yml"), "schemaVersion: 1\nextends:\n  - .jgates/tools.yml\n");
  fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), [
    "schemaVersion: 1", "tools:", "  example:", "    adapter: " + adapter, "    config: " + name, "",
  ].join("\n"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return { dir, file };
}

for (const [position, index, expected] of [
  ["before", 0, [inserted, ...originalMembers]],
  ["between", 1, [originalMembers[0], inserted, originalMembers[1]]],
  ["after", undefined, [...originalMembers, inserted]],
]) {
  test("138: TOML codec inserts " + position + " without rewriting existing members", () => {
    const edit = { op: "insert", path: ["values"], value: 7 };
    if (index !== undefined) edit.index = index;
    const result = tomlCodec.apply(arrayToml, [edit]);
    assert.equal(result.changed, true);
    assert.deepEqual(nativeTomlValue(result.text, ["values"]), expected);
    assert.ok(result.text.includes("  " + integer + ", # keep integer\n"));
    assert.ok(result.text.includes("  " + date + ", # keep date\n"));
    assert.ok(result.text.endsWith(keptToml));
  });
}

test("138: control, a small integer array still accepts indexed insertion", () => {
  const result = tomlCodec.apply("values = [1, 3]\n", [{ op: "insert", path: ["values"], index: 1, value: 2 }]);
  assert.equal(result.changed, true);
  assert.deepEqual(tomlCodec.read(result.text).value.values, [1, 2, 3]);
});

test("138: control, editing an unrelated scalar leaves the typed array byte for byte", () => {
  const result = tomlCodec.apply(arrayToml, [{ op: "set", path: ["other"], value: "updated" }]);
  assert.equal(result.changed, true);
  assert.equal(result.text, arrayToml.replace('"keep"', '"updated"'));
  assert.deepEqual(nativeTomlValue(result.text, ["values"]), originalMembers);
});

test("138: a multi-field Ruff preview preserves the typed array and writes nothing", async (t) => {
  const source = "[tool.ruff]\nline-length = 88\npreview = false\nvalues = " + members + "\n";
  const { dir, file } = project(t, "ruff", "pyproject.toml", source);
  const view = await openForm(dir, "example");
  assert.equal(view.available, true, view.unavailable?.message);
  const preview = await previewForm(dir, "example", { expectedRevision: view.revision, intents: [
    { field: "line-length", op: "set", value: 100 },
    { field: "preview", op: "set", value: true },
  ] });
  assert.equal(preview.status, "ok");
  assert.equal(preview.changed, true);
  assert.deepEqual(preview.changes, ["line-length", "preview"]);
  assert.equal(preview.validation.status, "valid");
  assert.equal(preview.text, source.replace("line-length = 88", "line-length = 100").replace("preview = false", "preview = true"));
  assert.deepEqual(nativeTomlValue(preview.text, ["tool", "ruff", "values"]), originalMembers);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(source));
});

for (const [token, representation] of [["nan", "nan"], ["inf", "inf"], ["-inf", "-inf"], ["3.25", 3.25]]) {
  test("139: TOML " + token + " reads and survives an unrelated edit", () => {
    const source = "number = " + token + " # keep the token\nlimit = 10\n";
    const expectedValue = typeof representation === "string" ? { $tomlFloat: representation } : representation;
    const read = tomlCodec.read(source);
    assert.equal(read.ok, true, JSON.stringify(read.errors));
    assert.deepEqual(read.value, { number: expectedValue, limit: 10 });
    assert.deepEqual(read.errors, []);

    const result = tomlCodec.apply(source, [{ op: "set", path: ["limit"], value: 20 }]);
    assert.equal(result.changed, true);
    assert.equal(result.text, source.replace("limit = 10", "limit = 20"));
    assert.deepEqual(nativeTomlValue(result.text, ["number"]), { type: "float", value: String(representation) });
    assert.deepEqual(nativeTomlValue(result.text, ["limit"]), { type: "int", value: "20" });
    assert.equal(validateText("toml", result.text).status, "valid");
  });
}

test("139: control, malformed TOML returns a syntax diagnosis from the running helper", () => {
  const source = "valid = 1\nbroken = @\n";
  const read = tomlCodec.read(source);
  assert.equal(read.ok, false);
  assert.equal(read.errors[0].code, "TOML_SYNTAX");
  assert.equal(read.errors[0].line, 2);
  assert.ok(read.errors[0].column > 0);
  assert.equal(validateText("toml", source).status, "invalid");
  assert.throws(() => tomlCodec.apply(source, [{ op: "set", path: ["valid"], value: 2 }]), {
    code: "PARSE", details: { code: "TOML_SYNTAX", line: read.errors[0].line, column: read.errors[0].column },
  });
});

test("139: control, a missing interpreter reports structured editing unavailable", () => {
  const codec = createTomlCodec({ env: {
    JGATES_IMAGE_JSON: process.env.JGATES_IMAGE_JSON,
    JGATES_PYTHON: path.join(repo, ".venv", "jgates-audit-h4-no-such-python"),
    PATH: "",
  } });
  const source = "limit = 10\n";
  const read = codec.read(source);
  assert.equal(read.ok, false);
  assert.equal(read.errors[0].code, "STRUCTURED_EDIT_UNAVAILABLE");
  assert.match(read.errors[0].message, /Reading and text editing keep working/);
  assert.throws(() => codec.apply(source, [{ op: "set", path: ["limit"], value: 20 }]), {
    code: "UNSUPPORTED", details: { reason: "STRUCTURED_EDIT_UNAVAILABLE" },
  });
});

for (const [lineEnding, eol] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  for (const [bomLabel, bom] of [["without BOM", ""], ["with BOM", "\uFEFF"]]) {
    for (const [editLabel, value] of [["single-line", "after"], ["multiline", "after\nsecond line"]]) {
      test("128: YAML " + editLabel + " replacement preserves " + lineEnding + " " + bomLabel, () => {
        const head = bom + "# Keep this comment" + eol;
        const tail = eol + "other: keep # untouched" + eol;
        const text = head + "name: before" + tail;
        const result = yamlCodec.apply(text, [{ op: "set", path: ["name"], value }]);
        assert.equal(result.changed, true);
        assert.deepEqual(Buffer.from(result.text.slice(0, head.length)), Buffer.from(head));
        assert.deepEqual(Buffer.from(result.text.slice(-tail.length)), Buffer.from(tail));
        assert.equal(result.text.startsWith("\uFEFF"), Boolean(bom));
        assert.equal(result.text.replaceAll(eol, "").includes("\n"), false);
        assert.equal(result.text.replaceAll(eol, "").includes("\r"), false);
        assert.deepEqual(parseYaml(result.text), { name: value, other: "keep" });
      });
    }
  }
}

const duplicateRoot = '{\n  "limit": 10,\n  "limit": 20,\n  "keep": true\n}\n';
const duplicateNested = '{\n  "outer": {\n    "limit": 10,\n    "limit": 20,\n    "keep": true\n  },\n  "sibling": { "limit": 40 }\n}\n';
const duplicateJsonc = duplicateNested.replace('"limit": 10,', '"limit": 10, // first').replace('40 }', '40 },');

for (const [dialect, text, keys, first, second] of [
  ["json", duplicateRoot, ["limit"], { line: 2, column: 3 }, { line: 3, column: 3 }],
  ["json", duplicateNested, ["outer", "limit"], { line: 3, column: 5 }, { line: 4, column: 5 }],
  ["jsonc", duplicateJsonc, ["outer", "limit"], { line: 3, column: 5 }, { line: 4, column: 5 }],
]) {
  const name = keys.join(".");
  const options = { dialect };
  test("129: " + dialect + " reports duplicate " + name + " with both positions at open", () => {
    const read = jsonCodec.read(text, options);
    assert.equal(read.ok, false);
    assert.equal(read.errors.length, 1);
    const [issue] = read.errors;
    assert.deepEqual({ code: issue.code, line: issue.line, column: issue.column }, { code: "DUPLICATE_KEY", ...second });
    assert.match(issue.message, /duplicate/i);
    assert.ok(issue.message.includes(name), issue.message);
    for (const { line, column } of [first, second]) {
      assert.match(issue.message, new RegExp("\\b" + line + "\\D+" + column + "\\b"));
    }
  });

  test("129: " + dialect + " refuses a field edit of " + name + " with its duplicate position", () => {
    assert.throws(() => jsonCodec.apply(text, [{ op: "set", path: keys, value: 30 }], options), (error) => {
      assert.equal(error.code, "PARSE");
      assert.equal(error.details.line, second.line);
      assert.equal(error.details.column, second.column);
      assert.match(error.message, /duplicate/i);
      assert.ok(error.message.includes(name), error.message);
      return true;
    });
  });
}

test("129: even an edit to a unique key is refused while another key is ambiguous", () => {
  assert.throws(() => jsonCodec.apply(duplicateRoot, [{ op: "set", path: ["keep"], value: false }]), {
    code: "PARSE", details: { line: 3, column: 3 },
  });
});

test("129: control, matching property names in unique sibling objects remain independently editable", () => {
  const text = '{\n  "left": { "limit": 10 },\n  "right": { "limit": 20 }\n}\n';
  const read = jsonCodec.read(text);
  assert.equal(read.ok, true);
  assert.deepEqual(read.errors, []);
  const result = jsonCodec.apply(text, [{ op: "set", path: ["right", "limit"], value: 30 }]);
  assert.equal(result.text, text.replace("20", "30"));
  assert.deepEqual(JSON.parse(result.text), { left: { limit: 10 }, right: { limit: 30 } });
});

test("129: control, ordinary JSON remains editable and strict JSON still refuses comments", () => {
  const text = '{ "limit": 10, "keep": true }\n';
  const read = jsonCodec.read(text, { dialect: "json" });
  assert.equal(read.ok, true);
  assert.deepEqual(read.value, { limit: 10, keep: true });
  assert.equal(jsonCodec.apply(text, [{ op: "set", path: ["limit"], value: 30 }]).text, text.replace("10", "30"));
  assert.equal(jsonCodec.read('// comment\n' + text, { dialect: "json" }).ok, false);
});

test("129: a duplicate JSON key suspends the form and a refused save preserves the exact file bytes", async (t) => {
  const { dir, file } = project(t, "jscpd", ".jscpd.json", duplicateRoot);
  const options = { forms: [{
    id: "jscpd-audit", adapter: "jscpd", title: "Duplication settings",
    documents: [{ file: ".jscpd.json", section: [] }],
    sections: [],
    fields: [{ path: ["limit"], schema: { type: "integer" }, ui: {
      label: "Limit", help: "Maximum value", group: "general", section: "general", widget: "number", order: 0,
    } }],
  }] };
  const view = await openForm(dir, "example", options);
  assert.equal(view.document.format, "json");
  assert.equal(view.available, false);
  assert.equal(view.unavailable.code, "DOCUMENT_PARSE");
  assert.deepEqual(view.unavailable.position, { line: 3, column: 3 });
  assert.match(view.unavailable.message, /syntax error.*duplicate.*limit/i);
  await assert.rejects(saveForm(dir, "example", {
    expectedRevision: view.revision, intents: [{ op: "set", field: "limit", value: 30 }],
  }, options), (error) => {
    assert.equal(error.code, "FORM_UNAVAILABLE");
    assert.equal(error.details.reason, "DOCUMENT_PARSE");
    assert.equal(error.fix, "Edit the file in the Files tab.");
    return true;
  });
  assert.deepEqual(fs.readFileSync(file), Buffer.from(duplicateRoot));
});
