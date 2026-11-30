import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { markRun } from "../dist/core/artifacts/index.js";
import { createRunDir, registerWorkspace } from "../dist/core/home/index.js";
import { planInit, writeInit } from "../dist/core/init/index.js";
import * as baseline from "../dist/core/results/baseline.js";
import { assignFingerprints } from "../dist/core/results/fingerprint.js";
import { newChecks, toolsOfStages } from "../dist/core/results/new-checks.js";
import { executeRun } from "../dist/core/run/index.js";
import { withLocale } from "../dist/i18n/index.js";
import { routes as historyRoutes } from "../dist/server/routes/history.js";
import { routes as overviewRoutes } from "../dist/server/routes/overview.js";
import { routes as resultRoutes } from "../dist/server/routes/results.js";

const main = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const hashes = { policy: "policy", config: "config", templates: "templates", tools: "tools", nativeFiles: "native" };
const selection = { adapter: "ruff", options: {}, overrides: [], scope: "paths", request: { paths: ["api", "ui"] } };
const ruleIds = (findings) => findings.map(({ ruleId }) => ruleId);
const warningCodes = (comparison) => comparison.warnings.map(({ code }) => code);

function finding(ruleId, kind = "blocking") {
  return {
    tool: "ruff", stageId: "ruff#lint", ruleId, message: ruleId,
    severity: "high", normalizedSeverity: "high", waived: false,
    blocking: kind === "blocking",
    ...(kind === "informational" ? { informational: true } : {}),
    ...(kind === "review" ? { review: true } : {}),
    location: { path: "api/check.py", line: 1 },
  };
}

function run(runId, overrides = {}) {
  return {
    schemaVersion: 1, runId, decision: "failed", complete: true, reduced: false, exitCode: 1,
    selection, provenance: { hashes }, findings: [], stages: [], requirements: [], metrics: [],
    startedAt: runId === "base" ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-f1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, "project");
  const home = path.join(root, "home");
  fs.mkdirSync(projectDir);
  const workspace = registerWorkspace(projectDir, { home });
  const server = { projectDir, home, workspace, version: "0.0.0-test" };
  function write(result, isBaseline = result.runId === "base") {
    const dir = createRunDir(home, workspace.id, result.runId);
    const file = path.join(dir, "result.json");
    fs.writeFileSync(file, JSON.stringify({ ...result, workspace }, null, 2) + "\n");
    // A marked baseline can subsequently become provisional. Seed the archived mark directly.
    if (isBaseline) markRun(home, workspace.id, result.runId, { baseline: true });
    return { dir, file };
  }
  function cli(json = true, headId = "head") {
    const result = spawnSync(process.execPath, [
      main, "baseline", "compare", headId, "--cwd", projectDir, "--locale", "en", ...(json ? ["--json"] : []),
    ], { env: { ...process.env, JGATES_HOME: home }, encoding: "utf8", timeout: 30_000 });
    assert.ifError(result.error);
    return result;
  }
  function get(routes, routePath, request) {
    const route = routes.find((entry) => entry.method === "GET" && entry.path === routePath);
    assert.ok(route, routePath);
    return withLocale("en", () => route.handler({ server, ...request }));
  }
  return {
    projectDir, home, write, cli,
    compare: (head = "head") => get(historyRoutes, "/api/history/compare", { query: { base: "base", head } }),
    result: () => get(resultRoutes, "/api/results/:runId", { params: { runId: "head" } }),
    overview: () => get(overviewRoutes, "/api/overview", {}),
  };
}

function comparisonFiles(t, baseOptions = {}, headOptions = {}) {
  const files = fixture(t);
  const base = run("base", { findings: assignFingerprints([finding("old")]), ...baseOptions });
  const head = run("head", { findings: assignFingerprints([finding("new")]), ...headOptions });
  files.write(base);
  files.write(head);
  return { ...files, base, head };
}

function cliComparison(files, headId = "head") {
  const response = files.cli(true, headId);
  assert.equal(response.status, 0, response.stdout + response.stderr);
  const payload = JSON.parse(response.stdout);
  assert.equal(payload.status, "OK");
  assert.equal(payload.runId, headId);
  assert.equal(payload.comparison.runId, "base");
  return payload.comparison;
}

