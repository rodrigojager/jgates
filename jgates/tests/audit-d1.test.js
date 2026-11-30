import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readCheckstyle, readJunit, readSarif } from "../dist/core/evidence/index.js";
import { translator } from "../dist/i18n/index.js";

const main = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const python = fileURLToPath(new URL(
  process.platform === "win32" ? "../../.venv/Scripts/python.exe" : "../../.venv/bin/python",
  import.meta.url,
));
const message = translator("generic-command", "en");

const reportWriter = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const [out, content, code] = process.argv.slice(2);",
  "fs.mkdirSync(path.dirname(out), { recursive: true });",
  "fs.writeFileSync(out, content);",
  "process.exit(Number(code));",
].join("\n");

function reportProject(t, { kind, content, code = 0, failOn }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "workspace");
  const emptyBin = path.join(root, "bin");
  fs.mkdirSync(dir);
  fs.mkdirSync(emptyBin);
  const git = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  assert.equal(git.status, 0, git.error?.message ?? git.stderr);
  const env = {
    ...process.env,
    JGATES_HOME: path.join(root, "home"),
    JGATES_PYTHON: python,
    // The Python override must not discover a real Semgrep next to it.
    JGATES_SEMGREP: path.join(emptyBin, "semgrep"),
    JGATES_NO_CACHE: "1",
    PATH: emptyBin,
  };
  const cli = (...args) => spawnSync(process.execPath, [
    main, ...args, "--cwd", dir, "--locale", "en", "--no-interactive", "--json",
  ], { env, encoding: "utf8", input: "", timeout: 120_000 });
  const init = cli("init", "--profile", "minimal");
  assert.equal(init.status, 0, init.error?.message ?? init.stdout + init.stderr);

  const file = kind === "sarif" ? "out.sarif" : "out.xml";
  const args = ["{workspace}/report.js", "{outputDir}/" + file, content, String(code)];
  const template = [
    "schemaVersion: 1",
    "id: gen",
    "extends: [builtin:base]",
    "config:",
    "  tools:",
    "    gen-check:",
    "      adapter: generic-command",
    "      enabled: true",
    "      capabilities: [lint]",
    "      command: " + JSON.stringify(process.execPath),
    "      args: " + JSON.stringify(args),
    "      config:",
    "        effects: { readsCode: true, writesOutputs: false, mayChangeCode: false, executesProjectCode: true, usesNetwork: false }",
    "        evidence: { kind: " + kind + ", file: " + file + (failOn ? ", failOn: " + failOn : "") + " }",
    "",
  ].join("\n");
  const templatePath = ".jgates/templates/gen.yml";
  fs.mkdirSync(path.join(dir, ".jgates", "templates"), { recursive: true });
  fs.writeFileSync(path.join(dir, templatePath), template);
  fs.writeFileSync(path.join(dir, "report.js"), reportWriter);
  fs.appendFileSync(path.join(dir, "jgates.yml"), "  - id: gen\n    source: " + templatePath + "\n    activation: always\n");

  return { run: (...args) => cli("run", ...args) };
}

const stageOf = (result) => result.stages.find((stage) => stage.id === "gen-check#lint");
const exitCode = { passed: 0, failed: 1, incomplete: 2 };

function runReport(t, options, expected) {
  const { run } = reportProject(t, options);
  const execution = run("--only", "tool:gen-check");
  assert.ifError(execution.error);
  const output = execution.stdout + execution.stderr;
  assert.equal(execution.status, exitCode[expected.decision], output);
  const result = JSON.parse(execution.stdout);
  assert.equal(result.decision, expected.decision, output);
  assert.equal(result.complete, expected.interpreted);
  const stage = stageOf(result);
  assert.ok(stage, output);
  assert.equal(stage.state, "completed");
  assert.equal(stage.nativeStatus, "exit " + (options.code ?? 0));
  if (expected.interpreted) assert.notEqual(stage.interpreted, false);
  else assert.equal(stage.interpreted, false);
  assert.equal(stage.blockingViolations ?? 0, expected.blocking ?? 0);
  assert.equal(stage.findings ?? 0, expected.findings ?? 0);
  const findings = result.findings.filter((finding) => finding.tool === "gen-check");
  assert.equal(findings.length, expected.findings ?? 0);
  assert.equal(findings.filter((finding) => finding.blocking).length, expected.blockingFindings ?? expected.blocking ?? 0);
  return { stage, findings };
}

