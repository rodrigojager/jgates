import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findOnPath } from "../dist/core/bridge/index.js";
import { buildPlan } from "../dist/core/plan/index.js";
import { readPolicyBundle } from "../dist/core/policy/index.js";
import { executeRun } from "../dist/core/run/index.js";

const NOW = new Date("2026-11-28T12:00:00Z");
const POLICY_FILE = ".jgates/policy.yml";
const TOOL = "file-size";
const RULE = "file-size.max-lines";
const RULE_KEY = `rule:${TOOL}/${RULE}`;
const STAGE = `${TOOL}#file-size`;
const CI_RULE = "budget.file-lines";
const CI_STAGE = "quality-bridge.file-size";
const SOURCE = "src/example.js";
const EXCEPTION_REASON = "Temporary exception for the example file";
const CLI = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-g3-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const project = path.join(root, "project");
  const policyDir = path.join(root, "policy");
  const home = path.join(root, "home");
  for (const dir of [project, policyDir]) {
    fs.mkdirSync(path.join(dir, ".jgates"), { recursive: true });
    fs.writeFileSync(path.join(dir, "jgates.yml"), "schemaVersion: 1\nselection:\n  profile: builtin:minimal\n");
  }
  fs.mkdirSync(path.join(project, "src"));
  fs.writeFileSync(path.join(project, SOURCE), "export const value = 1;\n");
  const env = { ...process.env, JGATES_HOME: home, JGATES_LOCALE: "en", JGATES_CONTAINER_RUNTIME: "jgates-test-no-engine" };
  return { project, policyDir, home, env };
}

function policy(dir, body = {}) {
  fs.writeFileSync(path.join(dir, POLICY_FILE), JSON.stringify({ schemaVersion: 1, ...body }));
}

function planOf(fixture) {
  const { project, home, env } = fixture;
  const result = buildPlan(project, { home, env, compare: false, now: NOW });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  return result.plan;
}

function effect(plan, key, field, applied, reason) {
  const entry = plan.policyRules?.effects.find((item) => item.key === key && item.field === field);
  assert.ok(entry, `missing policy effect for ${key}.${field}`);
  assert.equal(entry.applied, applied);
  assert.equal(entry.reason, reason);
  assert.equal(entry.file, POLICY_FILE);
  const code = applied ? "POLICY_RULE_APPLIED" : "POLICY_RULE_NOT_APPLIED";
  const warning = plan.warnings.find((item) => item.code === code && item.message.includes(key));
  assert.ok(warning, `missing ${code} warning for ${key}`);
  assert.ok(warning.message.includes(POLICY_FILE), warning.message);
}

function finding(overrides = {}) {
  return {
    stageId: STAGE,
    tool: TOOL,
    ruleId: RULE,
    category: "file-size",
    severity: "medium",
    normalizedSeverity: "medium",
    message: "The example exceeds its configured limit",
    location: { path: SOURCE, line: 1 },
    blocking: false,
    waived: false,
    ...overrides,
  };
}

function run(fixture, plan, findings, { missing = false } = {}) {
  const { project, home, env } = fixture;
  return executeRun({
    workspacePath: project,
    home,
    env,
    version: "0.0.0-test",
    adapter: TOOL,
    options: {},
    plan,
    now: () => NOW,
    cache: false,
    phases: () => [],
    execute: async () => ({
      stages: missing ? [] : [{ id: STAGE, kind: "step", adapter: TOOL, state: "completed", interpreted: true, blockingViolations: findings.filter((item) => item.blocking).length }],
      requirements: [{ id: STAGE, required: true }],
      disabled: [],
      findings,
      logs: [],
      outputs: [],
    }),
  });
}

function decision(result, expected, blockers, stageId = STAGE) {
  const stage = result.stages.find((item) => item.id === stageId);
  assert.ok(stage, JSON.stringify(result.stages));
  assert.equal(stage.state, "completed");
  assert.equal(stage.blockingViolations, blockers);
  assert.equal(result.blockingViolations, blockers);
  assert.equal(result.decision, expected);
  assert.equal(result.complete, true);
  assert.equal(result.exitCode, expected === "passed" ? 0 : 1);
}

const alreadyBlocking = () => finding({ blocking: true, blockingReason: "blocking-tool" });

for (const [key, overrides] of [
  [RULE_KEY, {}],
  [`tool:${TOOL}`, {}],
  ["category:security", { category: "security" }],
]) {
  test(`B-31d: ${key} severity error raises the matching warning and names the policy rule`, async (t) => {
    const fixture = workspace(t);
    policy(fixture.project, { rules: { [key]: { severity: "error" } } });
    const plan = planOf(fixture);
    const warning = finding(overrides);
    const informational = finding({ ...overrides, ruleId: "informational", severity: "info", normalizedSeverity: "info" });
    const result = await run(fixture, plan, [warning, informational]);
    decision(result, "failed", 1);
    effect(plan, key, "severity", true, "raises");
    const raised = result.findings.find((item) => item.ruleId === RULE);
    assert.equal(raised.blocking, true);
    assert.equal(raised.blockingReason, "policy-severity");
    assert.equal(raised.policyRule, key);
    assert.equal(raised.normalizedSeverity, "medium");
    assert.equal(raised.message, warning.message);
    assert.equal(result.findings.find((item) => item.ruleId === "informational").blocking, false);
  });
}

