import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cargoTestAdapter } from "../dist/adapters/cargo-test/index.js";
import { dotnetTestAdapter } from "../dist/adapters/dotnet-test/index.js";
import { goTestAdapter } from "../dist/adapters/go-test/index.js";
import { jestAdapter } from "../dist/adapters/jest/index.js";
import { playwrightAdapter } from "../dist/adapters/playwright/index.js";
import { pytestAdapter } from "../dist/adapters/pytest/index.js";
import { vitestAdapter } from "../dist/adapters/vitest/index.js";
import { validateDocument } from "../dist/core/config/load/schema.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { failClosed } from "../dist/core/runner/executor.js";
import { runInScope } from "../dist/core/runner/index.js";
import { setLocale } from "../dist/i18n/index.js";

setLocale("en");

const scratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));
const component = "app";
const stackCases = [
  { adapter: pytestAdapter, override: "JGATES_PYTEST", report: "junit.xml" },
  { adapter: vitestAdapter, override: "JGATES_VITEST", report: "vitest.json" },
  { adapter: jestAdapter, override: "JGATES_JEST", report: "jest.json" },
  { adapter: goTestAdapter, override: "JGATES_GO" },
  { adapter: cargoTestAdapter, override: "JGATES_CARGO" },
  { adapter: dotnetTestAdapter, override: "JGATES_DOTNET", report: "results/results.trx" },
  { adapter: playwrightAdapter, override: "JGATES_PLAYWRIGHT", report: "report.json", e2eRunner: "playwright-test" },
  { adapter: playwrightAdapter, override: "JGATES_PLAYWRIGHT", report: "junit.xml", e2eRunner: "pytest" },
];
const pytest = stackCases[0];
const cargo = stackCases[4];

const ruleKey = (capability, limit) => `tests.${capability}.${limit}`;
const sourceOf = (key) => `policy.rules.${key}`;
const thresholds = {
  "executed.minimum": 50,
  "skipped.maximum": 5,
  "skipped.maximumPercent": 5,
};
const breachCases = [
  { setting: "executed.minimum", code: "executed-below-minimum", actual: /\b1\b/ },
  { setting: "skipped.maximum", code: "skipped-above-maximum", actual: /\b99\b/ },
  { setting: "skipped.maximumPercent", code: "skipped-above-maximum-percent", actual: /\b99(?:\.0+)?\s*%/ },
];

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function nativeReport(adapter, runner, testFile, executed, skipped) {
  const cases = Array.from({ length: executed + skipped }, (_, index) => ({
    name: `TestCase${index + 1}`, ran: index < executed,
  }));
  if (adapter === goTestAdapter) {
    const Package = "example.org/audit";
    return [
      { Action: "start", Package },
      ...cases.flatMap(({ name, ran }) => [
        { Action: "run", Package, Test: name },
        { Action: ran ? "pass" : "skip", Package, Test: name },
      ]),
      { Action: "pass", Package },
    ].map((event) => JSON.stringify(event)).join("\n");
  }
  if (adapter === cargoTestAdapter) {
    return [
      `running ${cases.length} tests`,
      ...cases.map(({ name, ran }) => `test tests::${name} ... ${ran ? "ok" : "ignored"}`),
      `test result: ok. ${executed} passed; 0 failed; ${skipped} ignored; 0 measured; 0 filtered out; finished in 0.00s`,
    ].join("\n");
  }
  if (adapter === dotnetTestAdapter) {
    const results = cases.map(({ name, ran }) =>
      `<UnitTestResult testName="${name}" outcome="${ran ? "Passed" : "NotExecuted"}"/>`);
    return `<TestRun><Results>${results.join("")}</Results></TestRun>`;
  }
  if (adapter === pytestAdapter || runner === "pytest") {
    const results = cases.map(({ name, ran }) =>
      `<testcase classname="test_audit" name="${name}">${ran ? "" : '<skipped message="fixture skip"/>'}</testcase>`);
    return `<testsuites><testsuite name="pytest" tests="${cases.length}" failures="0" errors="0" skipped="${skipped}">${results.join("")}</testsuite></testsuites>`;
  }
  if (runner === "playwright-test") {
    return JSON.stringify({
      config: { rootDir: path.dirname(testFile) },
      stats: { expected: executed, skipped, unexpected: 0, flaky: 0 },
      errors: [],
      suites: [{
        file: path.basename(testFile),
        specs: cases.map(({ name, ran }) => ({
          title: name,
          tests: [{
            status: ran ? "expected" : "skipped",
            expectedStatus: ran ? "passed" : "skipped",
            results: [{ status: ran ? "passed" : "skipped", retry: 0 }],
          }],
        })),
      }],
    });
  }
  return JSON.stringify({
    success: true,
    numTotalTests: cases.length, numPassedTests: executed, numFailedTests: 0,
    numPendingTests: skipped, numTodoTests: 0,
    testResults: [{
      name: testFile, status: "passed",
      assertionResults: cases.map(({ name, ran }) => ({
        title: name, fullName: name, ancestorTitles: [], status: ran ? "passed" : "pending",
      })),
    }],
  });
}