function completeRun(files, findings) {
  return executeRun({
    workspacePath: files.projectDir,
    home: files.home,
    version: "0.0.0-test",
    adapter: "ruff",
    options: {},
    env: { ...process.env, JGATES_NO_CACHE: "1" },
    selection,
    execute: async () => ({
      stages: [{ id: "ruff#lint", kind: "step", adapter: "ruff", state: "completed", blockingViolations: findings.length }],
      requirements: [{ id: "ruff#lint", required: true }],
      disabled: [], findings, logs: [], outputs: [],
    }),
  });
}

for (const side of ["base", "head"]) {
  test(`38: CLI and history refuse a provisional ${side} with RUN_UNFINISHED`, async (t) => {
    const partial = { partial: true, complete: false, decision: "incomplete", exitCode: 2 };
    const files = comparisonFiles(t, side === "base" ? partial : {}, side === "head" ? partial : {});
    await assert.rejects(async () => files.compare(), {
      status: 422, code: "RUN_UNFINISHED", message: new RegExp(`The run ${side} did not finish`),
    });
    const response = files.cli();
    assert.equal(response.status, 3, response.stdout + response.stderr);
    const error = JSON.parse(response.stdout);
    assert.equal(error.code, "RUN_UNFINISHED");
    assert.match(error.message, new RegExp(`The run ${side} did not finish`));
    assert.equal(baseline.coverageOf(files[side]), "unfinished");
  });

  test(`38: a finalized incomplete ${side} stays listable with truthful resolutions`, async (t) => {
    const incomplete = { complete: false, decision: "incomplete", exitCode: 2 };
    const files = comparisonFiles(t, side === "base" ? incomplete : {}, side === "head" ? incomplete : {});
    const response = await files.compare();
    const cli = cliComparison(files);
    const code = side === "base" ? "BASELINE_INCOMPLETE" : "HEAD_INCOMPLETE";
    const resolved = side === "base" ? ["old"] : [];
    const unverified = side === "head" ? ["old"] : [];
    assert.equal(response.status, 200);
    const automatic = withLocale("en", () => baseline.compareWithBaseline(files.base, files.head));
    for (const summary of [cli, response.json, automatic]) {
      assert.equal(summary.comparable, false);
      assert.ok(warningCodes(summary).includes(code));
      assert.match(summary.warnings.find((warning) => warning.code === code).message, /incomplete|not complete/i);
      assert.deepEqual(ruleIds(summary.resolved), resolved);
    }
    const comparison = baseline.compareRuns(files.base, files.head);
    assert.equal(baseline.coverageOf(files[side]), "incomplete");
    assert.deepEqual(ruleIds(comparison.resolved), resolved);
    assert.deepEqual(ruleIds(comparison.unverified), unverified);
    assert.deepEqual(comparison.summary, baseline.compareWithBaseline(files.base, files.head));
    assert.equal(cli.unverifiedCount, unverified.length);
    assert.deepEqual(ruleIds(cli.unverified), unverified);
    assert.equal(response.json.counts.resolved, resolved.length);
    if (side === "head") {
      assert.deepEqual(ruleIds(response.json.unverified), unverified);
      assert.match(files.cli(false).stdout, /not verified/i);
    }
  });
}

test("38: automatic comparison skips a marked provisional base", async (t) => {
  const files = fixture(t);
  files.write(run("base", {
    partial: true, complete: false, decision: "incomplete", exitCode: 2,
    findings: assignFingerprints([finding("kept-only-if-compared")]),
  }));
  const completed = await completeRun(files, [finding("kept-only-if-compared")]);
  assert.equal(completed.complete, true);
  assert.equal(completed.decision, "failed");
  assert.equal(completed.baseline, undefined);
  assert.equal(completed.findings[0].baselineState, undefined);
});

test("38: a complete failing head resolves an old finding normally", async (t) => {
  const files = comparisonFiles(t);
  const response = await files.compare();
  assert.equal(response.status, 200);
  for (const summary of [response.json, cliComparison(files), baseline.compareWithBaseline(files.base, files.head)]) {
    assert.equal(summary.comparable, true);
    assert.deepEqual(summary.warnings, []);
    assert.deepEqual(ruleIds(summary.resolved), ["old"]);
  }
});

