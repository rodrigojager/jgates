import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cargoTestAdapter, parseLibtestOutput } from "../dist/adapters/cargo-test/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { translator } from "../dist/i18n/index.js";

import { setLocale } from "../dist/i18n/index.js";

setLocale("en");
const message = translator("cargo-test", "en");
const tool = "cargo-test";
const stageId = "cargo-test#tests";
const namedRule = "cargo-test.test-failed";
const unattributedRule = "cargo-test.failed-unattributed";
const name = "tests::smoke";
const first = { file: "src/first.rs", line: 7, column: 3, panic: "first binary panic" };
const second = { file: "src/second.rs", line: 11, column: 5, panic: "second binary panic" };

function counts(passed, failed) {
  return { passed, failed, ignored: 0 };
}

function summary(passed, failed) {
  const status = failed === 0 ? "ok" : "FAILED";
  return `test result: ${status}. ${passed} passed; ${failed} failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n`;
}

function failureBlock({ file, line, column, panic }, { testName = name, failed = 1 } = {}) {
  return [
    `running ${failed} ${failed === 1 ? "test" : "tests"}`,
    `test ${testName} ... FAILED`,
    "",
    "failures:",
    "",
    `---- ${testName} stdout ----`,
    `thread '${testName}' panicked at ${file}:${line}:${column}:`,
    panic,
    "",
    "failures:",
    `    ${testName}`,
    "",
    summary(0, failed),
  ].join("\n");
}

// Use the same Node stand-in convention as the Cargo override, at the adapter's planned-command boundary.
async function setup(t, stdout, exitCode, stderr = "") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d4-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  const logsDir = path.join(runDir, "logs");
  const outputsDir = path.join(runDir, "outputs");
  fs.mkdirSync(path.join(workspacePath, "src"), { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(workspacePath, "Cargo.toml"), '[package]\nname = "audit-d4"\nversion = "0.1.0"\n');
  for (const { file } of [first, second]) {
    fs.writeFileSync(path.join(workspacePath, file), "// Panic location from the recorded output.\n");
  }
  const standIn = path.join(root, "cargo.cjs");
  fs.writeFileSync(standIn, [
    'const fs = require("node:fs");',
    `fs.writeFileSync(1, ${JSON.stringify(stdout)});`,
    `fs.writeFileSync(2, ${JSON.stringify(stderr)});`,
    `process.exitCode = ${exitCode};`,
  ].join("\n"));

  const item = {
    id: stageId,
    tool,
    adapter: tool,
    label: "Cargo tests",
    capabilities: ["tests"],
    requirement: "required",
    reason: { message: "Required Rust test suite" },
    availability: { status: "available" },
    limits: { timeoutSeconds: 10 },
    versions: { toolVersion: "1.85.0" },
  };
  const invocation = {
    id: tool,
    adapter: tool,
    command: {
      executable: process.execPath,
      args: [standIn, "test"],
      cwd: "{workspace}",
      env: {},
    },
  };
  const plan = { invocations: [invocation], groups: { willRun: [item] } };
  return cargoTestAdapter.run({ workspacePath, runDir, logsDir, outputsDir, env: process.env }, plan, tool);
}

const mine = (output) => output.findings.filter((finding) => finding.tool === tool);
const metric = (output, id) => output.metrics?.find((entry) => entry.id === id)?.value;

function assertCompleted(output, { failed, executed, blockers, nativeExit }) {
  const decision = computeDecision({ ...output, resolved: true });
  assert.equal(decision.decision, blockers > 0 ? "failed" : "passed");
  assert.equal(decision.exitCode, blockers > 0 ? 1 : 0);
  assert.equal(decision.complete, true);
  assert.equal(decision.blockingViolations, blockers);
  assert.deepEqual(decision.unsatisfied, []);
  const stage = output.stages.find(({ id }) => id === stageId);
  assert.equal(stage.state, "completed");
  assert.equal(stage.nativeStatus, `exit ${nativeExit}`);
  assert.equal(stage.blockingViolations, blockers);
  assert.equal(stage.findings, blockers);
  assert.equal(metric(output, "tests.executed"), executed);
  assert.equal(metric(output, "tests.failed"), failed);
  assert.equal(metric(output, "tests.passed"), executed - failed);
  assert.equal(metric(output, "tests.skipped"), 0);
  assert.equal(stage.reason, message("cargo-test_reason_tests", { version: "1.85.0", executed, failed, skipped: 0 }));
  assert.equal(mine(output).length, blockers);
}

function assertNamed(output, panic, testName = name, block) {
  const finding = mine(output).find(({ location }) => location?.path === panic.file);
  assert.ok(finding, `Expected a finding at ${panic.file}`);
  assert.deepEqual(finding.location, { path: panic.file, line: panic.line, column: panic.column });
  assert.equal(finding.ruleId, namedRule);
  assert.equal(finding.stageId, stageId);
  assert.equal(finding.blocking, true);
  const expected = block === undefined
    ? message("cargo-test_finding_test", { name: testName, message: panic.panic })
    : message("cargo-test_finding_test_block", { name: testName, block, message: panic.panic });
  assert.equal(finding.message, expected);
  assert.ok(finding.message.includes(testName));
  assert.ok(finding.message.includes(panic.panic));
  if (block !== undefined) assert.match(finding.message, new RegExp(`\\b${block}\\b`));
}

