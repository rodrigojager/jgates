import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { projectMascots } from "../dist/core/mascots/index.js";
import { routes as templateRoutes } from "../dist/server/routes/templates.js";
import { releaseImageJson } from "./setup/image-json.mjs";

const MAIN = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const PYTHON = fileURLToPath(new URL(
  process.platform === "win32" ? "../../.venv/Scripts/python.exe" : "../../.venv/bin/python",
  import.meta.url,
));
const UNIT = "capability:unit";
const SYNTAX = "syntax-check#unit";
const REPORTER = "reporting-runner#unit";
const TEMPLATE = ".jgates/templates/audit-checks.yml";
const junit = '<testsuite name="unit" tests="1" failures="0" errors="0" skipped="0"><testcase classname="unit" name="adds"/></testsuite>';

function generic(capability, args, evidence = { kind: "exit-code" }) {
  return {
    adapter: "generic-command",
    enabled: true,
    capabilities: [capability],
    command: process.execPath,
    args,
    config: {
      effects: { readsCode: true, writesOutputs: evidence.kind === "junit", mayChangeCode: false, executesProjectCode: true, usesNetwork: false },
      evidence,
    },
  };
}

function project(t, { available = false, reporting = false, reduced = false, smokeFile } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-d15-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "workspace");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  fs.mkdirSync(dir);
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(dir, ".jgates", "templates"), { recursive: true });
  const git = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  assert.equal(git.status, 0, git.error?.message ?? git.stderr);
  const image = path.join(root, "image.json");
  fs.writeFileSync(image, JSON.stringify(releaseImageJson()));
  const env = {
    ...process.env,
    JGATES_IMAGE_JSON: image,
    JGATES_CONTAINER_RUNTIME: "jgates-test-no-engine",
    JGATES_HOME: home,
    JGATES_NO_CACHE: "1",
    JGATES_PYTHON: PYTHON,
    // The Python override must not discover a real Semgrep next to it.
    JGATES_SEMGREP: path.join(bin, "semgrep"),
    PATH: bin,
  };
  const tools = smokeFile
    ? { "syntax-check": generic("lint", ["--check", `{workspace}/${smokeFile}`]) }
    : { "syntax-check": generic("unit", ["--check", "{workspace}/catalog.js"]) };
  if (reduced) tools["other-syntax-check"] = generic("unit", ["--check", "{workspace}/catalog.js"]);
  if (reporting) {
    tools["reporting-runner"] = generic("unit", ["{workspace}/report.cjs", "{outputDir}/unit.xml"], { kind: "junit", file: "unit.xml" });
    fs.writeFileSync(path.join(dir, "report.cjs"), [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const assert = require('node:assert/strict');",
      "assert.equal(require('./catalog.js').add(1, 2), 3);",
      "const report = process.argv[2];",
      "fs.mkdirSync(path.dirname(report), { recursive: true });",
      `fs.writeFileSync(report, ${JSON.stringify(junit)});`,
    ].join("\n"));
  }
  fs.writeFileSync(path.join(dir, "catalog.js"), "exports.add = (a, b) => a + b;\n");
  fs.writeFileSync(path.join(dir, "jgates.yml"), JSON.stringify({
    schemaVersion: 1,
    extends: [".jgates/profiles.yml"],
    selection: { profile: "audit-unit" },
    templates: [{ id: "audit-checks", source: TEMPLATE, activation: "always" }],
  }));
  fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), JSON.stringify({ schemaVersion: 1, tools: {} }));
  fs.writeFileSync(path.join(dir, ".jgates", "profiles.yml"), JSON.stringify({
    schemaVersion: 1,
    profiles: {
      "audit-unit": { checks: { [smokeFile ? "capability:lint" : UNIT]: { enabled: true, ...(available ? { when: "available" } : {}) } } },
    },
  }));
  fs.writeFileSync(path.join(dir, TEMPLATE), JSON.stringify({ schemaVersion: 1, id: "audit-checks", config: { tools } }));
  const cli = (args, { json = true, locale = "en" } = {}) => {
    const child = spawnSync(process.execPath, [
      MAIN, ...args, "--cwd", dir, "--locale", locale, "--no-interactive", ...(json ? ["--json"] : []),
    ], { cwd: dir, env, encoding: "utf8", input: "", timeout: 60_000 });
    assert.ifError(child.error);
    return child;
  };
  return { dir, home, cli };
}