test("39: compare a fingerprint-free legacy archive and a modern archive without rewriting either", async (t) => {
  const files = fixture(t);
  const before = run("base", { complete: undefined, findings: [finding("kept"), finding("removed")] });
  const base = files.write(before);
  const baseSnapshot = fs.readFileSync(base.file);
  const completed = await completeRun(files, [finding("kept"), finding("added")]);
  const head = { dir: completed.runDir, file: path.join(completed.runDir, "result.json") };
  const headSnapshot = fs.readFileSync(head.file);
  const response = await files.compare(completed.runId);
  const cli = cliComparison(files, completed.runId);
  assert.equal(response.status, 200);
  assert.equal(response.json.comparable, true);
  assert.deepEqual(ruleIds(response.json.new), ["added"]);
  assert.deepEqual(ruleIds(response.json.kept), ["kept"]);
  assert.deepEqual(ruleIds(response.json.resolved), ["removed"]);
  assert.equal(cli.new, 1);
  assert.equal(cli.kept, 1);
  assert.deepEqual(ruleIds(cli.resolved), ["removed"]);

  assert.equal(completed.complete, true);
  assert.equal(completed.decision, "failed");
  assert.equal(completed.baseline.comparable, true);
  assert.equal(completed.baseline.new, cli.new);
  assert.equal(completed.baseline.kept, cli.kept);
  assert.deepEqual(ruleIds(completed.baseline.resolved), ruleIds(cli.resolved));
  assert.deepEqual(ruleIds(completed.findings.filter((item) => item.baselineState === "unchanged")), ["kept"]);

  const comparableBase = baseline.readComparableResult(base.dir);
  const comparableHead = baseline.readComparableResult(head.dir);
  assert.equal(baseline.coverageOf(comparableBase), "complete");
  const automatic = baseline.compareWithBaseline(comparableBase, comparableHead);
  assert.equal(automatic.new, cli.new);
  assert.equal(automatic.kept, cli.kept);
  assert.deepEqual(ruleIds(automatic.resolved), ruleIds(cli.resolved));
  const groups = baseline.compareRuns(comparableBase, comparableHead);
  assert.deepEqual(ruleIds(groups.added), ruleIds(response.json.new));
  assert.deepEqual(ruleIds(groups.kept), ruleIds(response.json.kept));
  assert.deepEqual(ruleIds(groups.resolved), ruleIds(response.json.resolved));

  assert.deepEqual(fs.readFileSync(base.file), baseSnapshot);
  assert.deepEqual(fs.readFileSync(head.file), headSnapshot);
  const normalized = baseline.normalizeForComparison(before);
  assert.notEqual(normalized, before);
  assert.equal(before.findings[0].fingerprint, undefined);
  assert.equal(normalized.findings[0].fingerprint, completed.findings[0].fingerprint);
  assert.equal(baseline.readComparableResult(path.join(base.dir, "missing")), null);
});

for (const [label, headOptions, expected, codes] of [
  ["equal", {}, "same", []],
  ["unequal", {
    provenance: { hashes: { ...hashes, policy: "other policy", nativeFiles: "other rules" } },
    selection: { ...selection, request: { paths: ["api"] } },
  }, "different", ["POLICY_CHANGED", "RULES_CHANGED", "SCOPE_CHANGED"]],
  ["missing", { provenance: undefined, selection: undefined }, "unknown", []],
]) {
  test(`41: ${label} evidence reports ${expected} dimensions in history`, async (t) => {
    const files = comparisonFiles(t, {}, headOptions);
    const response = await files.compare();
    assert.equal(response.status, 200);
    const dimensions = { policy: expected, rules: expected, scope: expected };
    for (const summary of [response.json, baseline.compareWithBaseline(files.base, files.head)]) {
      assert.deepEqual(summary.dimensions, dimensions);
      assert.equal(summary.comparable, expected !== "different");
      assert.deepEqual(warningCodes(summary).sort(), [...codes].sort());
    }
  });
}

test("42: path order, spelling and duplicates preserve scope for paths, skip and only", () => {
  const base = run("base", { selection: { ...selection, request: {
    paths: ["api/src", "ui"], skip: ["eslint", "ruff"], only: ["lint", "types"],
  } } });
  const head = run("head", { selection: { ...selection, request: {
    paths: ["ui", "./api\\src", "ui"], skip: ["ruff", "eslint", "ruff"], only: ["types", "lint", "types"],
  } } });
  const comparison = baseline.compareWithBaseline(base, head);
  assert.equal(comparison.comparable, true);
  assert.deepEqual(comparison.warnings, []);
});

