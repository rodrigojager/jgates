import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { jestAdapter, readJestResults } from "../dist/adapters/jest/index.js";
import { parseVitestReport, vitestAdapter } from "../dist/adapters/vitest/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { runInScope } from "../dist/core/runner/index.js";
import { setLocale } from "../dist/i18n/index.js";

setLocale("en");

const scratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));
const readerWorkspace = path.resolve("audit-d3-reader");
const relativeFile = "src/invoice.test.js";
const teardown = "Error: teardown could not close the test environment";
const threshold = "ERROR: Coverage for lines (40%) does not meet global threshold (80%)";

function reportFor(workspace, assertions, success = assertions.every((item) => item.status === "passed")) {
  const passed = assertions.filter((item) => item.status === "passed").length;
  return JSON.stringify({
    success,
    numTotalTests: assertions.length,
    numPassedTests: passed,
    numFailedTests: assertions.length - passed,
    testResults: [{
      name: path.join(workspace, relativeFile),
      status: passed === assertions.length ? "passed" : "failed",
      assertionResults: assertions,
    }],
  });
}

function assertionFailure(workspace, { suite, message, stack, location }) {
  return {
    ancestorTitles: ["Invoice", suite],
    title: "returns total",
    fullName: `Invoice ${suite} returns total`,
    status: "failed",
    failureMessages: [
      stack ? `${message}\n    at Object.<anonymous> (${path.join(workspace, relativeFile)}:${stack[0]}:${stack[1]})` : message,
    ],
    ...(location ? { location } : {}),
  };
}

