import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { dotnetTestAdapter, parseCobertura, parseTrx } from "../dist/adapters/dotnet-test/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { setLocale } from "../dist/i18n/index.js";

setLocale("en");

const tool = "dotnet-test";
const timeoutSeconds = 20;
const trx = (results) => `<TestRun><Results>${results}</Results></TestRun>`;

function report(quote) {
  return trx([
    `<UnitTestResult testName=${quote}Calc.Add(&quot;A &amp; B&quot;)${quote} outcome=${quote}Failed${quote}>
      <Output><ErrorInfo><Message>Expected &lt;5&gt;&#xA;Actual 4</Message>
      <StackTrace>at Calc.Add() in /workspace/CalcTests.cs:line 12</StackTrace></ErrorInfo></Output>
    </UnitTestResult>`,
    `<UnitTestResult testName=${quote}Calc.Passes${quote} outcome=${quote}Passed${quote} />`,
    `<UnitTestResult testName=${quote}Calc.Skips${quote} outcome=${quote}NotExecuted${quote} />`,
  ].join("\n"));
}

test("68: both TRX quote styles preserve names, statuses and failure diagnostics", () => {
  const place = (file) => file.replace(/^\/workspace\//, "");
  const expected = {
    ok: true,
    cases: [
      { name: 'Calc.Add("A & B")', status: "failed", message: "Expected <5>", file: "CalcTests.cs", line: 12 },
      { name: "Calc.Passes", status: "passed", message: "", file: null, line: null },
      { name: "Calc.Skips", status: "skipped", message: "", file: null, line: null },
    ],
  };
  assert.deepEqual(parseTrx([report('"')], place), expected);
  assert.deepEqual(parseTrx([report("'")], place), expected);
});

function makeWorkspace(t, project, reportText) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d5-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = path.join(root, "project");
  const runDir = path.join(root, "run");
  const logsDir = path.join(runDir, "logs");
  const outputsDir = path.join(runDir, "outputs");
  const imageJson = path.join(root, "image.json");
  const runner = path.join(root, "dotnet.mjs");
  const started = path.join(root, "started");
  fs.mkdirSync(workspacePath);
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(imageJson, "{}");
  fs.writeFileSync(path.join(workspacePath, "Calc.csproj"), project);
  fs.writeFileSync(runner, `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    fs.writeFileSync(${JSON.stringify(started)}, JSON.stringify(args));
    if (args[0] !== "test" || args[1] !== "Calc.csproj" || !args.includes("--results-directory")) {
      throw new Error("Unexpected dotnet command");
    }
    const report = ${JSON.stringify(reportText)};
    if (report !== null) {
      const output = args[args.indexOf("--results-directory") + 1];
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, "results.trx"), report);
    }
  `);
  const env = { ...process.env, JGATES_IMAGE_JSON: imageJson, JGATES_DOTNET: runner };
  return { context: { workspacePath, runDir, logsDir, outputsDir, env }, started };
}

function planStage(context, capability) {
  const invocation = dotnetTestAdapter.plan({
    dir: context.workspacePath,
    env: context.env,
    tool,
    capability,
    componentRoot: null,
    timeoutSeconds,
  });
  assert.equal(invocation.availability.status, "available", invocation.availability.reason);
  const item = {
    id: `${tool}#${capability}`,
    label: invocation.label,
    tool,
    adapter: tool,
    capabilities: [capability],
    limits: { timeoutSeconds },
    versions: { toolVersion: invocation.toolVersion },
    requirement: "required",
    reason: { message: "Required by the test profile" },
    availability: invocation.availability,
  };
  return { groups: { willRun: [item] }, invocations: [{ ...invocation, adapter: tool, id: tool }] };
}

function decisionOf(output) {
  const { decision, complete, exitCode } = computeDecision({
    resolved: true,
    requirements: output.requirements,
    stages: output.stages,
  });
  return { decision, complete, exitCode };
}

const library = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>';
const xunit = library.replace("</Project>", "<ItemGroup><PackageReference Include='xunit' Version='2.9.3' /></ItemGroup></Project>");

for (const [label, attributes] of [
  ["missing outcome", 'testName="Calc.Bad"'],
  ["unknown outcome", 'testName="Calc.Bad" outcome="Unrecognized"'],
  ["missing test name", 'outcome="Passed"'],
]) {
  test(`68: ${label} in a TRX makes the required unit stage an evidence error`, async (t) => {
    const text = trx(`<UnitTestResult testName="Calc.Good" outcome="Passed" /><UnitTestResult ${attributes} />`);
    const { context } = makeWorkspace(t, xunit, text);
    const output = await dotnetTestAdapter.run(context, planStage(context, "unit"), tool);
    const [stage] = output.stages;
    assert.equal(stage.id, "dotnet-test#unit");
    assert.equal(stage.state, "error", stage.reason);
    assert.equal(stage.interpreted, false);
    assert.equal(stage.nativeStatus, "exit 0");
    assert.match(stage.reason, /TRX result 2: missing or unknown outcome/);
    if (label === "unknown outcome") assert.match(stage.reason, /\bUnrecognized\b/i);
    assert.equal(output.metrics.some((metric) => metric.id === "tests.skipped"), false);
    assert.deepEqual(decisionOf(output), { decision: "incomplete", complete: false, exitCode: 2 });
  });
}