for (const [label, before, after] of [
  ["removing a path", { paths: ["api", "ui"] }, { paths: ["api"] }],
  ["reordering templates", { templates: ["first", "second"] }, { templates: ["second", "first"] }],
]) {
  test(`42: ${label} still reports SCOPE_CHANGED`, () => {
    const base = run("base", { selection: { ...selection, request: before } });
    const head = run("head", { selection: { ...selection, request: after } });
    const comparison = baseline.compareWithBaseline(base, head);
    assert.equal(comparison.comparable, false);
    assert.deepEqual(warningCodes(comparison), ["SCOPE_CHANGED"]);
  });
}

test("43: result, history and CLI show symmetric additions, retentions and resolutions for every class", async (t) => {
  const kinds = ["blocking", "informational", "review"];
  const findings = (operation) => kinds.flatMap((kind) => [
    finding(`${kind}-kept`, kind), finding(`${kind}-${operation}`, kind),
  ]);
  const files = comparisonFiles(t,
    { findings: assignFingerprints(findings("removed")) },
    { findings: assignFingerprints(findings("added")) },
  );
  const summary = baseline.compareWithBaseline(files.base, files.head);
  const expected = Object.fromEntries(kinds.map((kind) => [kind, { new: 1, kept: 1, resolved: 1 }]));
  const history = await files.compare();
  assert.equal(history.status, 200);
  const historyCounts = {
    new: 1, kept: 1, resolved: 1,
    newInformational: 1, keptInformational: 1, resolvedInformational: 1,
    newReview: 1, keptReview: 1, resolvedReview: 1,
  };
  for (const [group, count] of Object.entries(historyCounts)) {
    assert.equal(history.json.counts[group], count, group);
    assert.equal(history.json[group].length, count, group);
  }
  const cli = files.cli(false);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.deepEqual(cli.stdout.trim().split(/\r?\n/), [
    "new 1, resolved 1, kept 1",
    "informational (they do not block): new 1, resolved 1, kept 1",
    "to review (they do not block): new 1, resolved 1, kept 1",
  ]);

  const { classes: _classes, ...oldSummary } = summary;
  const legacy = { ...oldSummary, resolved: summary.resolved.map(({ class: _kind, ...item }) => item) };
  files.write({ ...files.head, baseline: legacy });
  const result = await files.result();
  assert.equal(result.status, 200);
  assert.deepEqual(result.json.result.baseline.classes, expected);
  assert.deepEqual(baseline.classCountsOf(legacy), expected);
  assert.deepEqual(baseline.classCountsOf(summary), expected);
  assert.deepEqual(summary.resolved.map((item) => [item.ruleId, item.class]),
    kinds.map((kind) => [`${kind}-removed`, kind]));
});

const stage = (tool, state = "completed", adapter = tool, label = tool) => ({
  id: `${tool}#lint`, adapter, label, kind: "step", category: "lint", state,
});

for (const [before, after, added] of [
  ["completed", "disabled", []],
  ["disabled", "completed", [{ tool: "ruff", label: "Ruff" }]],
  ["absent", "disabled", []],
  ["absent", "completed", [{ tool: "ruff", label: "Ruff" }]],
]) {
  test(`100: results report ${before}-to-${after} checks based on actual attempts`, async (t) => {
    const priorStages = [stage("eslint")];
    if (before !== "absent") priorStages.push(stage("ruff", before));
    const files = comparisonFiles(t, { stages: priorStages }, { stages: [stage("ruff", after, "ruff", "Ruff")] });
    const response = await files.result();
    assert.equal(response.status, 200);
    assert.equal(response.json.previous.runId, "base");
    assert.deepEqual(response.json.previous.newChecks, added);
  });
}

test("100: the historical collector keeps attempted states and both legacy tool identities", () => {
  const attempted = ["completed", "error", "timeout", "cancelled", "running"];
  const excluded = ["disabled", "not_applicable", "pending", "blocked"];
  const stages = [
    ...attempted.map((state) => stage(`instance-${state}`, state, `adapter-${state}`)),
    ...excluded.map((state) => stage(`instance-${state}`, state, `adapter-${state}`)),
    { ...stage("wrapper"), kind: "composite" },
    stage("legacy-instance", "completed", ""),
  ];
  assert.deepEqual(toolsOfStages(stages), new Set([
    ...attempted.flatMap((state) => [`instance-${state}`, `adapter-${state}`]),
    "legacy-instance",
  ]));
  const plan = [
    { tool: "adapter-error", label: "Already attempted adapter" },
    { tool: "instance-timeout", label: "Already attempted instance" },
    { tool: "adapter-disabled", label: "Previously disabled check" },
  ];
  assert.deepEqual(newChecks(plan, toolsOfStages(stages)),
    [{ tool: "adapter-disabled", label: "Previously disabled check" }]);
});