function assertUnattributed(output, count) {
  const findings = mine(output).filter(({ ruleId }) => ruleId === unattributedRule);
  assert.equal(findings.length, 1);
  const [finding] = findings;
  assert.equal(finding.stageId, stageId);
  assert.equal(finding.blocking, true);
  assert.equal(finding.message, message("cargo-test_finding_unattributed", { count }));
  assert.match(finding.message, new RegExp(`\\b${count}\\b`));
  assert.match(finding.message, /fail/i);
}

for (const { order, panics } of [
  { order: "first then second", panics: [first, second] },
  { order: "second then first", panics: [second, first] },
]) {
  const stdout = panics.map((panic) => failureBlock(panic)).join("\n");

  test(`58: parser keeps both panic occurrences (${order})`, () => {
    const report = parseLibtestOutput(stdout);
    assert.equal(report.ok, true);
    assert.deepEqual(report.counts, counts(0, 2));
    assert.equal(report.summaries, 2);
    assert.equal(report.failures.length, 2);
    assert.equal(report.tests.length, 2);
    for (const entry of report.tests) {
      assert.equal(entry.name, name);
      assert.equal(entry.status, "failed");
    }
    assert.deepEqual(report.blocks, [
      { index: 1, counts: counts(0, 1), named: 1 },
      { index: 2, counts: counts(0, 1), named: 1 },
    ]);
    assert.equal(report.unattributed, 0);
    for (const [index, { file, line, column, panic }] of panics.entries()) {
      const failure = report.failures.find(({ block }) => block === index + 1);
      assert.ok(failure, `Expected a failure in block ${index + 1}`);
      assert.deepEqual(failure, { name, block: index + 1, file, line, column, message: panic, minimalInput: null });
    }
  });

  test(`58: adapter blocks on both same-named failures (${order})`, async (t) => {
    const output = await setup(t, stdout, 101);
    assertCompleted(output, { executed: 2, failed: 2, blockers: 2, nativeExit: 101 });
    for (const [index, panic] of panics.entries()) assertNamed(output, panic, name, index + 1);
  });
}

test("58: distinct names still produce two correctly located findings", async (t) => {
  const otherName = "tests::other";
  const stdout = [failureBlock(first), failureBlock(second, { testName: otherName })].join("\n");
  const output = await setup(t, stdout, 101);
  assertCompleted(output, { executed: 2, failed: 2, blockers: 2, nativeExit: 101 });
  assertNamed(output, first);
  assertNamed(output, second, otherName);
});

test("59: a summary-only failure blocks the required tests stage", async (t) => {
  const output = await setup(t, `running 1 test\n\n${summary(0, 1)}`, 101);
  assertCompleted(output, { executed: 1, failed: 1, blockers: 1, nativeExit: 101 });
  assertUnattributed(output, 1);
});

test("59: partial detail reports the named failure and the remaining failure count", async (t) => {
  const stdout = failureBlock(first, { failed: 2 });
  const output = await setup(t, stdout, 101);
  assertCompleted(output, { executed: 2, failed: 2, blockers: 2, nativeExit: 101 });
  assertNamed(output, first);
  assertUnattributed(output, 1);
  assert.equal(parseLibtestOutput(stdout).unattributed, 1);
});

test("59: summaries without running lines still contribute to the unattributed count", async (t) => {
  const stdout = [failureBlock(first), summary(0, 1), summary(1, 2)].join("\n");
  const output = await setup(t, stdout, 101);
  assertCompleted(output, { executed: 5, failed: 4, blockers: 2, nativeExit: 101 });
  assertNamed(output, first);
  assertUnattributed(output, 3);
  const report = parseLibtestOutput(stdout);
  assert.deepEqual(report.blocks, [
    { index: 1, counts: counts(0, 1), named: 1 },
    { index: 2, counts: counts(0, 1), named: 0 },
    { index: 3, counts: counts(1, 2), named: 0 },
  ]);
  assert.equal(report.unattributed, 3);
});

test("59: a fully detailed failure still blocks with only the named finding", async (t) => {
  const output = await setup(t, failureBlock(first), 101);
  assertCompleted(output, { executed: 1, failed: 1, blockers: 1, nativeExit: 101 });
  assertNamed(output, first);
});

test("59: an all-passing summary and exit zero still pass", async (t) => {
  const output = await setup(t, `running 1 test\ntest ${name} ... ok\n\n${summary(1, 0)}`, 0);
  assertCompleted(output, { executed: 1, failed: 0, blockers: 0, nativeExit: 0 });
});

test("59: a compile error without a summary still leaves the required stage incomplete", async (t) => {
  const diagnostic = "error[E0308]: mismatched types";
  const output = await setup(t, "", 101, `${diagnostic}\n`);
  const decision = computeDecision({ ...output, resolved: true });
  assert.equal(decision.decision, "incomplete");
  assert.equal(decision.exitCode, 2);
  assert.equal(decision.complete, false);
  assert.equal(decision.blockingViolations, 0);
  assert.deepEqual(decision.unsatisfied, [{ requirementId: stageId, state: "error" }]);
  const [stage] = output.stages;
  assert.equal(stage.state, "error");
  assert.equal(stage.interpreted, false);
  assert.ok(stage.reason.includes(message("cargo-test_exit_error", { code: 101, detail: diagnostic })));
  assert.match(stage.reason, /summary/i);
  assert.deepEqual(mine(output), []);
  assert.equal(metric(output, "tests.failed"), undefined);
});