async function planAndRun(t, stack, rules, { executed = 1, skipped = 99, capability = stack.e2eRunner ? "e2e" : "unit" } = {}) {
  const { adapter, override, report, e2eRunner } = stack;
  const tool = adapter.manifest.id;
  const root = fs.mkdtempSync(path.join(scratch, "audit-d7-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "workspace");
  const componentPath = path.join(workspacePath, component);
  const runDir = path.join(root, "run");
  const outputsDir = path.join(runDir, "outputs");
  const logsDir = path.join(runDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  write(path.join(componentPath, "package.json"), JSON.stringify({ name: "audit", devDependencies: { jest: "30.0.0" } }));
  write(path.join(componentPath, "go.mod"), "module example.org/audit\n\ngo 1.23\n");
  write(path.join(componentPath, "Cargo.toml"), '[package]\nname = "audit"\nversion = "0.1.0"\n');
  write(path.join(componentPath, "Audit.Tests.csproj"),
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1"/></ItemGroup></Project>');
  const relativeTestFile = capability === "integration" ? "tests/integration/test_audit.py"
    : report === "junit.xml" ? "test_audit.py" : "audit.test.js";
  const testFile = path.join(componentPath, relativeTestFile);
  write(testFile, "");

  // Use the image override convention to resolve each tool without a version probe or local installation.
  const stub = path.join(root, "stand-in", "runner.mjs");
  write(stub, 'throw new Error("The test must intercept the planned invocation");');
  const version = adapter === jestAdapter ? "30.0.0" : "3.0.0";
  write(path.join(path.dirname(stub), "package.json"), JSON.stringify({ name: tool, version }));
  const image = path.join(root, "image.json");
  write(image, JSON.stringify({ tools: { go: "1.23.0", cargo: "1.84.0", dotnet: "8.0.100", pytest: "8.3.0" } }));
  const env = { JGATES_IMAGE_JSON: image, [override]: stub };
  const instance = { component, capabilities: [capability] };
  if (e2eRunner) Object.assign(instance, { e2eRunner, target: "http://example.invalid/" });
  const planned = adapter.plan({
    dir: workspacePath, env, tool, capability, componentRoot: component, timeoutSeconds: 10,
    config: { tools: { [tool]: instance }, ...(rules === undefined ? {} : { policy: { rules } }) },
  });
  assert.equal(planned.availability.status, "available", planned.availability.reason);
  const item = {
    id: `${tool}#${capability}`, tool, adapter: tool, capabilities: [capability],
    availability: planned.availability, label: planned.label, requirement: "required",
    reason: { message: "Required by the execution limits audit" },
    limits: { timeoutSeconds: 10 }, versions: { toolVersion: planned.toolVersion },
  };
  const plan = {
    invocations: [{ id: tool, adapter: tool, command: planned.command, contract: planned.contract }],
    groups: { willRun: [item] },
  };
  const body = nativeReport(adapter, e2eRunner, testFile, executed, skipped);
  const now = new Date().toISOString();
  let launches = 0;
  const launcher = {
    handles: () => true,
    async run(spec) {
      launches += 1;
      assert.equal(spec.executable, process.execPath);
      assert.equal(spec.args[0], stub);
      if (report) write(path.join(outputsDir, tool, tool, report), body);
      const stdout = report ? "" : body;
      return {
        exitCode: 0, signal: null, cancelled: false, stderr: "", stdout, durationMs: 1,
        timedOut: false, truncated: false, spawnError: null, pid: null,
        startedAt: now, finishedAt: now,
        stdoutBytes: Buffer.byteLength(stdout), stderrBytes: 0, logTruncated: false,
      };
    },
  };
  const output = await runInScope({ launcher }, () =>
    adapter.run({ workspacePath, runDir, outputsDir, logsDir, env }, plan, tool));
  assert.equal(launches, 1);
  assert.equal(output.stages.length, 1);
  const [stage] = output.stages;
  assert.equal(stage.id, item.id);
  return { planned, output, stage, decision: computeDecision({ ...output, resolved: true }) };
}

function assertDecision({ decision }, expected, exitCode, blockingViolations) {
  assert.equal(decision.decision, expected);
  assert.equal(decision.exitCode, exitCode);
  assert.equal(decision.complete, expected !== "incomplete");
  assert.equal(decision.blockingViolations, blockingViolations);
}

function assertBreaches(run, adapter, capability, expected, limits = thresholds) {
  const { output, stage } = run;
  assert.equal(stage.state, "completed");
  assert.equal(stage.nativeStatus, "exit 0");
  assert.equal(stage.blockingViolations, expected.length);
  assert.equal(output.findings.length, expected.length);
  for (const { setting, code, actual } of expected) {
    const id = `${adapter.manifest.id}.${code}`;
    const finding = output.findings.find((entry) => entry.ruleId === id);
    assert.ok(finding, `Missing ${id}`);
    assert.equal(finding.stageId, stage.id);
    assert.equal(finding.blocking, true);
    assert.equal(finding.waived, false);
    assert.match(finding.message, actual);
    assert.match(finding.message, new RegExp(`\\b${String(limits[setting]).replace(".", "\\.")}\\b`));
    assert.ok(finding.message.includes(sourceOf(ruleKey(capability, setting))), finding.message);
  }
  assertDecision(run, "failed", 1, expected.length);
}

function rulesFor(capability, limits = thresholds) {
  return Object.fromEntries(Object.entries(limits).map(([limit, threshold]) => [ruleKey(capability, limit), { threshold }]));
}

for (const stack of stackCases) {
  const { adapter, e2eRunner } = stack;
  const label = e2eRunner ? `playwright (${e2eRunner})` : adapter.manifest.id;
  const capability = e2eRunner ? "e2e" : "unit";
  test(`B-22.2: ${label} blocks all three breached execution limits and reports 1 executed, 99 skipped and 99%`, async (t) => {
    const run = await planAndRun(t, stack, rulesFor(capability));
    assertBreaches(run, adapter, capability, breachCases);
  });

  test(`B-22.2: ${label} accepts the same 1 executed and 99 skipped without limits`, async (t) => {
    const run = await planAndRun(t, stack);
    const metric = (name) => run.output.metrics.find((item) => item.id === name)?.value;
    const prefix = e2eRunner ? "tests.e2e" : "tests";
    assert.equal(metric(`${prefix}.skipped`), 99);
    if (adapter === pytestAdapter) assert.equal(metric("tests.total"), 100);
    else assert.equal(metric(`${prefix}.executed`), 1);
    assert.deepEqual(run.output.findings, []);
    assertDecision(run, "passed", 0, 0);
  });

  test(`B-22.2: ${label} is incomplete when all collected tests are skipped`, async (t) => {
    const run = await planAndRun(t, stack, undefined, { executed: 0, skipped: 2 });
    assertDecision(run, "incomplete", 2, 0);
    assert.equal(run.stage.state, "completed");
    assert.equal(run.stage.interpreted, false);
    assert.match(run.stage.reason, /\b(?:no|zero|0) tests?\b|\bnothing\b.*\b(?:ran|executed)\b/i);
    assert.deepEqual(run.output.findings, []);
  });
}

for (const breach of breachCases) {
  test(`B-22.2: the unit ${breach.setting} rule blocks independently`, async (t) => {
    const run = await planAndRun(t, pytest, rulesFor("unit", { [breach.setting]: thresholds[breach.setting] }));
    assertBreaches(run, pytestAdapter, "unit", [breach]);
  });
}

test("B-22.2: the plan names the component override and the two capability-wide fallback sources", async (t) => {
  const override = ruleKey("unit", `executed.minimum.${component}`);
  const skipped = ruleKey("unit", "skipped.maximum");
  const percent = ruleKey("unit", "skipped.maximumPercent");
  const run = await planAndRun(t, pytest, {
    ...rulesFor("unit", { "executed.minimum": 50, "skipped.maximum": 99, "skipped.maximumPercent": 99 }),
    [override]: { threshold: 1 },
  });
  const { planned } = run;
  assert.deepEqual(planned.contract.executionLimits, {
    minExecuted: { value: 1, source: sourceOf(override) },
    maxSkipped: { value: 99, source: sourceOf(skipped) },
    maxSkippedPercent: { value: 99, source: sourceOf(percent) },
  });
  const lines = planned.conditions.filter((line) => line.includes(sourceOf(override)));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(sourceOf(percent)), lines[0]);
  assert.ok(lines[0].replaceAll(sourceOf(percent), "").includes(sourceOf(skipped)), lines[0]);
  assert.match(lines[0], /\b1\b/);
  assert.match(lines[0], /\b99(?:\.0+)?\s*%/);
  assertDecision(run, "passed", 0, 0);
});

test("B-22.2: disabled limits leave the execution contract empty and the report passes", async (t) => {
  const rules = rulesFor("unit");
  for (const rule of Object.values(rules)) rule.enabled = false;
  const run = await planAndRun(t, pytest, rules);
  assert.deepEqual(run.planned.contract.executionLimits, { minExecuted: null, maxSkipped: null, maxSkippedPercent: null });
  assert.ok(run.planned.conditions.every((line) => !Object.keys(rules).some((key) => line.includes(sourceOf(key)))));
  assert.deepEqual(run.output.findings, []);
  assertDecision(run, "passed", 0, 0);
});

for (const [stack, capability] of [[cargo, "tests"], [pytest, "integration"]]) {
  test(`B-22.2: ${stack.adapter.manifest.id} reads the ${capability} policy namespace`, async (t) => {
    const setting = "executed.minimum";
    const run = await planAndRun(t, stack, {
      ...rulesFor("unit", { [setting]: 0 }),
      ...rulesFor(capability, { [setting]: 50 }),
    }, { capability });
    assertBreaches(run, stack.adapter, capability, [breachCases[0]]);
  });
}

test("B-22.2: a ratio above the maximum blocks even when it displays as the maximum", async (t) => {
  const setting = "skipped.maximumPercent";
  const limits = { [setting]: 11.11 };
  const run = await planAndRun(t, pytest, rulesFor("unit", limits), { executed: 8, skipped: 1 });
  assertBreaches(run, pytestAdapter, "unit", [{ ...breachCases[2], actual: /\b11\.11\s*%/ }], limits);
});

for (const kind of ["policy", "template"]) {
  function validateRules(rules) {
    const value = kind === "policy"
      ? { schemaVersion: 1, rules }
      : { schemaVersion: 1, id: "audit-d7", config: { policy: { rules } } };
    return validateDocument(kind, value, `${kind}.yml`);
  }

  for (const [key, threshold, code] of [
    ["tests.unit.executed.minimum", -1, "LIMIT"],
    ["tests.tests.skipped.maximum.app", -1, "LIMIT"],
    ["tests.integration.executed.minimum.app", 1.5, "TYPE"],
    ["tests.e2e.skipped.maximumPercent", 101, "LIMIT"],
    ["tests.e2e.skipped.maximumPercent.app", -0.5, "LIMIT"],
  ]) {
    test(`B-22.2: the ${kind} schema rejects ${threshold} for ${key}`, () => {
      const problems = validateRules({ [key]: { threshold } });
      const prefix = kind === "policy" ? "rules" : "config.policy.rules";
      assert.deepEqual(problems.map((problem) => [problem.code, problem.path]), [[code, `${prefix}.${key}.threshold`]]);
    });
  }

  test(`B-22.2: the ${kind} schema accepts count and percent boundaries and a fractional percent`, () => {
    assert.deepEqual(validateRules({
      "tests.unit.executed.minimum": { threshold: 0, enabled: true, locked: true, severity: "blocking" },
      "tests.tests.skipped.maximum.app": { threshold: 99 },
      "tests.integration.skipped.maximumPercent": { threshold: 0.5 },
      "tests.e2e.skipped.maximumPercent.app": { threshold: 100, enabled: false },
      "coverage.minimum": { threshold: 80 },
    }), []);
  });
}

for (const stack of stackCases) {
  const { adapter, e2eRunner } = stack;
  const label = e2eRunner ? `playwright (${e2eRunner})` : adapter.manifest.id;
  const capability = e2eRunner ? "e2e" : "unit";
  test(`R1: ${label} with nothing executed below the executed minimum fails after the executor's fail-closed pass`, async (t) => {
    const run = await planAndRun(t, stack, rulesFor(capability, { "executed.minimum": 5 }), { executed: 0, skipped: 2 });
    assert.equal(run.stage.interpreted, false);
    assert.equal(run.stage.blockingViolations, 1);
    const closed = failClosed(run.output);
    const [stage] = closed.stages;
    assert.equal(stage.state, "completed", stage.reason);
    assert.equal(stage.blockingViolations, 1);
    // The breach is a known violation, so the run fails; nothing executed, so the evidence stays incomplete.
    const decision = computeDecision({ ...closed, resolved: true });
    assert.equal(decision.decision, "failed");
    assert.equal(decision.exitCode, 1);
    assert.equal(decision.complete, false);
    assert.equal(decision.blockingViolations, 1);
  });

  test(`R1: ${label} with nothing executed and no limit stays incomplete after the executor's fail-closed pass`, async (t) => {
    const run = await planAndRun(t, stack, undefined, { executed: 0, skipped: 2 });
    const closed = failClosed(run.output);
    const [stage] = closed.stages;
    // The planned absence of a .NET suite is the one case the executor leaves completed without blockers.
    if (adapter !== dotnetTestAdapter) assert.equal(stage.state, "error");
    assert.equal(stage.blockingViolations ?? 0, 0);
    assertDecision({ decision: computeDecision({ ...closed, resolved: true }) }, "incomplete", 2, 0);
  });
}