function overviewFixture(t) {
  const files = fixture(t);
  fs.writeFileSync(path.join(files.projectDir, "example.py"), "answer = 42\n");
  writeInit(files.projectDir, planInit(files.projectDir, "minimal"));
  const toolsFile = path.join(files.projectDir, ".jgates", "tools.yml");
  fs.writeFileSync(toolsFile, [
    "schemaVersion: 1", "tools:", "  file-size:", "    adapter: file-size",
    "    capabilities: [file-size]", "    maxLines: 20", "",
  ].join("\n"));

  // Advertise the local fixture as an in-image environment so the plan never needs a container engine.
  const imageFile = path.join(files.home, "image.json");
  fs.writeFileSync(imageFile, JSON.stringify({ tools: {} }));
  const imageBefore = process.env.JGATES_IMAGE_JSON;
  process.env.JGATES_IMAGE_JSON = imageFile;
  t.after(() => {
    if (imageBefore === undefined) delete process.env.JGATES_IMAGE_JSON;
    else process.env.JGATES_IMAGE_JSON = imageBefore;
  });
  return files;
}

test("100: next-run overview and stored-result API agree when a check was previously disabled", async (t) => {
  const files = overviewFixture(t);
  const archive = (state) => [
    stage("eslint"), { ...stage("file-size", state, "file-size", "File size"), id: "file-size#file-size" },
  ];
  files.write(run("base", { stages: archive("disabled") }));
  const before = await files.overview();
  assert.equal(before.status, 200);
  assert.ok(before.json.plan.planHash, JSON.stringify(before.json.plan));
  files.write(run("head", { stages: archive("completed") }));
  const result = await files.result();
  const after = await files.overview();
  assert.equal(result.status, 200);
  assert.equal(after.status, 200);
  assert.equal(result.json.previous.runId, "base");
  assert.deepEqual(result.json.previous.newChecks, [{ tool: "file-size", label: "File size" }]);
  assert.ok(before.json.newChecks.some(({ tool }) => tool === "file-size"));
  assert.ok(!after.json.newChecks.some(({ tool }) => tool === "file-size"));
});

for (const [label, before, added] of [
  ["no archive", null, []],
  ["a known empty archive", [], [{ tool: "ruff", label: "Ruff" }]],
  ["an archive with a different tool", [stage("eslint")], [{ tool: "ruff", label: "Ruff" }]],
  ["an archive with the same tool under a legacy instance", [stage("old-ruff-instance", "completed", "ruff")], []],
  ["a legacy archive without a stage inventory", undefined, []],
]) {
  test(`101: a completed check compared with ${label} preserves the link and added identities`, async (t) => {
    const files = fixture(t);
    if (before !== null) files.write(run("base", { stages: before }));
    files.write(run("head", { stages: [stage("ruff", "completed", "ruff", "Ruff")] }));
    const response = await files.result();
    assert.equal(response.status, 200);
    const previous = response.json.previous;
    if (before === null) {
      assert.equal(previous, null);
      return;
    }
    assert.equal(previous.runId, "base");
    assert.deepEqual(previous.newChecks, added);
    if (before === undefined || before.length === 0) {
      assert.equal(previous.newChecksBasis, before === undefined ? "unavailable" : "known");
    }
  });
}

test("101: overview-style plan differences distinguish empty and unavailable history", () => {
  const plan = [{ tool: "ruff", label: "Ruff" }];
  assert.deepEqual(newChecks(plan, toolsOfStages([])), plan);
  assert.equal(toolsOfStages(undefined), null);
  assert.deepEqual(newChecks(plan, toolsOfStages(undefined)), []);
});

test("101: next-run overview lists planned checks after a retained empty inventory", async (t) => {
  const files = overviewFixture(t);
  files.write(run("base", { stages: [] }));
  const response = await files.overview();
  assert.equal(response.status, 200);
  assert.ok(response.json.plan.planHash, JSON.stringify(response.json.plan));
  assert.ok(response.json.newChecks.some(({ tool }) => tool === "file-size"));
});