function cobertura({ assembly = "Calc", file = "src/Calc.cs", sources = ["/workspace"], hits }) {
  const lines = hits.map((hit, index) => `<line number="${index + 1}" hits="${hit}" />`).join("");
  const roots = sources.map((source) => `<source>${source}</source>`).join("");
  return `<coverage lines-covered="${hits.filter((hit) => hit > 0).length}" lines-valid="${hits.length}">
    <sources>${roots}</sources>
    <packages><package name="${assembly}"><classes><class name="Calculator" filename="${file}">
      <lines>${lines}</lines>
    </class></classes></package></packages>
  </coverage>`;
}

for (const [label, second, covered, total] of [
  ["complementary hits on the same source file", { file: "./Calc.cs", sources: ["/workspace/src", "/other"], hits: [0, 1] }, 2, 2],
  ["repeated hits on the same line", { hits: [2, 0] }, 1, 2],
  ["disjoint source files (control)", { file: "src/Other.cs", hits: [0, 1] }, 2, 4],
  ["identical file paths in different assemblies (control)", { assembly: "OtherAssembly", hits: [1, 0] }, 2, 4],
]) {
  test(`64: ${label} report ${covered}/${total} executable lines`, () => {
    assert.deepEqual(parseCobertura([cobertura({ hits: [1, 0] }), cobertura(second)]), {
      ok: true,
      covered,
      total,
      basis: "lines",
      format: "cobertura (coverlet)",
    });
  });
}

test("64: positive Cobertura totals without line records cannot be merged", () => {
  const summary = '<coverage lines-covered="1" lines-valid="2"><packages /></coverage>';
  const reading = parseCobertura([cobertura({ hits: [1, 0] }), summary]);
  assert.equal(reading.ok, false);
  assert.match(reading.problem, /no line records to merge/i);
});

test("64: impossible Cobertura root counts invalidate the report even when line records exist", () => {
  const invalid = cobertura({ hits: [1, 0] }).replace('lines-covered="1"', 'lines-covered="3"');
  assert.equal(parseCobertura([invalid]).ok, false);
});

const noSuiteReason = /\bno\b.*\btest (?:project|suite)\b/i;

test("QA-39: a required properties stage on a library without a test project passes as not applicable without launching dotnet", async (t) => {
  const { context, started } = makeWorkspace(t, library, null);
  const plan = planStage(context, "properties");
  const invocation = plan.invocations[0];
  const output = await dotnetTestAdapter.run(context, plan, tool);
  const [stage] = output.stages;
  assert.equal(fs.existsSync(started), false, "dotnet must not start for a library with no test project");
  assert.match(invocation.contract.noTestSuite, noSuiteReason);
  assert.ok(invocation.conditions.includes(invocation.contract.noTestSuite));
  assert.equal(stage.id, "dotnet-test#properties");
  assert.equal(stage.state, "not_applicable");
  assert.equal(stage.reason, invocation.contract.noTestSuite);
  assert.deepEqual(output.requirements.map(({ id, required }) => ({ id, required })), [
    { id: "dotnet-test#properties", required: true },
  ]);
  assert.deepEqual(decisionOf(output), { decision: "passed", complete: true, exitCode: 0 });
});

test("QA-39: integration stays not applicable without launching dotnet when no test project exists (control)", async (t) => {
  const { context, started } = makeWorkspace(t, library, null);
  const output = await dotnetTestAdapter.run(context, planStage(context, "integration"), tool);
  const [stage] = output.stages;
  assert.equal(fs.existsSync(started), false);
  assert.equal(stage.state, "not_applicable");
  assert.match(stage.reason, /no .*?(?:test project|test suite|integration test)/i);
  assert.deepEqual(decisionOf(output), { decision: "passed", complete: true, exitCode: 0 });
});

for (const capability of ["unit", "tests", "coverage"]) {
  test(`QA-39: required ${capability} with no test suite records test_nothing_executed and withholds approval`, async (t) => {
    const { context, started } = makeWorkspace(t, library, null);
    const output = await dotnetTestAdapter.run(context, planStage(context, capability), tool);
    const [stage] = output.stages;
    assert.equal(fs.existsSync(started), false);
    assert.equal(stage.state, "completed");
    assert.equal(stage.interpreted, false);
    assert.match(stage.reason, noSuiteReason);
    assert.deepEqual(decisionOf(output), { decision: "incomplete", complete: false, exitCode: 2 });
  });
}

test("QA-39: a project with xUnit still runs and reports, and ordinary tests do not count as FsCheck properties (control)", async (t) => {
  const { context, started } = makeWorkspace(t, xunit, trx('<UnitTestResult testName="Calc.Add" outcome="Passed" />'));
  const output = await dotnetTestAdapter.run(context, planStage(context, "properties"), tool);
  const [stage] = output.stages;
  assert.equal(JSON.parse(fs.readFileSync(started, "utf8"))[0], "test");
  assert.equal(stage.state, "not_applicable");
  assert.match(stage.reason, /No property test \(FsCheck\) among the tests that ran/);
  assert.deepEqual(Object.fromEntries(output.metrics.map(({ id, value }) => [id, value])), {
    "tests.executed": 1,
    "tests.passed": 1,
    "tests.failed": 0,
    "tests.skipped": 0,
  });
  assert.deepEqual(decisionOf(output), { decision: "passed", complete: true, exitCode: 0 });
});