function planned(fixture, ...args) {
  const child = fixture.cli(["plan", ...args]);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  return JSON.parse(child.stdout).plan;
}

function passedRun(fixture, ...args) {
  const child = fixture.cli(["run", "--gates", "quality", ...args]);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.decision, "passed");
  assert.equal(result.complete, true);
  assert.equal(result.exitCode, 0);
  return result;
}

function testsDomain(result) {
  const plan = JSON.parse(fs.readFileSync(path.join(result.runDir, "plan.json"), "utf8"));
  const domain = projectMascots({ plan, result }).domains.find(({ domain }) => domain === "tests");
  assert.ok(domain);
  return { plan, domain };
}

function assertSyntaxCredit(plan, domain) {
  const item = plan.groups.willRun.find(({ id }) => id === SYNTAX);
  assert.ok(item);
  const check = domain.checks.find(({ id }) => id === SYNTAX);
  assert.ok(check);
  assert.equal(check.status, "finished");
  assert.match(item.uncredited, /unit.*without a verifiable evidence contract/i);
  assert.ok(item.limitations.includes(item.uncredited));
  assert.deepEqual(check.credit, {
    state: "uncredited", tool: "syntax-check", evidence: "exit-code", reason: item.uncredited,
  });
}

test("102: a full run requiring Unit refuses a syntax-only check with EVIDENCE_MISSING", (t) => {
  const fixture = project(t);
  const plan = planned(fixture);
  assert.deepEqual(plan.requirements.find(({ selector }) => selector === UNIT).coveredBy, []);
  const uncovered = plan.groups.uncoveredRequirements.find(({ selector }) => selector === UNIT);
  assert.equal(uncovered.reason, "EVIDENCE_MISSING");
  assert.match(uncovered.message, /unit.*evidence contract/i);
  assert.equal(plan.approvable, false);
  const child = fixture.cli(["run", "--gates", "quality"]);
  assert.equal(child.status, 3, child.stdout + child.stderr);
  assert.equal(JSON.parse(child.stdout || child.stderr).code, "PLAN_NOT_APPROVABLE");
});

test("QA-13: isolating a successful syntax check keeps the reduced pass and gives the Tests card no decision", (t) => {
  const result = passedRun(project(t, { available: true, reduced: true }), "--only", "tool:syntax-check");
  assert.equal(result.reduced, true);
  assert.deepEqual(result.unsatisfied, []);
  const stage = result.stages.find(({ id }) => id === SYNTAX);
  assert.equal(stage.state, "completed");
  assert.equal(stage.nativeStatus, "exit 0");
  assert.equal(stage.interpreted, true);
  assert.equal(stage.blockingViolations, 0);
  const { plan, domain } = testsDomain(result);
  assert.deepEqual(plan.groups.uncoveredRequirements, []);
  assert.equal(domain.status, "finished");
  assertSyntaxCredit(plan, domain);
});

test("102: an available-only Unit requirement with only a syntax check is inapplicable and the card gives no decision", (t) => {
  const fixture = project(t, { available: true });
  const plan = planned(fixture);
  assert.deepEqual(plan.requirements.find(({ selector }) => selector === UNIT).coveredBy, []);
  const unavailable = plan.groups.notApplicableRequirements.find(({ selector }) => selector === UNIT);
  assert.equal(unavailable.reasonCode, "EVIDENCE_MISSING");
  assert.match(unavailable.message, /unit.*evidence contract/i);
  assert.deepEqual(plan.groups.uncoveredRequirements, []);
  const result = passedRun(fixture);
  assert.equal(result.reduced, false);
  const { plan: frozen, domain } = testsDomain(result);
  assert.equal(domain.status, "finished");
  assertSyntaxCredit(frozen, domain);
});