function assertPartialReason(stage, format, detailPattern, { total = 0, blocking = 0 } = {}) {
  const key = "generic_reason_report_partial";
  const detail = "__REPORT_DETAIL__";
  const params = {
    executable: process.execPath,
    code: 0,
    format,
    file: format === "sarif" ? "out.sarif" : "out.xml",
    failOn: format === "sarif" ? "error" : "failure",
    total,
    blocking,
    detail,
  };
  for (const locale of ["en", "pt-BR"]) {
    const rendered = translator("generic-command", locale)(key, params);
    assert.notEqual(rendered, key, locale);
    assert.ok(rendered.includes(detail), rendered);
  }
  const [prefix, suffix] = message(key, params).split(detail);
  assert.ok(stage.reason.startsWith(prefix) && stage.reason.endsWith(suffix), stage.reason);
  assert.match(stage.reason.slice(prefix.length, stage.reason.length - suffix.length), detailPattern);
}

const zeroCounts = { tests: 0, failures: 0, errors: 0, skipped: 0 };

for (const [element, content] of [
  ["testcase", '<testsuite><testcase name="unfinished">'],
  ["testsuite", '<testsuite><testcase name="listed"/>'],
  ["testsuites", '<testsuites><testsuite><testcase name="listed"/></testsuite>'],
]) {
  test("34: rejects JUnit ending before </" + element + ">", (t) => {
    const problem = "the JUnit report ends before </" + element + ">";
    if (element === "testcase") {
      const { stage } = runReport(t, { kind: "junit", content }, { decision: "incomplete", interpreted: false });
      assert.ok(stage.reason.includes(problem), stage.reason);
    }
    const report = readJunit(content);
    assert.equal(report.ok, false);
    assert.equal(report.problem, problem);
  });
}

test("34: refuses a non-JUnit root even when it contains a testsuite", () => {
  assert.equal(readJunit('<html><testsuite tests="0"/></html>').ok, false);
});

test("34: refuses more listed cases than a suite declares", () => {
  const report = readJunit('<testsuite tests="1"><testcase name="one"/><testcase name="two"/></testsuite>');
  assert.equal(report.ok, false);
  assert.match(report.problem, /declares 1, lists 2/);
});

test("34: aggregate-only failures block but leave JUnit coverage partial", (t) => {
  const content = '<testsuite tests="3" failures="2" errors="0" skipped="0"/>';
  const { stage, findings: [finding] } = runReport(t, { kind: "junit", content }, {
    decision: "failed", interpreted: false, blocking: 1, findings: 1,
  });
  const report = readJunit(content);
  assert.equal(report.ok, true);
  assert.equal(report.total, 0);
  const counts = { tests: 3, failures: 2, errors: 0, skipped: 0 };
  assert.deepEqual(report.declared, counts);
  assert.deepEqual(report.unlisted, counts);
  assert.equal(finding.ruleId, "test-unlisted-failures");
  const key = "generic_finding_unlisted_failures";
  for (const locale of ["en", "pt-BR"]) {
    const rendered = translator("generic-command", locale)(key, { failures: 2, errors: 0 });
    assert.notEqual(rendered, key, locale);
    assert.match(rendered, /\b2\b/);
    assert.match(rendered, /\b0\b/);
  }
  assert.equal(finding.message, message(key, { failures: 2, errors: 0 }));
  assertPartialReason(stage, "junit", /\b3\b/, { total: 1, blocking: 1 });
});

test("34: a short listing without declared failures leaves the run incomplete", (t) => {
  const content = '<testsuite tests="2" failures="0"><testcase name="listed"/></testsuite>';
  const { stage } = runReport(t, { kind: "junit", content }, { decision: "incomplete", interpreted: false });
  assert.deepEqual(readJunit(content).unlisted, { ...zeroCounts, tests: 1 });
  assertPartialReason(stage, "junit", /\b1\b/);
});