test("B-31d: control without a severity override keeps the warning and passes", async (t) => {
  const fixture = workspace(t);
  policy(fixture.project);
  const result = await run(fixture, planOf(fixture), [finding()]);
  decision(result, "passed", 0);
  assert.equal(result.findings[0].blocking, false);
  assert.equal(result.findings[0].policyRule, undefined);
});

for (const [severity, expected, blockers] of [["warning", "failed", 1], ["blocking", "passed", 0]]) {
  test(`B-31d: security.block-from ${severity} ${blockers ? "blocks" : "leaves alone"} a medium security finding`, async (t) => {
    const fixture = workspace(t);
    const key = "security.block-from";
    policy(fixture.project, { rules: { [key]: { severity } } });
    const plan = planOf(fixture);
    const result = await run(fixture, plan, [finding({ category: "security" })]);
    decision(result, expected, blockers);
    assert.equal(result.findings[0].blocking, blockers > 0);
    assert.equal(result.findings[0].policyRule, blockers ? key : undefined);
    if (blockers) {
      assert.equal(result.findings[0].blockingReason, "policy-severity");
      effect(plan, key, "severity", true, "raises");
    }
  });
}

test("B-31d: lowering severity is explained and an existing blocker stays blocking", async (t) => {
  const fixture = workspace(t);
  policy(fixture.project, { rules: { [RULE_KEY]: { severity: "info" } } });
  const plan = planOf(fixture);
  const result = await run(fixture, plan, [alreadyBlocking()]);
  decision(result, "failed", 1);
  assert.equal(result.findings[0].blockingReason, "blocking-tool");
  effect(plan, RULE_KEY, "severity", false, "adr-0011");
});

test("B-31d: selector enabled false switches the check off and identifies the policy as its origin", (t) => {
  const fixture = workspace(t);
  const key = `tool:${TOOL}`;
  policy(fixture.project, { rules: { [key]: { enabled: false } } });
  const plan = planOf(fixture);
  const item = plan.groups.notApplicableOrDisabled.find((entry) => entry.id === STAGE);
  assert.ok(item, `${STAGE} must be shown among disabled checks`);
  assert.equal(item.state.enabled, false);
  assert.equal(item.origin.kind, "policy");
  assert.equal(item.origin.file, POLICY_FILE);
  assert.equal(item.reason.code, "DISABLED");
  effect(plan, key, "enabled", true, "selection");
});

test("B-31d: control without an enabled override keeps the check on", (t) => {
  const fixture = workspace(t);
  policy(fixture.project);
  const plan = planOf(fixture);
  const item = plan.groups.willRun.find((entry) => entry.id === STAGE);
  assert.ok(item, `${STAGE} must run with the default selection`);
  assert.equal(item.state.enabled, true);
});

test("B-31d: disabling a bare finding rule is explained and leaves its finding blocking", async (t) => {
  const fixture = workspace(t);
  policy(fixture.project, { rules: { [RULE]: { enabled: false } } });
  const plan = planOf(fixture);
  const result = await run(fixture, plan, [alreadyBlocking()]);
  decision(result, "failed", 1);
  effect(plan, RULE, "enabled", false, "adr-0011");
});

test("B-31d: missing-check.block false is explained and cannot satisfy a missing requirement", async (t) => {
  const fixture = workspace(t);
  const key = "missing-check.block";
  policy(fixture.project, { rules: { [key]: { enabled: false } } });
  const plan = planOf(fixture);
  const result = await run(fixture, plan, [], { missing: true });
  assert.equal(result.decision, "incomplete");
  assert.equal(result.exitCode, 2);
  assert.equal(result.complete, false);
  assert.equal(result.blockingViolations, 0);
  assert.ok(result.requirements.some((item) => item.id === STAGE && item.required));
  assert.ok(!result.stages.some((item) => item.id === STAGE));
  effect(plan, key, "enabled", false, "adr-0026");
});

function exception(rule, expires) {
  return { id: "example-exception", rule, paths: [SOURCE], reason: EXCEPTION_REASON, expires };
}

