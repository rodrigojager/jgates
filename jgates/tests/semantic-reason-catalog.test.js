import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The evidence record of a Semantic run keeps its reasons in English under stable codes; the screens word each code in
// the person's language (src/core/semantic/report-text.ts, for the interface and the terminal). This checks, from the source, that every code a
// method or the answer check can give has its text in English and in Brazilian Portuguese, so a new code cannot reach
// a Portuguese screen as an English sentence without this test saying so.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), "utf8");
// The words of a report are one catalog for the interface and the terminal.
const messages = (language) => JSON.parse(read("src", "i18n", `semantic-report.${language}.json`));

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sourceFiles(path.join(dir, entry.name)) : entry.name.endsWith(".ts") ? [path.join(dir, entry.name)] : []));
}

/** The codes a method answers with when it does not apply: literals beside `missing:` and the modules' named constants. */
function applicabilityCodes() {
  const codes = new Set();
  const constants = new Map();
  const files = sourceFiles(path.join(root, "src", "core", "semantic-modules")).map((f) => fs.readFileSync(f, "utf8"));
  for (const text of files) for (const m of text.matchAll(/const ([A-Z][A-Z0-9_]+) = "([A-Z][A-Z0-9_]+)"/g)) constants.set(m[1], m[2]);
  for (const text of files) {
    // code: "X", missing:   |   code: cond ? "X" : "Y", missing:   |   code: NAMED_CONSTANT, missing:
    for (const m of text.matchAll(/code:\s*([^;{}]*?),\s*missing:/g)) {
      const expression = m[1];
      for (const literal of expression.matchAll(/"([A-Z][A-Z0-9_]+)"/g)) codes.add(literal[1]);
      if (/^[A-Z][A-Z0-9_]+$/.test(expression.trim()) && constants.has(expression.trim())) codes.add(constants.get(expression.trim()));
    }
  }
  return codes;
}

/** The kinds of problem the check of a model's answer can give. */
function invalidKinds() {
  const text = read("src", "core", "semantic-executor", "artifacts.ts") + read("src", "core", "semantic-executor", "executor.ts");
  return new Set([...text.matchAll(/"(empty-output|malformed-output|not-an-object|invalid-field)"/g)].map((m) => m[1]));
}

test("every reason code of a Semantic run has its text in both languages", () => {
  const applicability = applicabilityCodes();
  // The executor's own code for a check that could not run.
  applicability.add("APPLICABILITY_CHECK_FAILED");
  assert.ok(applicability.size >= 15, `the source scan found too few applicability codes: ${[...applicability].join(", ")}`);
  for (const expected of ["DIFFERENTIAL_NO_BASELINE", "DIFFERENTIAL_NO_CHANGES", "POST_PATCH_NO_PATCH", "SUPPLY_CHAIN_NO_SIGNALS", "VARIANT_NO_CONFIRMED_ROOT_CAUSE", "ASVS_REVIEW_NO_QUALITY_RUN"]) assert.ok(applicability.has(expected), `${expected} was not found by the scan`);
  const kinds = invalidKinds();
  assert.equal(kinds.size, 4);
  const keys = [
    ...[...applicability].map((code) => `semres_na_${code}`),
    ...[...kinds].map((kind) => `semres_invalid_${kind}`),
    ...["calls", "tokens", "time"].map((dimension) => `semres_budget_${dimension}`),
    ...["not_applicable", "invalid", "details", "budget", "unfinished", "pending", "unread", "no_tool_backend", "masking_tools", "cancelled"].map((name) => `semres_why_${name}`),
  ];
  for (const language of ["en", "pt-BR"]) {
    const catalog = messages(language);
    const missing = keys.filter((key) => typeof catalog[key] !== "string" || catalog[key].trim() === "");
    assert.deepEqual(missing, [], `texts missing in ${language}`);
  }
  // A sentence left untranslated shows as the same text in both languages.
  const en = messages("en");
  const pt = messages("pt-BR");
  assert.deepEqual(keys.filter((key) => en[key] === pt[key] && key !== "semres_budget_tokens"), []);
});

test("the reasons the report explains are the ones the screen words", () => {
  const server = read("src", "core", "semantic", "final-report.ts");
  const screen = read("src", "core", "semantic", "report-text.ts");
  const given = new Set([...server.matchAll(/return \{ kind: "([a-z-]+)"/g)].map((m) => m[1]));
  const worded = new Set([...screen.matchAll(/case "([a-z-]+)":/g)].map((m) => m[1]));
  assert.ok(given.size >= 6);
  assert.deepEqual([...given].filter((kind) => !worded.has(kind)), []);
});
