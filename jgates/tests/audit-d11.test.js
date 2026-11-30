import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { formatCheckAdapter, parseDotnet } from "../dist/adapters/format-check/index.js";
import { computeDecision } from "../dist/core/contract/index.js";
import { setLocale } from "../dist/i18n/index.js";

setLocale("en");

const ADAPTER = "format-check";
const TOOL = "dotnet-format";
const STAGE = TOOL + "#" + ADAPTER;
const SOLUTION = "Example.slnx";
const SHALLOW_MEMBER = "src/Lib.csproj";
const DEEP_MEMBER = "src/deep/module/Lib.csproj";
const WHITESPACE = ["format", "whitespace", ".", "--folder", "--verify-no-changes"];
const fullCommand = (solution) => ["format", solution, "--no-restore", "--verify-no-changes"];

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture(t, {
  member = SHALLOW_MEMBER, restored = true, unrelated = false, secondMember,
  solution = SOLUTION, full = { exit: 0 }, whitespace = { exit: 0 },
} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d11-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspace = path.join(root, "workspace");
  const runDir = path.join(root, "run");
  fs.mkdirSync(path.join(runDir, "logs"), { recursive: true });
  fs.mkdirSync(path.join(runDir, "outputs"), { recursive: true });
  const members = secondMember ? [member, secondMember] : [member];
  if (solution.endsWith(".slnx")) {
    write(workspace, solution, "<Solution>\n" + members.map((file) => '  <Project Path="' + file + '" />').join("\n") + "\n</Solution>\n");
  } else {
    const projects = members.map((file, index) => {
      const name = path.basename(file, path.extname(file));
      const relative = file.replaceAll("/", "\\");
      return 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "' + name + '", "' + relative
        + '", "{00000000-0000-0000-0000-00000000000' + (index + 1) + '}"\nEndProject';
    });
    write(workspace, solution, "Microsoft Visual Studio Solution File, Format Version 12.00\n"
      + projects.join("\n") + "\nGlobal\nEndGlobal\n");
  }
  for (const file of members) {
    write(workspace, file, '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>\n');
  }
  const widget = path.posix.join(path.posix.dirname(member), "Widget.cs");
  write(workspace, widget, "internal class Widget\n{\n    private int value = 42;\n}\n");
  if (restored) write(workspace, path.posix.join(path.posix.dirname(member), "obj/project.assets.json"), "{}");
  if (unrelated) write(workspace, "obj/project.assets.json", "{}");

  // Replay native output for the command the adapter actually launches, including the clean whitespace fallback.
  const fake = "dotnet.cjs";
  write(root, fake, [
    'const assert = require("node:assert/strict");',
    "const args = process.argv.slice(2);",
    'if (args.length === 1 && args[0] === "--version") {',
    '  console.log("10.0.100");',
    "} else {",
    '  const whitespace = args.includes("--folder");',
    "  assert.deepEqual(args, whitespace ? " + JSON.stringify(WHITESPACE) + " : " + JSON.stringify(fullCommand(solution)) + ");",
    "  const result = whitespace ? " + JSON.stringify(whitespace) + " : " + JSON.stringify(full) + ";",
    '  process.stdout.write(result.stdout ?? "");',
    '  process.stderr.write(result.stderr ?? "");',
    "  process.exitCode = result.exit;",
    "}",
  ].join("\n"));
  write(root, "image.json", "{}");
  const env = {
    ...process.env,
    JGATES_IMAGE_JSON: path.join(root, "image.json"),
    JGATES_DOTNET: path.join(root, fake),
  };
  const external = formatCheckAdapter.plan({
    dir: workspace, env, tool: TOOL, capability: ADAPTER, componentRoot: null, timeoutSeconds: 30,
    config: { tools: { [TOOL]: { formatter: "dotnet" } } },
  });
  assert.equal(external.availability.status, "available", external.availability.reason);
  assert.equal(external.command.executable, process.execPath);
  assert.equal(external.command.args[0], env.JGATES_DOTNET);

  return {
    external, widget,
    async run(requirement = "required") {
      const item = {
        id: STAGE, label: external.label, adapter: ADAPTER, tool: TOOL, requirement,
        availability: external.availability, reason: { message: "Audit fixture" },
        limits: { timeoutSeconds: 30 }, versions: { toolVersion: external.toolVersion },
      };
      const plan = {
        invocations: [{ id: TOOL, adapter: ADAPTER, command: external.command, contract: external.contract }],
        groups: { willRun: [item] },
      };
      const output = await formatCheckAdapter.run({
        workspacePath: workspace, runDir, logsDir: path.join(runDir, "logs"),
        outputsDir: path.join(runDir, "outputs"), env,
      }, plan, TOOL);
      assert.equal(output.stages.length, 1);
      const decision = computeDecision({ resolved: true, requirements: output.requirements, stages: output.stages });
      return { ...output, stage: output.stages[0], decision };
    },
  };
}