function runCi(fixture, expires) {
  const { policyDir, project, env } = fixture;
  fs.writeFileSync(path.join(policyDir, "jgates.yml"), "schemaVersion: 1\nextends: [.jgates/profiles.yml]\nselection:\n  profile: audit\n");
  fs.writeFileSync(path.join(policyDir, ".jgates", "profiles.yml"), [
    "schemaVersion: 1",
    "profiles:",
    "  audit:",
    "    extends: builtin:minimal",
    "    checks:",
    "      capability:file-size: { enabled: true }",
    ...["lint", "secrets", "sast", "dependencies", "duplication", "iac", "unit", "coverage", "pii"].map((capability) =>
      `      capability:${capability}: { enabled: false }`),
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(policyDir, ".jgates", "quality-policy.json"), JSON.stringify({ schemaVersion: 1, budgets: { maxFileLines: 20 } }));
  policy(policyDir, expires ? { exceptions: [exception(CI_RULE, expires)] } : {});
  fs.writeFileSync(path.join(project, SOURCE), "// line of source\n".repeat(30));
  const gitPath = findOnPath("git");
  const pythonPath = env.JGATES_PYTHON ?? findOnPath("python") ?? findOnPath("python3");
  assert.ok(gitPath, "git is required by jgates ci");
  assert.ok(pythonPath, "Python is required by the CI budget adapter");
  for (const args of [["init", "-q"], ["add", "--", SOURCE], ["commit", "--no-gpg-sign", "-qm", "Add audit source"]]) {
    const git = spawnSync(gitPath, ["-c", "user.name=Audit Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: project, encoding: "utf8" });
    assert.equal(git.status, 0, git.error?.message ?? git.stderr);
  }
  const read = readPolicyBundle(policyDir);
  assert.equal(read.ok, true, JSON.stringify(read.error));
  const emptyBin = path.join(env.JGATES_HOME, "empty-bin");
  fs.mkdirSync(emptyBin, { recursive: true });
  const cli = spawnSync(process.execPath, [CLI, "ci", "--cwd", project, "--policy", policyDir, "--scope", "full", "--json"], {
    encoding: "utf8",
    env: {
      ...env,
      PATH: emptyBin,
      JGATES_GIT: gitPath,
      JGATES_PYTHON: pythonPath,
      JGATES_POLICY_SHA256: read.bundle.sha256,
      GITHUB_BASE_REF: "",
      GITHUB_HEAD_REF: "",
      GITHUB_SHA: "",
      GITLAB_CI: "",
    },
    timeout: 60_000,
  });
  assert.ifError(cli.error);
  assert.ok(cli.stdout.trim(), cli.stderr);
  const result = JSON.parse(cli.stdout);
  assert.equal(result.policy?.sha256, read.bundle.sha256, cli.stdout + cli.stderr);
  assert.equal(cli.status, result.exitCode, cli.stdout + cli.stderr);
  return result;
}

test("B-31d: the pinned CI policy waives the matching finding and reports the reason", (t) => {
  const result = runCi(workspace(t), "2999-12-31");
  decision(result, "passed", 0, CI_STAGE);
  const waived = result.findings.find((item) => item.ruleId === CI_RULE && item.location?.path === SOURCE);
  assert.ok(waived, JSON.stringify(result.findings));
  assert.equal(waived.waived, true);
  assert.equal(waived.waiverReason, EXCEPTION_REASON);
  assert.equal(waived.waiverSource, "policy");
  assert.equal(result.waivers.count, 1);
  assert.equal(result.waivers.findings, 1);
});

test("B-31d: an expired exception in the pinned CI policy leaves the finding blocking", (t) => {
  const result = runCi(workspace(t), "2000-01-01");
  decision(result, "failed", 1, CI_STAGE);
  const active = result.findings.find((item) => item.ruleId === CI_RULE && item.location?.path === SOURCE);
  assert.ok(active, JSON.stringify(result.findings));
  assert.equal(active.waived, false);
  assert.equal(result.waivers.count, 0);
  assert.deepEqual(result.waivers.expired.map(({ reason, expires }) => ({ reason, expires })), [
    { reason: EXCEPTION_REASON, expires: "2000-01-01" },
  ]);
});

test("B-31d: control without a pinned policy exception leaves the finding blocking in CI", (t) => {
  const result = runCi(workspace(t));
  decision(result, "failed", 1, CI_STAGE);
  const active = result.findings.find((item) => item.ruleId === CI_RULE && item.location?.path === SOURCE);
  assert.ok(active, JSON.stringify(result.findings));
  assert.equal(active.waived, false);
  assert.equal(result.waivers.count, 0);
  assert.deepEqual(result.waivers.expired, []);
});

test("B-31d: a local exception is explained and leaves the finding blocking", async (t) => {
  const fixture = workspace(t);
  policy(fixture.project, { exceptions: [exception(RULE, "2999-12-31")] });
  const plan = planOf(fixture);
  const result = await run(fixture, plan, [alreadyBlocking()]);
  decision(result, "failed", 1);
  assert.equal(result.findings[0].waived, false);
  assert.equal(result.waivers.count, 0);
  effect(plan, "exceptions", "exceptions", false, "local-run");
});
