import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parsePlaywrightReport, playwrightAdapter } from "../dist/adapters/playwright/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { setLocale, withLocale } from "../dist/i18n/index.js";

setLocale("en");

const auditScratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));
const specFile = "e2e/store.spec.ts";
const assertionError = "Expected the store to be open";
const setupError = "Could not initialize the storefront";
const noTests = { message: "Error: No tests found" };

const runners = [
  { label: "Playwright JSON", tool: "playwright", runner: "playwright-test", file: specFile },
  { label: "pytest JUnit", tool: "pytest-playwright", runner: "pytest", file: "tests/test_store.py" },
];

function spec(title, status, expectedStatus, results) {
  return { title, file: specFile, line: 7, tests: [{ status, expectedStatus, results }] };
}

const skipped = spec("skipped checkout", "skipped", "skipped", [{ status: "skipped", retry: 0 }]);
const passed = spec("store opens", "expected", "passed", [{ status: "passed", retry: 0 }]);
const failedAttempt = { status: "failed", retry: 0, error: { message: assertionError } };
const failed = spec("store stays open", "unexpected", "passed", [failedAttempt]);
const flaky = spec("checkout finishes", "flaky", "passed", [failedAttempt, { status: "passed", retry: 1 }]);

function playwrightReport({ specs = [], errors = [], strict } = {}) {
  const stats = { expected: 0, skipped: 0, unexpected: 0, flaky: 0 };
  for (const entry of specs) stats[entry.tests[0].status]++;
  const config = strict === undefined ? {} : { failOnFlakyTests: strict };
  const suites = specs.length ? [{ title: specFile, file: specFile, specs }] : [];
  return JSON.stringify({ config, suites, errors, stats });
}

const junitSkip = '<testcase classname="tests.test_store" name="test_skipped"><skipped message="disabled"/></testcase>';
const junitPass = '<testcase classname="tests.test_store" name="test_open"/>';
const junitFail = '<testcase classname="tests.test_store" name="test_stays_open"><failure message="' + assertionError + '"/></testcase>';
const junitSetupError = '<testcase classname="" name="global setup"><error message="' + setupError + '"/></testcase>';
const junitReport = (...cases) => '<testsuites><testsuite name="pytest">' + cases.join("") + '</testsuite></testsuites>';