async function runAdapter(t, adapter, {
  exitCode, signal = null, cancelled = false, stderr = "", coverage = false, report,
}) {
  const root = fs.mkdtempSync(path.join(scratch, "audit-d3-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  const outputsDir = path.join(runDir, "outputs");
  const logsDir = path.join(runDir, "logs");
  const imageJson = path.join(root, "image.json");
  fs.mkdirSync(workspacePath);
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(imageJson, "{}");

  const tool = adapter === jestAdapter ? "jest" : "vitest";
  const outDir = path.join(outputsDir, tool, tool);
  const args = coverage ? ["--coverage.enabled"] : [];
  const capabilities = coverage ? ["unit", "coverage"] : ["unit"];
  const plan = {
    invocations: [{
      id: tool,
      adapter: tool,
      command: { executable: tool, args, cwd: workspacePath, env: {} },
    }],
    groups: {
      willRun: capabilities.map((capability) => ({
        id: `${tool}#${capability}`,
        tool,
        adapter: tool,
        label: capability,
        capabilities: [capability],
        requirement: "required",
        reason: { message: `${capability} is required` },
        availability: { status: "available" },
        limits: { timeoutSeconds: 10 },
        versions: { toolVersion: "3.0.0" },
      })),
    },
  };
  const timestamp = new Date().toISOString();
  let launches = 0;
  // Supply the runner's process facts directly so a signal and a cancellation are distinct on every platform.
  const launcher = {
    handles: () => true,
    async run(spec) {
      launches += 1;
      assert.equal(spec.executable, tool);
      fs.writeFileSync(path.join(outDir, `${tool}.json`), report(workspacePath));
      if (coverage) {
        fs.mkdirSync(path.join(outDir, "coverage"));
        fs.writeFileSync(path.join(outDir, "coverage", "coverage-summary.json"),
          JSON.stringify({ total: { lines: { total: 10, covered: 4 } } }));
      }
      return {
        exitCode, signal, cancelled, stderr, stdout: "", durationMs: 1,
        timedOut: false, truncated: false, spawnError: null, pid: null,
        startedAt: timestamp, finishedAt: timestamp,
        stdoutBytes: 0, stderrBytes: Buffer.byteLength(stderr), logTruncated: false,
      };
    },
  };
  const output = await runInScope({ launcher }, () => adapter.run({
    workspacePath, runDir, outputsDir, logsDir, env: { JGATES_IMAGE_JSON: imageJson },
  }, plan, tool));
  assert.equal(launches, 1);
  return output;
}

function assertDecision(output, decision, complete, exitCode, cancelled = false) {
  const result = computeDecision({
    resolved: true, cancelled, requirements: output.requirements, stages: output.stages, disabled: output.disabled,
  });
  assert.equal(result.decision, decision, JSON.stringify(output.stages));
  assert.equal(result.complete, complete);
  assert.equal(result.exitCode, exitCode);
}

function assertCounts(output, passed, failed) {
  const counts = new Map(output.metrics?.map(({ id, value }) => [id, value]));
  assert.equal(counts.get("tests.executed"), passed + failed);
  assert.equal(counts.get("tests.passed"), passed);
  assert.equal(counts.get("tests.failed"), failed);
  assert.equal(counts.get("tests.skipped"), 0);
}

const retail = { suite: "Retail", message: "Expected retail total to be 20", stack: [15, 3] };
const wholesale = { suite: "Wholesale", message: "Expected wholesale total to be 12", stack: [52, 8] };

for (const inputs of [[retail, wholesale], [wholesale, retail]]) {
  const order = inputs.map(({ suite }) => suite).join(" then ");
  const report = (workspace) => reportFor(workspace, inputs.map((input) => assertionFailure(workspace, input)));

  test(`57: Jest reader keeps each assertion with its own failure, ${order}`, () => {
    const text = report(readerWorkspace);
    const result = readJestResults(text, readerWorkspace);
    assert.equal(result.ok, true, result.problem);
    const expected = inputs.map(({ suite, message, stack }) => ({
      name: `Invoice ${suite} returns total`, file: relativeFile, line: stack[0], status: "failed", message,
    }));
    assert.deepEqual(result.cases.map(({ name, file, line, status, message }) => ({ name, file, line, status, message })), expected);
    const normalized = parseVitestReport(text, readerWorkspace);
    assert.deepEqual(normalized.failures.map(({ test }) => test), [0, 1]);
    assert.deepEqual(normalized.tests.map(({ fullName, message, line }) => ({ fullName, message, line })),
      expected.map(({ name, message, line }) => ({ fullName: name, message, line })));
  });

  test(`57: Jest adapter reports both blocking findings with their own evidence, ${order}`, async (t) => {
    const output = await runAdapter(t, jestAdapter, { exitCode: 1, report });
    assertDecision(output, "failed", true, 1);
    assertCounts(output, 0, 2);
    assert.equal(output.stages[0].blockingViolations, 2);
    assert.deepEqual(output.findings.map(({ ruleId, message, blocking, location }) => ({
      ruleId, message, blocking, path: location?.path, line: location?.line,
    })), inputs.map(({ suite, message, stack }) => ({
      ruleId: "jest.test-failed",
      message: `Test Invoice ${suite} returns total failed: ${message}`,
      blocking: true,
      path: relativeFile,
      line: stack[0],
    })));
  });
}

const declaration = { line: 37, column: 4 };
for (const { label, location, stack, line, column, source } of [
  { label: "declaration only", location: declaration, line: 37, column: 4, source: "declaration" },
  { label: "stack only", stack: [52, 8], line: 52, column: 8, source: "stack" },
  { label: "stack wins over a different declaration", location: declaration, stack: [52, 8], line: 52, column: 8, source: "stack" },
  { label: "no coordinates, file retained", line: null, column: null, source: null },
]) {
  test(`65: Jest uses the right finding location with ${label}`, async (t) => {
    const report = (workspace) => reportFor(workspace, [assertionFailure(workspace, {
      suite: "Retail", message: retail.message, location, stack,
    })]);
    const text = report(readerWorkspace);
    const read = readJestResults(text, readerWorkspace);
    assert.equal(read.ok, true, read.problem);
    assert.equal(read.cases.length, 1);
    assert.deepEqual([read.cases[0].file, read.cases[0].line, read.cases[0].column ?? null], [relativeFile, line, column]);

    const output = await runAdapter(t, jestAdapter, { exitCode: 1, report });
    assertDecision(output, "failed", true, 1);
    assert.equal(output.findings.length, 1);
    const finding = output.findings[0];
    assert.equal(finding.ruleId, "jest.test-failed");
    assert.deepEqual([finding.location?.path, finding.location?.line ?? null, finding.location?.column ?? null], [relativeFile, line, column]);
    assert.equal(parseVitestReport(text, readerWorkspace).tests[0].locationSource ?? null, source);
  });
}

const passingReport = (workspace) => reportFor(workspace, [
  { fullName: "Invoice returns total", title: "returns total", status: "passed", failureMessages: [] },
]);
const failingReport = (workspace) => reportFor(workspace, [assertionFailure(workspace, retail)]);

function assertVitestError(output, ids, { reasonCode, nativeStatus, message } = {}) {
  assert.deepEqual(output.stages.map(({ id }) => id), ids);
  for (const stage of output.stages) {
    assert.equal(stage.state, "error", stage.reason);
    assert.equal(stage.interpreted, false);
    if (reasonCode) assert.equal(stage.execution?.reasonCode, reasonCode);
    if (nativeStatus) assert.equal(stage.nativeStatus, nativeStatus);
    if (message) assert.ok(stage.reason?.includes(message), stage.reason);
  }
  assert.deepEqual(output.findings, []);
  assertDecision(output, "incomplete", false, 2);
}

test("62: Vitest exit zero with a passing report completes the required tests", async (t) => {
  const output = await runAdapter(t, vitestAdapter, { exitCode: 0, report: passingReport });
  assert.equal(output.stages.length, 1);
  assert.equal(output.stages[0].state, "completed");
  assert.notEqual(output.stages[0].interpreted, false);
  assert.equal(output.stages[0].nativeStatus, "exit 0");
  assert.match(output.stages[0].reason, /1 test run, 0 failed, 0 skipped/);
  assert.deepEqual(output.findings, []);
  assertCounts(output, 1, 0);
  assertDecision(output, "passed", true, 0);
});

test("62: Vitest teardown exit two makes the passing report incomplete", async (t) => {
  const output = await runAdapter(t, vitestAdapter, {
    exitCode: 2, stderr: `runner starting\nreport written\nteardown began\n${teardown}`, report: passingReport,
  });
  assertVitestError(output, ["vitest#unit"], { reasonCode: "vitest_exit_unexplained", nativeStatus: "exit 2", message: teardown });
  assertCounts(output, 1, 0);
});

test("62: Vitest killed by a signal is an execution error despite the passing report", async (t) => {
  const output = await runAdapter(t, vitestAdapter, { exitCode: null, signal: "SIGTERM", report: passingReport });
  assertVitestError(output, ["vitest#unit"]);
});

test("62: Vitest cancellation takes precedence over the signal for every stage", async (t) => {
  const output = await runAdapter(t, vitestAdapter, {
    exitCode: null, signal: "SIGTERM", cancelled: true, coverage: true, report: passingReport,
  });
  assert.deepEqual(output.stages.map(({ id }) => id), ["vitest#unit", "vitest#coverage"]);
  for (const stage of output.stages) {
    assert.equal(stage.state, "cancelled", stage.reason);
    assert.equal(stage.execution?.reasonCode, "vitest_cancelled");
    assert.match(stage.reason, /cancel/i);
  }
  assert.deepEqual(output.findings, []);
  assertDecision(output, "cancelled", false, 130, true);
});

test("62: Vitest exit one with a coverage diagnostic fails only the coverage threshold", async (t) => {
  const output = await runAdapter(t, vitestAdapter, { exitCode: 1, stderr: threshold, coverage: true, report: passingReport });
  assert.deepEqual(output.stages.map(({ id, state, blockingViolations }) => [id, state, blockingViolations]),
    [["vitest#unit", "completed", 0], ["vitest#coverage", "completed", 1]]);
  assert.deepEqual(output.findings.map(({ ruleId, stageId, message, blocking }) => ({ ruleId, stageId, message, blocking })), [{
    ruleId: "vitest.coverage-threshold", stageId: "vitest#coverage", message: `Coverage threshold not met: ${threshold}`, blocking: true,
  }]);
  assertCounts(output, 1, 0);
  const lines = output.metrics.find(({ id }) => id === "coverage.lines");
  assert.deepEqual([lines?.value, lines?.numerator, lines?.denominator], [40, 4, 10]);
  assertDecision(output, "failed", true, 1);
});

test("62: Vitest exit one with coverage and no threshold diagnostic is unexplained", async (t) => {
  const output = await runAdapter(t, vitestAdapter, { exitCode: 1, stderr: teardown, coverage: true, report: passingReport });
  assertVitestError(output, ["vitest#unit", "vitest#coverage"], {
    reasonCode: "vitest_exit_unexplained", nativeStatus: "exit 1", message: teardown,
  });
  assertCounts(output, 1, 0);
});

test("62: Vitest exit one with a matching failed assertion is a complete test failure", async (t) => {
  const output = await runAdapter(t, vitestAdapter, { exitCode: 1, report: failingReport });
  assert.equal(output.stages[0].state, "completed");
  assert.equal(output.stages[0].blockingViolations, 1);
  assert.deepEqual(output.findings.map(({ ruleId, message }) => [ruleId, message]),
    [["vitest.test-failed", `Test failed: Invoice Retail returns total: ${retail.message}`]]);
  assertCounts(output, 0, 1);
  assertDecision(output, "failed", true, 1);
});

test("62: Vitest exit zero contradicting a failed assertion is incomplete", async (t) => {
  const output = await runAdapter(t, vitestAdapter, { exitCode: 0, report: failingReport });
  assertVitestError(output, ["vitest#unit"], { reasonCode: "vitest_exit_mismatch" });
  assert.match(output.stages[0].reason, /vitest/i);
});

test("62: Vitest exit zero requires report success even without a listed failure", async (t) => {
  const report = (workspace) => reportFor(workspace, [
    { fullName: "Invoice returns total", title: "returns total", status: "passed", failureMessages: [] },
  ], false);
  const output = await runAdapter(t, vitestAdapter, { exitCode: 0, report });
  assertVitestError(output, ["vitest#unit"], { reasonCode: "vitest_exit_mismatch" });
  assert.match(output.stages[0].reason, /vitest/i);
});