test("34: a valid empty JUnit suite reports zero tests and can pass", (t) => {
  const content = '<testsuite tests="0"/>';
  runReport(t, { kind: "junit", content }, { decision: "passed", interpreted: true });
  const report = readJunit(content);
  assert.equal(report.ok, true);
  assert.equal(report.total, 0);
  assert.deepEqual(report.cases, []);
  assert.deepEqual(report.declared, zeroCounts);
  assert.deepEqual(report.unlisted, zeroCounts);
});

test("34: a fully listed JUnit report is complete and counts only innermost aggregates", (t) => {
  const content = '<testsuites><testsuite name="parent" tests="2" skipped="1">' +
    '<testsuite name="a" tests="1" failures="0"><testcase name="passed"/></testsuite>' +
    '<testsuite name="b" tests="1" disabled="1"><testcase name="skipped"><skipped/></testcase></testsuite>' +
    "</testsuite></testsuites>";
  runReport(t, { kind: "junit", content }, { decision: "passed", interpreted: true });
  const report = readJunit(content);
  assert.equal(report.ok, true);
  assert.equal(report.total, 2);
  assert.equal(report.skipped, 1);
  assert.deepEqual(report.declared, { ...zeroCounts, tests: 2, skipped: 1 });
  assert.deepEqual(report.unlisted, zeroCounts);
});

test("34: a fully listed JUnit suite without aggregate attributes still passes", (t) => {
  const content = '<testsuite><testcase name="passed"/></testsuite>';
  runReport(t, { kind: "junit", content }, { decision: "passed", interpreted: true });
  const report = readJunit(content);
  assert.equal(report.ok, true);
  assert.equal(report.total, 1);
  assert.equal(report.declared, null);
  assert.deepEqual(report.unlisted, zeroCounts);
});

test("35: an empty self-closing Checkstyle root passes", (t) => {
  const content = "<checkstyle/>";
  runReport(t, { kind: "checkstyle", content }, { decision: "passed", interpreted: true });
  const report = readCheckstyle(content);
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);
});

for (const [description, content, problem] of [
  ["HTML with a Checkstyle marker in a comment", "<html><!-- <checkstyle> --><body>Unavailable</body></html>", "not a Checkstyle document"],
  ["an unclosed root", '<checkstyle><file name="A.java"/>', "unfinished Checkstyle document"],
  ["an unclosed file", '<checkstyle><file name="A.java"></checkstyle>', "unfinished Checkstyle document"],
]) {
  test("35: rejects " + description, (t) => {
    const { stage } = runReport(t, { kind: "checkstyle", content }, { decision: "incomplete", interpreted: false });
    assert.ok(stage.reason.includes(problem), stage.reason);
    const report = readCheckstyle(content);
    assert.equal(report.ok, false);
    assert.equal(report.problem, problem);
  });
}

const sarifRun = (results, invocations) => ({
  tool: { driver: { name: "my-linter", version: "0.9.1", rules: [] } },
  results,
  invocations,
});
const sarifDoc = (...runs) => JSON.stringify({ version: "2.1.0", runs });
const sarifResult = (ruleId, level) => ({
  ruleId,
  level,
  message: { text: ruleId + " message" },
  locations: [{ physicalLocation: { artifactLocation: { uri: "src/a.py" }, region: { startLine: 3 } } }],
});
const successful = { executionSuccessful: true };
const failed = { executionSuccessful: false };
const notification = (text) => ({ message: { text } });

test("36: a successful SARIF invocation with no findings passes", (t) => {
  const content = sarifDoc(sarifRun([], [successful]));
  runReport(t, { kind: "sarif", content }, { decision: "passed", interpreted: true });
  const report = readSarif(content);
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.failedInvocations, []);
});

test("36: an unsuccessful empty SARIF invocation stays incomplete at wrapper exit zero", (t) => {
  const content = sarifDoc(sarifRun([], [failed]));
  const { stage } = runReport(t, { kind: "sarif", content }, { decision: "incomplete", interpreted: false });
  const report = readSarif(content);
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);
  assert.equal(report.failedInvocations.length, 1);
  assert.match(report.failedInvocations[0], /\b0\b.*executionSuccessful=false/);
  assertPartialReason(stage, "sarif", /executionSuccessful=false/);
});