async function runReport(t, report, nativeExit, runner = runners[0]) {
  const scratch = fs.existsSync(auditScratch) ? auditScratch : os.tmpdir();
  const root = fs.mkdtempSync(path.join(scratch, "jgates-audit-d6-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  const logsDir = path.join(runDir, "logs");
  const outputsDir = path.join(runDir, "outputs");
  const imageJson = path.join(root, "image.json");
  const replay = path.join(root, "replay.cjs");
  const reportSource = path.join(root, "report.txt");
  const caseSource = path.join(workspacePath, runner.file);
  fs.mkdirSync(path.dirname(caseSource), { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(caseSource, "");
  fs.writeFileSync(imageJson, "{}");
  fs.writeFileSync(reportSource, report);
  fs.writeFileSync(replay, [
    'const fs = require("node:fs");',
    'const junit = process.argv.find((arg) => arg.startsWith("--junitxml="));',
    'const output = junit ? junit.slice("--junitxml=".length) : process.env.PLAYWRIGHT_JSON_OUTPUT_NAME;',
    'fs.copyFileSync(' + JSON.stringify(reportSource) + ', output);',
    'process.exitCode = ' + nativeExit + ';',
  ].join("\n"));

  const { tool } = runner;
  const env = {
    ...Object.fromEntries(["PATH", "SystemRoot", "WINDIR"].map((key) => [key, process.env[key]])),
    JGATES_IMAGE_JSON: imageJson,
    JGATES_PLAYWRIGHT: replay,
  };
  const id = tool + "#e2e";
  const planned = withLocale("en", () => playwrightAdapter.plan({
    dir: workspacePath,
    env,
    tool,
    capability: "e2e",
    componentRoot: null,
    timeoutSeconds: 20,
    config: { tools: { [tool]: { e2eRunner: runner.runner, target: "http://store.invalid" } } },
  }));
  assert.equal(planned.availability.status, "available", planned.availability.reason ?? "");
  assert.equal(planned.command.executable, process.execPath);
  assert.equal(planned.command.args[0], replay);

  const plan = {
    invocations: [{ ...planned, id: tool, adapter: "playwright" }],
    groups: { willRun: [{
      id, tool, adapter: "playwright",
      label: planned.label,
      capabilities: ["e2e"],
      requirement: "required",
      reason: { message: "Required E2E evidence" },
      limits: { timeoutSeconds: 20 },
      versions: { toolVersion: planned.toolVersion },
      availability: planned.availability,
    }] },
  };
  const output = await withLocale("en", () =>
    playwrightAdapter.run({ workspacePath, runDir, logsDir, outputsDir, env }, plan, tool));
  assert.equal(output.requirements.length, 1);
  assert.equal(output.requirements[0].required, true);
  assert.equal(output.stages.length, 1);
  const [stage] = output.stages;
  assert.equal(stage.id, id);
  assert.equal(stage.nativeStatus, "exit " + nativeExit, stage.reason);
  return { ...output, ...computeDecision({ ...output, resolved: true }), stage };
}

function assertDecision(result, decision, exitCode, { state = "completed", interpreted = true } = {}) {
  assert.equal(result.decision, decision, result.stage.reason);
  assert.equal(result.exitCode, exitCode);
  assert.equal(result.complete, decision !== "incomplete");
  assert.equal(result.stage.state, state, result.stage.reason);
  if (interpreted) assert.notEqual(result.stage.interpreted, false);
  else assert.equal(result.stage.interpreted, false);
}

function metric(result, name) {
  const id = "tests.e2e." + name;
  const found = result.metrics?.find((item) => item.id === id && item.origin === "playwright");
  assert.ok(found, "missing metric " + id);
  assert.equal(found.unit, "count", id);
  return found;
}

function assertCounts(result, counts) {
  for (const [name, value] of Object.entries(counts)) assert.equal(metric(result, name).value, value, name);
}

function assertFinding(result, rule, message, location) {
  assert.equal(result.findings.length, 1, JSON.stringify(result.findings));
  const [finding] = result.findings;
  assert.equal(finding.ruleId, "playwright." + rule);
  assert.equal(finding.stageId, result.stage.id);
  assert.equal(finding.blocking, true);
  assert.match(finding.message, message);
  if (location) assert.equal(finding.location?.path, location);
}

function assertNothingExecuted(result, skips) {
  assertDecision(result, "incomplete", 2, { interpreted: false });
  // The stage publishes the rendered e2e_nothing_executed reason as text.
  assert.match(result.stage.reason, /nothing was executed/i);
  assertCounts(result, { executed: 0, passed: 0, failed: 0, skipped: skips });
  assert.deepEqual(result.findings, []);
}

for (const runner of runners) {
  const isPytest = runner.runner === "pytest";

  test("107: " + runner.label + " all-skipped required suite provides no execution evidence", async (t) => {
    const report = isPytest ? junitReport(junitSkip) : playwrightReport({ specs: [skipped] });
    const result = await runReport(t, report, 0, runner);
    assertNothingExecuted(result, 1);
    assert.match(result.stage.reason, /\b1\b[^.]*skip|skip[^.]*\b1\b/i);
  });

  test("107: " + runner.label + " skipped test plus a passing test satisfies the requirement", async (t) => {
    const report = isPytest ? junitReport(junitSkip, junitPass) : playwrightReport({ specs: [skipped, passed] });
    const result = await runReport(t, report, 0, runner);
    assertDecision(result, "passed", 0);
    assertCounts(result, { executed: 1, passed: 1, failed: 0, skipped: 1 });
    assert.deepEqual(result.findings, []);
  });

  test("107: " + runner.label + " skipped test plus a failing test identifies the blocking assertion", async (t) => {
    const report = isPytest ? junitReport(junitSkip, junitFail) : playwrightReport({ specs: [skipped, failed] });
    const result = await runReport(t, report, 1, runner);
    assertDecision(result, "failed", 1);
    assertCounts(result, { executed: 1, passed: 0, failed: 1, skipped: 1 });
    assertFinding(result, "e2e-failed", /store stays open|test_stays_open/, runner.file);
    assert.match(result.findings[0].message, /Expected the store to be open/);
  });

  test("107: " + runner.label + " setup error blocks even when no test executes", async (t) => {
    const report = isPytest ? junitReport(junitSetupError) : playwrightReport({ errors: [{ message: setupError }] });
    const result = await runReport(t, report, 1, runner);
    assertDecision(result, "failed", 1);
    assertCounts(result, { executed: 0 });
    assertFinding(result, "e2e-error", /Could not initialize the storefront/);
  });
}

test("112: a flaky retry under strict policy explains exit 1 and identifies the blocking test", async (t) => {
  const result = await runReport(t, playwrightReport({ specs: [flaky], strict: true }), 1);
  assertDecision(result, "failed", 1);
  assertCounts(result, { executed: 1, failed: 0, flaky: 1 });
  assertFinding(result, "e2e-flaky", /checkout finishes/i, specFile);
  assert.match(result.findings[0].message, /flaky|retry/i);
});

test("112: the same flaky retry is permitted when failOnFlakyTests is false", async (t) => {
  const result = await runReport(t, playwrightReport({ specs: [flaky], strict: false }), 0);
  assertDecision(result, "passed", 0);
  assertCounts(result, { executed: 1, passed: 1, failed: 0, flaky: 1 });
  assert.deepEqual(result.findings, []);
});

test("112: an unrelated exit 1 with a clean report stays an operational error", async (t) => {
  const result = await runReport(t, playwrightReport({ specs: [passed] }), 1);
  assertDecision(result, "incomplete", 2, { state: "error", interpreted: false });
  assert.match(result.stage.reason, /ended with code 1, which its report does not explain \(0 failing tests\)/i);
  assert.deepEqual(result.findings, []);
});

test("113: an ordinary pass remains a passing test", async (t) => {
  const result = await runReport(t, playwrightReport({ specs: [passed] }), 0);
  assertDecision(result, "passed", 0);
  assertCounts(result, { executed: 1, passed: 1, failed: 0 });
  assert.match(metric(result, "passed").label, /tests passed/i);
  assert.deepEqual(result.findings, []);
});

test("113: an assertion that fails as expected has its own published count", async (t) => {
  const report = playwrightReport({ specs: [spec("known defect", "expected", "failed", [failedAttempt])] });
  const result = await runReport(t, report, 0);
  assertDecision(result, "passed", 0);
  assertCounts(result, { executed: 1, passed: 0, failed: 0, "expected-failures": 1 });
  assert.match(metric(result, "expected-failures").label, /expected.*fail|fail.*expected/i);
  assert.deepEqual(result.findings, []);
  const [normalized] = parsePlaywrightReport(report, (file) => file).cases;
  assert.equal(normalized.expectedStatus, "failed");
  assert.equal(normalized.status, "expected-failure");
});

test("113: an expected failure that passes produces an unexpected-pass finding", async (t) => {
  const report = playwrightReport({
    specs: [spec("known defect is gone", "unexpected", "failed", [{ status: "passed", retry: 0 }])],
  });
  const result = await runReport(t, report, 1);
  assertDecision(result, "failed", 1);
  assertCounts(result, { executed: 1, passed: 0, failed: 1, "expected-failures": 0 });
  assertFinding(result, "e2e-failed", /known defect is gone/i, specFile);
  assert.match(result.findings[0].message, /unexpected(?:ly)? pass|expected to fail.*pass/i);
  const [normalized] = parsePlaywrightReport(report, (file) => file).cases;
  assert.equal(normalized.expectedStatus, "failed");
  assert.equal(normalized.status, "failed");
});

test("114: No tests found with Playwright exit 1 provides no execution evidence", async (t) => {
  const result = await runReport(t, playwrightReport({ errors: [noTests] }), 1);
  assertNothingExecuted(result, 0);
  assertCounts(result, { errors: 0 });
});

test("114: an empty Playwright report with pass-with-no-tests exit 0 provides no execution evidence", async (t) => {
  const result = await runReport(t, playwrightReport(), 0);
  assertNothingExecuted(result, 0);
  assertCounts(result, { errors: 0 });
});

test("114: a spec that throws while loading reports one suite error and zero failed tests", async (t) => {
  const loadError = { message: "ReferenceError: storefront is not defined", location: { file: specFile, line: 3 } };
  const result = await runReport(t, playwrightReport({ errors: [loadError, noTests] }), 1);
  assertDecision(result, "failed", 1);
  assertCounts(result, { executed: 0, failed: 0, errors: 1 });
  assertFinding(result, "e2e-error", /ReferenceError: storefront is not defined/, specFile);
  assert.equal(result.findings[0].location.line, 3);
});

test("114: one executed failing assertion counts as exactly one failed test", async (t) => {
  const result = await runReport(t, playwrightReport({ specs: [failed] }), 1);
  assertDecision(result, "failed", 1);
  assertCounts(result, { executed: 1, failed: 1 });
  assertFinding(result, "e2e-failed", /Expected the store to be open/, specFile);
});