for (const available of [false, true]) {
  test(`102: ${available ? "available-only" : "always-required"} Unit is credited solely to the runner that reports an executed test`, (t) => {
    const result = passedRun(project(t, { available, reporting: true }));
    assert.equal(result.reduced, false);
    const { plan, domain } = testsDomain(result);
    assert.deepEqual(plan.requirements.find(({ selector }) => selector === UNIT).coveredBy, [REPORTER]);
    assert.deepEqual(plan.groups.uncoveredRequirements, []);
    assert.equal(domain.status, "passed");
    const reporter = domain.checks.find(({ id }) => id === REPORTER);
    assert.equal(reporter.status, "passed");
    assert.deepEqual(reporter.credit, { state: "credited", tool: "reporting-runner", evidence: "junit", reason: null });
    assertSyntaxCredit(plan, domain);
  });
}

for (const credited of [false, true]) {
  test(`102: template review explains ${credited ? "reporting runner credit" : "why exit-code evidence cannot credit Unit"}`, (t) => {
    const { dir, home } = project(t);
    const route = templateRoutes.find(({ method, path }) => method === "POST" && path === "/api/config/template-preview");
    const response = route.handler({
      server: { projectDir: dir, home, policyMode: false, workspace: { id: "audit", path: dir, name: "audit" }, log() {} },
      body: {
        id: "unit-review",
        label: "Unit review",
        capability: "unit",
        command: credited ? ["go", "test", "-json", "./..."] : ["node", "--check", "catalog.js"],
        evidence: credited ? { kind: "test-runner", runner: "go-test" } : { kind: "exit-code" },
      },
      params: {},
      query: {},
    });
    assert.equal(response.status, 200);
    const credit = response.json.credit;
    assert.ok(credit, "the preview includes the capability credit assessment");
    assert.equal(credit.capability, "unit");
    assert.equal(credit.credited, credited);
    if (!credited) assert.match(credit.reason, /evidence|evidência/i);
  });
}

for (const { file, state, exit, blocking } of [
  { file: "missing.js", state: "failed", exit: 2, blocking: 1 },
  { file: "catalog.js", state: "ok", exit: 0, blocking: 0 },
]) {
  test(`QA-29: tools test for ${file} reports ${state} and exits ${exit}`, (t) => {
    const fixture = project(t, { smokeFile: file });
    const machine = fixture.cli(["tools", "test", "syntax-check", "--no-build"]);
    assert.equal(machine.status, exit, machine.stdout + machine.stderr);
    const doc = JSON.parse(machine.stdout);
    assert.equal(doc.state, state);
    assert.equal(doc.findingCount, 0);
    assert.deepEqual(doc.sample, []);
    assert.ok(doc.runId, doc.reason ?? JSON.stringify(doc.blockers));
    const run = JSON.parse(fs.readFileSync(path.join(doc.runDir, "result.json"), "utf8"));
    const stage = run.stages.find(({ id }) => id === "syntax-check#lint");
    assert.equal(stage.interpreted, true);
    assert.equal(stage.nativeStatus, `exit ${blocking}`);
    assert.equal(stage.blockingViolations, blocking);
  });

  test(`QA-29: tools test for ${file} prints the ${state} headline in both languages`, (t) => {
    const fixture = project(t, { smokeFile: file });
    const heading = {
      en: { ok: /report is clean \(no findings\)/i, failed: /fail/i },
      "pt-BR": { ok: /relatório.*limpo \(sem achados\)/i, failed: /falh|reprov/i },
    };
    const args = ["tools", "test", "syntax-check", "--no-build"];
    for (const locale of ["en", "pt-BR"]) {
      const human = fixture.cli(args, { json: false, locale });
      assert.equal(human.status, exit, human.stdout + human.stderr);
      assert.match((human.stdout || human.stderr).trim().split(/\r?\n/)[0], heading[locale][state]);
    }
  });
}