test("36: unsuccessful SARIF preserves its findings and known blockers at wrapper exit zero", (t) => {
  const detail = "Analysis stopped while reading input";
  const invocations = [successful, { ...failed, toolExecutionNotifications: [
    notification(detail),
    notification("Later notification"),
  ] }, failed];
  const content = sarifDoc(sarifRun([], [successful]), sarifRun([
    sarifResult("L001", "error"), sarifResult("L002", "warning"),
  ], invocations));
  const { stage, findings } = runReport(t, { kind: "sarif", content }, {
    decision: "failed", interpreted: false, blocking: 1, findings: 2,
  });
  const report = readSarif(content);
  assert.equal(report.ok, true);
  assert.equal(report.findings.length, 2);
  assert.equal(report.failedInvocations.length, 2);
  assert.match(report.failedInvocations[0], /\b1\b/);
  assert.ok(report.failedInvocations[0].includes(detail));
  assert.doesNotMatch(report.failedInvocations[0], /Later notification/);
  assert.match(report.failedInvocations[1], /\b1\b.*executionSuccessful=false/);
  assertPartialReason(stage, "sarif", /Analysis stopped while reading input/, { total: 2, blocking: 1 });
  assert.ok(stage.reason.includes("executionSuccessful=false"), stage.reason);
  assert.deepEqual(findings.map(({ ruleId, severity, blocking, message }) => ({ ruleId, severity, blocking, message }))
    .sort((a, b) => a.ruleId.localeCompare(b.ruleId)), [
    { ruleId: "L001", severity: "error", blocking: true, message: "L001 message" },
    { ruleId: "L002", severity: "warning", blocking: false, message: "L002 message" },
  ]);
});

test("36: a successful empty SARIF report still needs a successful wrapper exit", (t) => {
  const content = sarifDoc(sarifRun([], [successful]));
  const { stage } = runReport(t, { kind: "sarif", content, code: 2 }, {
    decision: "failed", interpreted: true, blocking: 1, blockingFindings: 0,
  });
  assert.match(stage.reason, /an empty report is not trusted/);
});

for (const failOn of ["failure", "error"]) {
  for (const [outcome, body, ruleId, reasonKey, detail] of [
    ["assertion failure", '<failure message="expected equality"/>', "test-failed", "generic_finding_test_failed", "expected equality"],
    ["execution error", '<error message="fixture setup failed"/>', "test-error", "generic_finding_test_error", "fixture setup failed"],
    ["pass", "", null, null, null],
  ]) {
    test("37: " + outcome + " with failOn " + failOn, (t) => {
      const content = '<testsuite><testcase name="example" classname="Suite" file="tests/example.js" line="7">' +
        body + "</testcase></testsuite>";
      const { stage, findings } = runReport(t, { kind: "junit", content, failOn }, {
        decision: ruleId ? "failed" : "passed", interpreted: true,
        blocking: ruleId ? 1 : 0, findings: ruleId ? 1 : 0,
      });
      assert.match(stage.reason, ruleId ? /1 at or above/ : /none at or above/);
      assert.ok(stage.reason.includes(failOn), stage.reason);
      if (ruleId) {
        const [finding] = findings;
        assert.equal(finding.ruleId, ruleId);
        assert.equal(finding.severity, ruleId === "test-failed" ? "failure" : "error");
        assert.deepEqual(finding.location, { path: "tests/example.js", line: 7 });
        assert.equal(finding.message, message(reasonKey, { test: "Suite::example", message: detail }));
      }
    });
  }
}

test("37: both extension guides publish both thresholds for failed and errored JUnit cases", () => {
  for (const [locale, failure, error] of [
    ["en", /\bfail(?:s|ed|ure|ures)?\b/i, /\berror(?:s|ed)?\b/i],
    ["pt-BR", /\bfalh(?:a|as|ou|am)\b/i, /\berros?\b/i],
  ]) {
    const guide = fs.readFileSync(new URL("../../docs/jgates/extension." + locale + ".md", import.meta.url), "utf8");
    const row = guide.split(/\r?\n/).find((line) => line.startsWith("| `junit` |"));
    assert.ok(row, locale);
    const outcome = row.split("|")[3];
    const description = outcome.replace(/`[^`]*`/g, "");
    assert.match(description, failure);
    assert.match(description, error);
    assert.match(outcome, /\bfailOn\b.*\bfailure\b.*\berror\b/);
  }
});