function diagnostic(member, severity = "warning", rule = "IDE0044", line = 3, column = 17) {
  const widget = path.posix.join(path.posix.dirname(member), "Widget.cs");
  return widget + "(" + line + "," + column + "): " + severity + " " + rule
    + ": Apply the formatting rule. [" + member + "]\n";
}

function assertCommand(external, args) {
  assert.deepEqual(external.command.args.slice(1), args);
}

function assertCoverage(external, coverage, unrestored) {
  assert.equal(external.contract.formatter, "dotnet");
  assert.equal(external.contract.coverage, coverage);
  assert.deepEqual(external.contract.unrestored, unrestored);
  const condition = external.conditions.find((text) => text.toLowerCase().includes(coverage));
  assert.ok(condition, external.conditions.join("\n"));
  for (const member of unrestored) assert.ok(condition.includes(member), condition);
}

function assertWhitespaceReason(stage, member) {
  assert.match(stage.reason, /whitespace/i);
  assert.match(stage.reason, /style/i);
  assert.match(stage.reason, /analy[sz]/i);
  assert.ok(stage.reason.includes(member), stage.reason);
}

function assertBlock(result, widget, rules, { complete = true } = {}) {
  assert.equal(result.stage.state, "completed", result.stage.reason);
  assert.equal(result.stage.interpreted !== false, complete);
  assert.equal(result.stage.nativeStatus, "exit 2");
  assert.equal(result.stage.blockingViolations, 1);
  assert.equal(result.stage.findings, 1);
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.deepEqual(finding.location, { path: widget, line: 3, column: 17 });
  assert.equal(finding.blocking, true);
  assert.equal(finding.ruleId, "format-check.unformatted");
  for (const rule of rules) assert.ok(finding.message.includes(rule), finding.message);
  assert.equal(result.decision.decision, "failed");
  assert.equal(result.decision.complete, complete);
  assert.equal(result.decision.exitCode, 1);
  assert.equal(result.decision.blockingViolations, 1);
}

for (const [depth, member] of [["shallow", SHALLOW_MEMBER], ["deep", DEEP_MEMBER]]) {
  test("148: a restored " + depth + " solution runs full verification and blocks on IDE0044", async (t) => {
    const { external, run, widget } = fixture(t, { member, full: { exit: 2, stderr: diagnostic(member) } });
    assertCommand(external, fullCommand(SOLUTION));
    assertBlock(await run(), widget, ["IDE0044"]);
    assertCoverage(external, "full", []);
  });
}

for (const [scenario, options, missing] of [
  ["its only member has no assets", { restored: false }, SHALLOW_MEMBER],
  ["only an unrelated shallow assets marker exists", { restored: false, unrelated: true, member: DEEP_MEMBER }, DEEP_MEMBER],
  ["a second solution member has no assets", { solution: "Example.sln", secondMember: "vb/Other.vbproj" }, "vb/Other.vbproj"],
]) {
  test("148: required clean whitespace verification stays incomplete when " + scenario, async (t) => {
    const { external, run } = fixture(t, options);
    assertCommand(external, WHITESPACE);
    const { stage, decision, findings } = await run();
    assert.equal(stage.state, "completed", stage.reason);
    assert.equal(stage.nativeStatus, "exit 0");
    assert.equal(stage.interpreted, false);
    assert.equal(stage.blockingViolations, 0);
    assert.equal(stage.findings, 0);
    assert.deepEqual(findings, []);
    assert.equal(decision.decision, "incomplete");
    assert.equal(decision.complete, false);
    assert.equal(decision.exitCode, 2);
    assert.deepEqual(decision.unsatisfied, [{ requirementId: STAGE, state: "completed" }]);
    assertWhitespaceReason(stage, missing);
    assertCoverage(external, "whitespace", [missing]);
  });
}

