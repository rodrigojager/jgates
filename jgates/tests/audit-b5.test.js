import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

const main = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const fixture = new URL("./fixtures/audit-b5/fake-lint.cjs", import.meta.url);
const resultSchema = new URL("../schemas/result/result.schema.json", import.meta.url);
const validateResult = new Ajv2020({ strict: true, allErrors: true }).compile(JSON.parse(fs.readFileSync(resultSchema, "utf8")));
const stageId = "lint#lint";
const bothNewErrors = "breaks_caller = True\nlocal_error = True\n";

function project(t, { target = bothNewErrors, baseUnavailable = false, root = false } = {}) {
  const planScratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));
  const scratch = fs.existsSync(planScratch) ? planScratch : os.tmpdir();
  const temp = fs.mkdtempSync(path.join(scratch, "jgates-audit-b5-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dir = path.join(temp, "repo");
  const fake = path.join(temp, "fake-lint.cjs");
  const image = path.join(temp, "image.json");
  const log = path.join(temp, "invocations.log");
  fs.mkdirSync(dir);
  fs.copyFileSync(fixture, fake);
  fs.writeFileSync(image, "{}\n"); // Exercise the native-in-image path with a fake tool and no engine.
  fs.writeFileSync(log, "");
  const env = {
    ...process.env,
    JGATES_HOME: path.join(temp, "home"),
    JGATES_IMAGE_JSON: image,
    JGATES_RUFF: fake,
    JGATES_PYTHON: path.join(temp, "no-python"),
  };
  delete env.JGATES_NO_CACHE;

  const invoke = (command, args) => {
    const run = spawnSync(command, args, { cwd: dir, env, encoding: "utf8", timeout: 120_000 });
    assert.ifError(run.error);
    assert.equal(run.signal, null);
    return run;
  };
  const git = (...args) => {
    const run = invoke("git", [
      "-c", "user.name=JGates Audit", "-c", "user.email=audit@example.invalid",
      "-c", "commit.gpgSign=false", "-c", `core.hooksPath=${path.join(temp, "no-hooks")}`, ...args,
    ]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.stdout.trim();
  };
  const cli = (command, ...args) => invoke(process.execPath, [main, command, "--cwd", dir, "--locale", "en", ...args]);
  const write = (file, contents) => fs.writeFileSync(path.join(dir, file), contents);
  const commit = (message) => {
    git("add", "-f", "--", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };

  git("init", "-q");
  write("pyproject.toml", '[project]\nname = "b5-fixture"\nversion = "0.1.0"\n');
  write("old.py", "old_error = True\n");
  write("b.py", "calls_a = True\n");
  write("a.py", root ? target : `base_source = True\n${baseUnavailable ? "base_unavailable = True\n" : ""}`);
  const init = cli("init", "--profile", "minimal", "--no-interactive", "--json");
  assert.equal(init.status, 0, init.stdout + init.stderr);
  write("lint.toml", "# fixture lint configuration\n");
  write(".jgates/tools.yml", "schemaVersion: 1\ntools:\n  lint:\n    adapter: ruff\n    capabilities: [lint]\n    config: lint.toml\n");
  const base = commit("Base");
  if (!root) write("a.py", target);
  const head = root ? base : commit("Change a.py");
  if (!root) assert.equal(git("diff", "--name-only", base, head), "a.py");

  function run(...flags) {
    const output = cli("run", "--only", "tool:lint", "--no-interactive", "--json", ...flags);
    let result;
    assert.doesNotThrow(() => { result = JSON.parse(output.stdout); }, output.stdout + output.stderr);
    assert.ok(validateResult(result), JSON.stringify(validateResult.errors));
    assert.equal(output.status, result.exitCode, output.stdout + output.stderr);
    return result;
  }

  return {
    base,
    head,
    full: () => run("--scope", "full"),
    changed: () => run("--scope", "changed", "--head", head, ...(root ? [] : ["--base", base])),
    plan: () => {
      const run = cli("plan", "--only", "tool:lint", "--json", "--scope", "changed", "--base", base, "--head", head);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      return JSON.parse(run.stdout).plan;
    },
    invocations: () => fs.readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean),
  };
}

function assertVerdict(result, decision, exitCode, blockingViolations) {
  assert.equal(result.decision, decision);
  assert.equal(result.exitCode, exitCode);
  assert.equal(result.blockingViolations, blockingViolations);
  assert.equal(result.complete, decision !== "incomplete");
}

function assertFinding(result, ruleId, file, baseState, blocking) {
  const finding = result.findings.find((entry) => entry.ruleId === ruleId);
  assert.ok(finding, `Expected ${ruleId} in the saved findings`);
  assert.equal(finding.location.path, file);
  assert.equal(finding.blocking, blocking);
  assert.equal(finding.baseState, baseState);
  return finding;
}

test("QA-34: E1 pre-existing does not block", async (t) => {
  const p = project(t, { target: "# A change with no new errors\n" });
  const result = p.changed();
  assertVerdict(result, "passed", 0, 0);
  assert.equal(result.findings.length, 1);
  assertFinding(result, "E1", "old.py", "pre-existing", false);
  assert.equal(result.againstBase.preExisting, 1);
  assert.equal(result.againstBase.newFindings, 0);
  assert.match(result.summary, /\b1 pre-existing\b|\bpre-existing\D{0,5}1\b/i);
  const { findingLines } = await import("../dist/core/results/render.js");
  const { translator } = await import("../dist/i18n/index.js");
  assert.match(findingLines(result, translator("run", "en")).find((line) => line.includes("old.py:1")) ?? "", /pre-existing/i);
  assert.deepEqual(p.invocations().sort(), ["base", "target"]);
});

test("QA-34: E2 in an untouched file blocks", (t) => {
  const p = project(t, { target: "breaks_caller = True\n" });
  const result = p.changed();
  assertVerdict(result, "failed", 1, 1);
  assertFinding(result, "E2", "b.py", "new", true);
  assertFinding(result, "E1", "old.py", "pre-existing", false);
  assert.equal(result.againstBase.preExisting, 1);
  assert.equal(result.againstBase.newFindings, 1);
  assert.match(result.summary, /\b1 blocking violation\b/i);
});

test("QA-34: E3 in the changed file blocks alongside E2", (t) => {
  const result = project(t).changed();
  assertVerdict(result, "failed", 1, 2);
  assert.equal(result.findings.length, 3);
  assertFinding(result, "E1", "old.py", "pre-existing", false);
  assertFinding(result, "E2", "b.py", "new", true);
  assertFinding(result, "E3", "a.py", "new", true);
  assert.equal(result.stages.find(({ id }) => id === stageId).blockingViolations, 2);
  assert.equal(result.againstBase.preExisting, 1);
  assert.equal(result.againstBase.newFindings, 2);
  assert.match(result.summary, /\b2 blocking violations\b/i);
});

test("QA-34: a widened changed-scope plan names the base comparison", (t) => {
  const p = project(t);
  const plan = p.plan();
  assert.equal(plan.scope.requested, "changed");
  assert.equal(plan.scope.effective, "full");
  assert.deepEqual(plan.scope.againstBase, { base: p.base, baseKind: "commit", items: [stageId] });
  const lint = plan.groups.willRun.find(({ id }) => id === stageId);
  assert.equal(lint.scope.effective, "full");
  assert.equal(lint.scope.against, "base");
  assert.match(plan.scope.note, /\b(?:compar\w*|against)\b.*\bbase\b/i);
});

test("QA-34: second run reuses the base", (t) => {
  const p = project(t);
  const first = p.changed();
  const firstInvocations = p.invocations();
  const second = p.changed();
  assert.deepEqual(firstInvocations.sort(), ["base", "target"]);
  assert.equal(first.againstBase.reusedFrom, null);
  assert.notEqual(second.runId, first.runId);
  assert.ok(second.againstBase.reusedFrom?.runId);
  assert.ok(Number.isFinite(Date.parse(second.againstBase.reusedFrom.at)));
  assert.equal(p.invocations().filter((source) => source === "base").length, 1);
  assertVerdict(second, "failed", 1, 2);
  assert.equal(second.againstBase.preExisting, 1);
  assert.equal(second.againstBase.newFindings, 2);
});

test("QA-34: base cannot be analysed", (t) => {
  const p = project(t, { baseUnavailable: true });
  const result = p.changed();
  assertVerdict(result, "incomplete", 2, 0);
  const stage = result.stages.find(({ id }) => id === stageId);
  const comparison = result.againstBase.tools.find((tool) => tool.stageId === stageId);
  assert.equal(stage.state, "blocked");
  assert.equal(comparison.state, "unavailable");
  assert.match(comparison.reason, /exit(?:ed)?.*\b2\b|cannot interpret the base source/i);
  assert.match(stage.reason, /\bbase\b|cannot interpret/i);
  assert.match(result.summary, /incomplete/i);
  assert.deepEqual(result.findings.map(({ baseState }) => baseState), ["unknown", "unknown", "unknown"]);
  assert.deepEqual(p.invocations().sort(), ["base", "target"]);
});

test("QA-34: root commit compares against an empty tree", (t) => {
  const p = project(t, { root: true });
  const result = p.changed();
  assertVerdict(result, "failed", 1, 3);
  assert.equal(result.againstBase.base.kind, "empty-tree");
  assert.equal(result.againstBase.newFindings, 3);
  assert.equal(result.againstBase.preExisting, 0);
  assertFinding(result, "E1", "old.py", "new", true);
  assertFinding(result, "E2", "b.py", "new", true);
  assertFinding(result, "E3", "a.py", "new", true);
  assert.deepEqual(p.invocations().sort(), ["empty-tree", "target"]);
});

test("QA-34: full scope still blocks on existing errors", (t) => {
  const p = project(t, { target: "# A change with no new errors\n" });
  const result = p.full();
  assertVerdict(result, "failed", 1, 1);
  assert.equal(result.findings.length, 1);
  assertFinding(result, "E1", "old.py", undefined, true);
  assert.equal(result.againstBase ?? null, null);
  assert.match(result.summary, /\b1 blocking violation\b/i);
  assert.deepEqual(p.invocations(), ["target"]);
});

const completedLint = (blockingViolations) => ({ id: stageId, state: "completed", interpreted: true, blockingViolations });
const revision = { kind: "commit", commit: "1".repeat(40) };
const evaluation = (tool, findings = []) => ({
  base: revision,
  tree: "2".repeat(40),
  reusedFrom: null,
  runDir: null,
  tools: [{ stageId, ...tool }],
  findings,
});

test("QA-34: classification matches fingerprints and only subtracts the matched blocker", async () => {
  const { classifyAgainstBase } = await import("../dist/core/results/against-base.js");
  const old = { stageId, tool: "ruff", ruleId: "E1", location: { path: "old.py", line: 1 }, fingerprint: "old", blocking: true, waived: false, baselineState: "new" };
  const newAtSameLocation = { ...old, fingerprint: "new" };
  const classified = classifyAgainstBase(
    [old, newAtSameLocation], [completedLint(2)], evaluation({ state: "compared", reason: null }, [{ ...old }]),
  );
  assert.deepEqual(classified.summary, { newFindings: 1, preExisting: 1 });
  assert.equal(classified.stages[0].state, "completed");
  assert.equal(classified.stages[0].blockingViolations, 1);
  assert.deepEqual(
    classified.findings.map(({ fingerprint, baseState, blocking, baselineState }) => ({ fingerprint, baseState, blocking, baselineState })),
    [
      { fingerprint: "old", baseState: "pre-existing", blocking: false, baselineState: "new" },
      { fingerprint: "new", baseState: "new", blocking: true, baselineState: "new" },
    ],
  );
});

test("QA-34: unavailable base blocks a completed stage even with nothing blocking", async () => {
  const { classifyAgainstBase } = await import("../dist/core/results/against-base.js");
  const stage = { ...completedLint(0), execution: { step: "lint" } };
  const classified = classifyAgainstBase([], [stage], evaluation({ state: "unavailable", reason: "Fixture base output unavailable" }));
  assert.deepEqual(classified.stages, [{
    ...stage, state: "blocked", interpreted: false, reason: "Fixture base output unavailable", blockingViolations: 0,
    execution: { step: "lint", reasonCode: "BASE_COMPARISON_UNAVAILABLE" },
  }]);
  assert.deepEqual(classified.findings, []);
  assert.deepEqual(classified.summary, { newFindings: 0, preExisting: 0 });
});

test("R1: a budget spent before the base comparison leaves the compared stage incomplete, not failed", async (t) => {
  const { classifyAgainstBase } = await import("../dist/core/results/against-base.js");
  const { unavailableBaseEvaluation } = await import("../dist/core/run/against-base.js");
  const { computeDecision } = await import("../dist/core/contract/index.js");
  const { translator } = await import("../dist/i18n/index.js");
  const p = project(t);
  const reason = translator("run", "en")("run_base_budget_unavailable");
  assert.match(reason, /budget/i);
  const unavailable = unavailableBaseEvaluation(p.plan(), reason);
  assert.deepEqual(unavailable.base, { kind: "commit", commit: p.base });
  assert.deepEqual(unavailable.tools, [{ stageId, state: "unavailable", reason }]);
  assert.deepEqual(unavailable.findings, []);
  const preExisting = { stageId, tool: "ruff", ruleId: "E1", location: { path: "old.py", line: 1 }, fingerprint: "old", blocking: true, waived: false };
  const stage = { ...completedLint(1), execution: { step: "lint" } };
  const classified = classifyAgainstBase([preExisting], [stage], unavailable);
  assert.equal(classified.stages[0].state, "blocked");
  assert.equal(classified.stages[0].reason, reason);
  assert.equal(classified.stages[0].execution.reasonCode, "BASE_COMPARISON_UNAVAILABLE");
  assert.deepEqual(classified.findings.map(({ baseState, blocking }) => ({ baseState, blocking })), [{ baseState: "unknown", blocking: false }]);
  const outcome = computeDecision({ resolved: true, requirements: [{ id: stageId, required: true }], stages: classified.stages, disabled: [] });
  assert.equal(outcome.decision, "incomplete");
  assert.equal(outcome.exitCode, 2);
});

const analyzedBase = (notMaterialized, inputs = {}) => ({
  stale: false,
  snapshot: { notMaterialized },
  inputs: { verified: true, truncated: false, lfsPointers: [], unreadable: [], unenumerated: [], ...inputs },
});

test("R1: a submodule in the base snapshot does not make the base unavailable", async () => {
  const { baseInputsVerified } = await import("../dist/core/run/against-base.js");
  assert.equal(baseInputsVerified(analyzedBase([])), true);
  assert.equal(baseInputsVerified(analyzedBase([{ path: "vendor/lib", kind: "submodule" }])), true);
});

test("R1: an unfetched LFS object of a binary file leaves the base available, as it leaves a target pass", async () => {
  const { baseInputsVerified } = await import("../dist/core/run/against-base.js");
  assert.equal(baseInputsVerified(analyzedBase([], { lfsPointers: ["assets/logo.png"] })), true);
  assert.equal(baseInputsVerified(analyzedBase([{ path: "assets/logo.png", kind: "lfs-pointer" }])), true);
  assert.equal(baseInputsVerified(analyzedBase([], { lfsPointers: ["assets/logo.png", "data.txt"] })), false);
});

test("R1: an unfetched LFS object or unread input in the base still makes the base unavailable", async () => {
  const { baseInputsVerified } = await import("../dist/core/run/against-base.js");
  assert.equal(baseInputsVerified(analyzedBase([{ path: "vendor/lib", kind: "submodule" }, { path: "data.txt", kind: "lfs-pointer" }])), false);
  assert.equal(baseInputsVerified(analyzedBase([], { lfsPointers: ["data.txt"] })), false);
  assert.equal(baseInputsVerified(analyzedBase([], { unreadable: [{ path: "a.py", code: "EACCES" }] })), false);
  // A listing truncated at the input limit leaves a target pass possible, so it leaves the base available too.
  assert.equal(baseInputsVerified(analyzedBase([], { truncated: true })), true);
  assert.equal(baseInputsVerified(analyzedBase([], { verified: false })), false);
  assert.equal(baseInputsVerified({ ...analyzedBase([]), stale: true }), false);
  assert.equal(baseInputsVerified(undefined), false);
});