test("148: a restored clean solution still passes required verification", async (t) => {
  const { external, run } = fixture(t);
  assertCommand(external, fullCommand(SOLUTION));
  const { stage, decision, findings } = await run();
  assert.equal(stage.state, "completed", stage.reason);
  assert.notEqual(stage.interpreted, false);
  assert.equal(stage.nativeStatus, "exit 0");
  assert.equal(stage.blockingViolations, 0);
  assert.deepEqual(findings, []);
  assert.equal(decision.decision, "passed");
  assert.equal(decision.complete, true);
  assert.equal(decision.exitCode, 0);
});

test("148: a required whitespace-only check still blocks when it finds a formatting change", async (t) => {
  const { external, run, widget } = fixture(t, {
    restored: false,
    whitespace: { exit: 2, stdout: diagnostic(SHALLOW_MEMBER, "error", "WHITESPACE") },
  });
  assertCommand(external, WHITESPACE);
  const result = await run();
  assertBlock(result, widget, ["WHITESPACE"], { complete: false });
  assertWhitespaceReason(result.stage, SHALLOW_MEMBER);
});

test("148: optional clean whitespace verification passes with a coverage explanation", async (t) => {
  const { external, run } = fixture(t, { restored: false });
  assertCommand(external, WHITESPACE);
  const { stage, decision, requirements, findings } = await run("optional");
  assert.equal(requirements[0].required, false);
  assert.equal(stage.state, "completed", stage.reason);
  assert.notEqual(stage.interpreted, false);
  assert.equal(stage.nativeStatus, "exit 0");
  assert.equal(stage.blockingViolations, 0);
  assert.deepEqual(findings, []);
  assert.equal(decision.decision, "passed");
  assert.equal(decision.exitCode, 0);
  assertWhitespaceReason(stage, SHALLOW_MEMBER);
});

for (const [scenario, output, rules] of [
  ["warning-only", { stderr: diagnostic(SHALLOW_MEMBER) }, ["IDE0044"]],
  ["error-only", { stdout: diagnostic(SHALLOW_MEMBER, "error", "IDE0055") }, ["IDE0055"]],
  ["mixed warning and error", {
    stdout: diagnostic(SHALLOW_MEMBER),
    stderr: diagnostic(SHALLOW_MEMBER, "error", "IDE0055", 7, 8),
  }, ["IDE0044", "IDE0055"]],
]) {
  test("149: " + scenario + " verify output blocks with the first location and native rules", async (t) => {
    const { external, run, widget } = fixture(t, { full: { exit: 2, ...output } });
    assertCommand(external, fullCommand(SOLUTION));
    assertBlock(await run(), widget, rules);
  });
}

test("149: exit 2 with an unrelated error stays an execution error and is incomplete", async (t) => {
  const message = "Could not find a MSBuild project file";
  const { run } = fixture(t, { full: { exit: 2, stderr: message + "\n" } });
  const { stage, findings, decision } = await run();
  assert.equal(stage.state, "error");
  assert.equal(stage.nativeStatus, "exit 2");
  assert.equal(stage.interpreted, false);
  assert.ok(stage.reason.includes(message), stage.reason);
  assert.match(stage.reason, /code 2/);
  assert.deepEqual(findings, []);
  assert.equal(decision.blockingViolations, 0);
  assert.equal(decision.decision, "incomplete");
  assert.equal(decision.complete, false);
  assert.equal(decision.exitCode, 2);
  assert.deepEqual(decision.unsatisfied, [{ requirementId: STAGE, state: "error" }]);
});

test("149: existing parser controls retain the first location, count hunks and reject unexplained exits", () => {
  const parsed = parseDotnet("An issue was encountered verifying workloads.\n"
    + diagnostic(SHALLOW_MEMBER, "error", "WHITESPACE")
    + diagnostic(SHALLOW_MEMBER, "error", "WHITESPACE", 7, 8), 2);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.files.map(({ file, line, column, edits }) => [file, line, column, edits]),
    [["src/Widget.cs", 3, 17, 2]]);
  assert.deepEqual(parseDotnet("", 0), { ok: true, files: [] });
  assert.equal(parseDotnet("Could not find a MSBuild project file\n", 1).ok, false);
  assert.equal(parseDotnet("", 2).ok, false);
});
